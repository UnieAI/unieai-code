// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * native-port.js — the extension's end of native messaging: connect to the
 * native host (Chrome starts it), say hello, and dispatch what the host sends:
 * `session_open`, `session_close`, `request` and `cancel`; `panel_response`
 * and `panel_event` (the side panel's channel, src/panel.js) go to `onPanel`.
 *
 * The hello carries this browser profile's `instance` id (random, kept in
 * chrome.storage.local): the host files the sessions the side panel starts
 * under it, so another profile's panel cannot act on them.
 *
 * While disconnected it tries again on an alarm every 30 s, and on browser
 * startup and install. The last connection error is kept for the side panel.
 * An open native port keeps the service worker alive, so sessions live as
 * long as the host does.
 */

export const HOST_NAME = "com.unieai.code_browser";
export const PROTOCOL = 1;
export const RECONNECT_ALARM = "unieai-reconnect";

let port = null;
let options = null;
let ready = Promise.resolve();
/** `${session}\n${id}` -> AbortController of a request in progress. */
const running = new Map();

const state = {
  connected: false,
  helloAcked: false,
  host: null,
  connectedAt: null,
  lastError: null,
  lastErrorAt: null,
  protocolMismatch: null,
  /** What the host offers beyond the relay (`["panel"]`), from its hello_ack. */
  features: [],
};

/** For the side panel: whether the host is connected, and the last error. */
export const connectionState = () => ({ ...state, features: [...state.features] });

let instancePromise = null;

/** This profile's instance id: random, made once, kept in chrome.storage.local. */
export function instanceId() {
  if (!instancePromise) {
    instancePromise = (async () => {
      try {
        const { instanceId: stored } = await chrome.storage.local.get("instanceId");
        if (typeof stored === "string" && /^[\w-]{8,64}$/.test(stored)) return stored;
        const made = crypto.randomUUID();
        await chrome.storage.local.set({ instanceId: made });
        return made;
      } catch {
        return null;
      }
    })();
  }
  return instancePromise;
}

let browserPromise = null;

/** `{ name, version }` of the browser, from its client hints. */
export function browserInfo() {
  if (!browserPromise) {
    browserPromise = (async () => {
      const data = navigator.userAgentData;
      try {
        const { fullVersionList } = await data.getHighEntropyValues(["fullVersionList"]);
        const brand = pickBrand(fullVersionList);
        if (brand) return { name: brand.brand, version: brand.version };
      } catch {}
      const brand = pickBrand(data?.brands);
      return brand ? { name: brand.brand, version: brand.version } : { name: "Chromium", version: (navigator.userAgent.match(/Chrome\/([\d.]+)/) ?? [])[1] ?? "" };
    })();
  }
  return browserPromise;
}

function pickBrand(brands) {
  const real = (brands ?? []).filter((entry) => !/not.?a.?brand/i.test(entry.brand));
  return real.find((entry) => entry.brand !== "Chromium") ?? real[0] ?? null;
}

function noteError(message) {
  state.lastError = message;
  state.lastErrorAt = Date.now();
}

/** Post to the host; quiet when the port is gone. */
export function post(message) {
  if (!port) return false;
  try {
    port.postMessage(message);
    return true;
  } catch (error) {
    noteError(String(error?.message ?? error));
    return false;
  }
}

/** Send an event to one session's MCP server (or to all with `session` null). */
export const emit = (session, event, data = {}) => post({ type: "event", session, event, data });

function scheduleReconnect() {
  chrome.alarms.create(RECONNECT_ALARM, { periodInMinutes: 0.5 });
}

const requestKey = (session, id) => `${session}\n${id}`;

/** Abort every request of `session` (it closed). */
function abortSession(session) {
  for (const [key, controller] of running) {
    if (key.startsWith(`${session}\n`)) {
      running.delete(key);
      controller.abort();
    }
  }
}

