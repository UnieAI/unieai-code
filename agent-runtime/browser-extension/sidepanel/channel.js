// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * channel.js — the side panel page's end of the port to the service worker
 * (src/panel.js): `call(op, params)` resolves with the worker's value or
 * rejects with `{ code, message }`; `onEvent(listener)` gets every
 * `{ event, data }`.
 *
 * The port closes when the service worker stops (Chrome stops idle workers,
 * and an update restarts it). The channel then connects again, which starts
 * the worker anew, and tells its listeners (`onState`) so the page can
 * fetch what it missed; calls in flight fail with `port_closed`. Calls made
 * while it reconnects wait for the new port. A stopped worker does not always
 * close the port on this end, so the channel also checks it every few
 * seconds.
 */
export const PORT_NAME = "unieai-panel";
const RETRY_MS = [100, 300, 1000, 2000, 5000];
const CHECK_MS = 3000;

export function createChannel({ connect = () => chrome.runtime.connect({ name: PORT_NAME }) } = {}) {
  let port = null;
  let nextId = 0;
  let attempt = 0;
  let opening = null;
  const waiting = new Map();
  const eventListeners = new Set();
  const stateListeners = new Set();
  /** Every event received, for the console and the end-to-end tests. */
  const events = [];

  const setState = (state) => {
    for (const listener of [...stateListeners]) {
      try {
        listener(state);
      } catch (error) {
        console.error(error);
      }
    }
  };

  const onMessage = (message) => {
    if (message?.id !== undefined) {
      const waiter = waiting.get(message.id);
      if (!waiter) return;
      waiting.delete(message.id);
      if (message.ok) waiter.resolve(message.value);
      else waiter.reject(Object.assign(new Error(message.message ?? "failed"), { code: message.code ?? "internal" }));
      return;
    }
    if (typeof message?.event !== "string") return;
    events.push(message);
    if (events.length > 5000) events.splice(0, events.length - 4000);
    for (const listener of [...eventListeners]) {
      try {
        listener(message.event, message.data);
      } catch (error) {
        console.error("panel event handler failed", error);
      }
    }
  };

  /** `gone` is closed: fail what waits on it and connect again (which starts the worker anew). */
  const dropped = (gone) => {
    if (port !== gone) return;
    port = null;
    for (const [id, waiter] of waiting) {
      waiting.delete(id);
      waiter.reject(Object.assign(new Error("The connection to the extension closed."), { code: "port_closed" }));
    }
    setState("reconnecting");
    setTimeout(() => open().then(() => setState("reconnected")), RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)]);
  };

  /**
   * Whether the port still works. A worker that Chrome stopped does not
   * always fire onDisconnect on this end; posting to its port throws.
   */
  const check = () => {
    if (!port) return;
    try {
      port.postMessage({ id: 0, op: "ping" });
    } catch {
      dropped(port);
    }
  };
  setInterval(check, CHECK_MS);

  const open = () => {
    if (port) return Promise.resolve(port);
    if (opening) return opening;
    opening = new Promise((resolve) => {
      const tryOpen = () => {
        let opened;
        try {
          opened = connect();
        } catch {
          setTimeout(tryOpen, RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)]);
          return;
        }
        port = opened;
        opened.onMessage.addListener(onMessage);
        opened.onDisconnect.addListener(() => dropped(opened));
        resolve(opened);
      };
      tryOpen();
    }).finally(() => {
      // Cleared once settled (the executor may run before `opening` is even assigned).
      opening = null;
    });
    return opening;
  };

  /** Call operation `op` of src/panel.js. */
  async function call(op, params = {}) {
    const target = await open();
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      waiting.set(id, {
        resolve: (value) => {
          attempt = 0;
          resolve(value);
        },
        reject,
      });
      try {
        target.postMessage({ id, op, params });
      } catch {
        waiting.delete(id);
        reject(Object.assign(new Error("The connection to the extension closed."), { code: "port_closed" }));
        dropped(target);
      }
    });
  }

  return {
    call,
    events,
    open,
    /** `listener(event, data)` for every event. */
    onEvent: (listener) => (eventListeners.add(listener), () => eventListeners.delete(listener)),
    /** `listener("reconnecting" | "reconnected")`. */
    onState: (listener) => (stateListeners.add(listener), () => stateListeners.delete(listener)),
  };
}
