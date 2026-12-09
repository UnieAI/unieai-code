// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * sidepanel.js — a development scaffold that drives the side panel's data
 * API (src/panel.js) end to end: connect, list sessions and recent folders,
 * start a session, send, steer, stop, answer approvals, page history, show
 * activity and events. Deliberately bare; the designed panel replaces it.
 * `globalThis.panelApi.call(op, params)` is the same API for the console and
 * the end-to-end tests.
 */
const $ = (selector) => document.querySelector(selector);
const port = chrome.runtime.connect({ name: "unieai-panel" });
const waiting = new Map();
let nextId = 0;
const running = new Map();

function log(line) {
  const text = typeof line === "string" ? line : JSON.stringify(line);
  $("#log").textContent = `${text}\n${$("#log").textContent}`.slice(0, 50_000);
}

function call(op, params = {}) {
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    port.postMessage({ id, op, params });
  });
}

const events = [];
port.onMessage.addListener((message) => {
  if (message.id !== undefined) {
    const waiter = waiting.get(message.id);
    if (!waiter) return;
    waiting.delete(message.id);
    if (message.ok) waiter.resolve(message.value);
    else waiter.reject(Object.assign(new Error(message.message), { code: message.code }));
    return;
  }
  events.push(message);
  const { event, data } = message;
  if (event === "notification") {
    const threadId = data.params?.threadId;
    if (data.method === "item/agentMessage/delta") log(`[${threadId?.slice(0, 8)}] ${data.params.delta}`);
    else if (data.method === "turn/started") running.set(threadId, data.params.turn?.id ?? data.params.turnId);
    else if (data.method === "turn/completed") {
      running.delete(threadId);
      log(`[${threadId?.slice(0, 8)}] turn ${data.stoppedByUser ? "stopped" : data.params.turn?.status}`);
    } else if (data.method === "item/completed") log(`[${threadId?.slice(0, 8)}] ${data.params.item?.type} ${data.params.item?.command ?? data.params.item?.text ?? ""}`.slice(0, 300));
  } else if (event === "activity") {
    log(`browser: ${data.text}${data.status === "error" ? ` (failed: ${data.error?.message})` : ""}${data.issues?.console ? ` · ${data.issues.console} console error(s)` : ""}`);
  } else if (event === "approval") {
    renderApprovals();
  } else {
    log(`${event}: ${JSON.stringify(data).slice(0, 300)}`);
  }
});

async function renderApprovals() {
  const { approvals } = await call("snapshot");
  const box = $("#approvals");
  box.replaceChildren();
  for (const approval of approvals) {
    const row = document.createElement("p");
    row.textContent = `${approval.method}: ${approval.command ?? approval.questions?.[0]?.question ?? ""} `;
    for (const decision of ["accept", "decline"]) {
      const button = document.createElement("button");
      button.textContent = decision;
      button.dataset.request = approval.requestId;
      button.dataset.decision = decision;
      button.onclick = () => call("approval.answer", { requestId: approval.requestId, decision }).then(renderApprovals, (error) => log(`answer failed: ${error.message}`));
      row.append(button);
    }
    box.append(row);
  }
}

async function refreshThreads() {
  const listed = await call("threads.list", {});
  $("#recent").replaceChildren(...listed.recentCwds.map((cwd) => Object.assign(document.createElement("option"), { value: cwd })));
  const selected = $("#thread").value;
  $("#thread").replaceChildren(...listed.data.map((thread) => Object.assign(document.createElement("option"), { value: thread.id, textContent: `${thread.owned ? "panel" : "terminal"} · ${thread.preview || thread.id.slice(0, 8)} · ${thread.cwd}` })));
  if (selected) $("#thread").value = selected;
}

const guard = (fn) => () => fn().catch((error) => log(`error ${error.code}: ${error.message}`));

$("#start").onclick = guard(async () => {
  const { path } = await call("folder.check", { path: $("#cwd").value });
  const started = await call("thread.start", { cwd: path });
  await refreshThreads();
  $("#thread").value = started.thread.id;
  log(`started ${started.thread.id} in ${started.cwd} (${started.model})`);
});
$("#send").onclick = guard(async () => {
  const threadId = $("#thread").value;
  const text = $("#text").value;
  if (running.has(threadId)) await call("turn.steer", { threadId, text });
  else await call("turn.send", { threadId, text });
  $("#text").value = "";
});
$("#stop").onclick = guard(() => call("turn.stop", { threadId: $("#thread").value }));
$("#watch").onclick = guard(async () => log(await call("thread.watch", { threadId: $("#thread").value })));
$("#history").onclick = guard(async () => {
  const page = await call("history.page", { threadId: $("#thread").value, limit: 5 });
  for (const turn of page.data) log(`turn ${turn.id.slice(0, 8)}: ${turn.items.map((item) => item.text ?? item.command ?? item.type).join(" | ").slice(0, 300)}`);
});

globalThis.panelApi = { call, events, renderApprovals, refreshThreads };

guard(async () => {
  const snapshot = await call("hello");
  log(`host ${snapshot.host.connected ? "connected" : "not connected"}; ${snapshot.approvals.length} approval(s) waiting`);
  await call("connect");
  await refreshThreads();
  await renderApprovals();
})();