function handleRequest(message) {
  const { session, id, method, params } = message;
  const key = requestKey(session, id);
  const controller = new AbortController();
  running.set(key, controller);
  Promise.resolve()
    .then(() => options.dispatch(session, method, params ?? {}, { signal: controller.signal }))
    .then(
      (result) => {
        if (!controller.signal.aborted) post({ type: "response", session, id, result: result ?? {} });
      },
      (error) => {
        if (!controller.signal.aborted) post({ type: "response", session, id, error: options.toWireError(error) });
      },
    )
    .finally(() => {
      if (running.get(key) === controller) running.delete(key);
    });
}

async function onMessage(message) {
  switch (message?.type) {
    case "hello_ack":
      state.helloAcked = true;
      state.host = message.host ?? null;
      state.protocolMismatch = message.protocol === PROTOCOL ? null : message.protocol;
      state.features = Array.isArray(message.features) ? message.features.filter((feature) => typeof feature === "string") : [];
      if (state.protocolMismatch !== null) noteError(`The native host speaks protocol ${message.protocol}, this extension ${PROTOCOL}. Run \`unieai browser install\` again and reload the extension.`);
      else state.lastError = null;
      chrome.alarms.clear(RECONNECT_ALARM);
      options.onReady?.();
      return;
    case "panel_response":
    case "panel_event":
      options.onPanel?.(message);
      return;
    case "session_open":
      await options.onSessionOpen(message.session, message.client ?? {});
      return;
    case "session_close":
      abortSession(message.session);
      await options.onSessionClose(message.session);
      return;
    case "request":
      handleRequest(message);
      return;
    case "cancel": {
      // Unknown or finished ids are ignored.
      const key = requestKey(message.session, message.id);
      const controller = running.get(key);
      if (controller) {
        running.delete(key);
        controller.abort();
      }
      return;
    }
  }
}

function doConnect() {
  if (port) return;
  let opened;
  try {
    opened = chrome.runtime.connectNative(HOST_NAME);
  } catch (error) {
    noteError(String(error?.message ?? error));
    scheduleReconnect();
    return;
  }
  port = opened;
  state.connected = true;
  state.helloAcked = false;
  state.connectedAt = Date.now();
  opened.onMessage.addListener((message) => {
    onMessage(message).catch((error) => console.error("native message failed", error));
  });
  opened.onDisconnect.addListener(() => {
    noteError(chrome.runtime.lastError?.message ?? "The native host exited.");
    if (port === opened) port = null;
    state.connected = false;
    state.helloAcked = false;
    state.features = [];
    for (const controller of running.values()) controller.abort();
    running.clear();
    Promise.resolve(options.onDisconnect()).catch(() => {});
    scheduleReconnect();
  });
  // Until the hello is acknowledged the reconnect alarm stays: a host that
  // fails to start only shows up as a disconnect.
  scheduleReconnect();
  Promise.all([browserInfo(), instanceId()]).then(([browser, instance]) =>
    post({ type: "hello", protocol: PROTOCOL, extension: { id: chrome.runtime.id, version: chrome.runtime.getManifest().version, browser, ...(instance ? { instance } : {}) } }),
  );
}

/** Connect now unless connected (after the start-up cleanup has run). */
export function connect() {
  if (!options) return;
  ready.then(doConnect);
}

/**
 * Start: `dispatch(session, method, params, ctx)` answers requests,
 * `onSessionOpen` / `onSessionClose` follow the host, `onDisconnect` runs
 * when the host goes away, `onReady` when it acknowledged the hello, and
 * `onPanel` gets the side panel's frames. `whenReady` delays the first
 * connection.
 */
export function startNativePort({ dispatch, onSessionOpen, onSessionClose, onDisconnect, onReady, onPanel, toWireError, whenReady = Promise.resolve() }) {
  options = { dispatch, onSessionOpen, onSessionClose, onDisconnect, onReady, onPanel, toWireError };
  ready = whenReady.catch(() => {});
  connect();
}
