// Copyright (c) 2026 UnieAI. All rights reserved.
// The agent at work, seen on the page (browser-extension/src/indicator.js, page/user-ui.js agentUi): a frame
// whose glow breathes while an action is in flight, and a label with Pause (this session is a terminal's: a
// side-panel conversation's says Stop, sidepanel.e2e.mjs), its pointer where it acts; never in the way of either party's input,
// never in the agent's own screenshots, back when the page removes it, gone at pause, take-back and
// on a page the policy refuses.
//
//   node --test --test-concurrency=1 agent-runtime/scripts/unieai-browser-e2e/indicator.e2e.mjs
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { findChrome, startHarness } from "./harness.mjs";

const chrome = findChrome();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, fn, { timeoutMs = 20_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn().catch((error) => ({ error: error.message }));
    if (last && !last.error) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timed out waiting for ${what} (last: ${JSON.stringify(last)})`);
}

// A button where the label sits (bottom centre) and one at the very edge, under the frame.
const FORM = `<!doctype html><title>Form</title>
<style>body{margin:0;padding:60px;box-sizing:border-box;height:100vh;font:16px sans-serif}
#under{position:fixed;left:50%;bottom:14px;transform:translateX(-50%);width:260px;height:30px}
#edge{position:fixed;left:0;top:0;width:60px;height:30px}</style>
<button id="save" onclick="document.title='saved'">Save</button>
<button id="under" onclick="this.dataset.hits=(+this.dataset.hits||0)+1">Under the label</button>
<button id="edge" onclick="this.dataset.hits=(+this.dataset.hits||0)+1">Edge</button>
<p id="count">0</p><button id="more" onclick="count.textContent=+count.textContent+1">More</button>`;

describe("the agent at work, on the page", { skip: chrome ? false : "no Chrome for Testing found" }, () => {
  let h;
  const state = async (part = "/form.html") => (await h.pageWorldEval(part, `globalThis.__unieai.call("agentUi.state", {})`)).value;
  const mainEval = (part, expression) => h.pageEval(part, expression);
  const session = async () => (await h.extensionEval(`unieai.sessions.listSessions()`)).find((entry) => entry.tabIds.length > 0);

  before(async () => {
    h = await startHarness({ chrome, routes: { "/form.html": { body: FORM }, "/other.html": { body: "<!doctype html><title>Other</title><p>other</p>" } } });
  });
  after(async () => {
    if (!h) return;
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
  });

  test("acting shows the frame, the label and the pointer, in a closed shadow root the page cannot read", async () => {
    assert.equal((await h.call("navigate", { url: h.url("/form.html") })).isError, false);
    const clicked = await h.call("click", { text: "Save" });
    assert.equal(clicked.isError, false, clicked.text);
    const shown = await waitFor("the indicator", async () => {
      const value = await state();
      return value.shown && value.connected ? value : null;
    });
    assert.equal(shown.text, await h.extensionEval(`chrome.i18n.getMessage("agentWorking")`));
    assert.equal(shown.buttonText, await h.extensionEval(`chrome.i18n.getMessage("panelStop")`), "a terminal's conversation is paused from the page");
    assert.ok(shown.pointer, "the pointer went where the agent clicked");
    assert.equal(await mainEval("/form.html", `document.title`), "saved", "the agent's click reached the page");
    assert.deepEqual(
      await mainEval("/form.html", `(() => { const host = document.querySelector("[data-unieai-pass]"); return [Boolean(host), host?.shadowRoot ?? null, getComputedStyle(host).pointerEvents]; })()`),
      [true, null, "none"],
      "the page sees a host it cannot open, which takes no input",
    );
    assert.equal(await mainEval("/form.html", `document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight`), true, "no layout change");
  });

  test("never in the way: the agent's click under the label, the person's click under the frame", async () => {
    const under = await h.call("click", { text: "Under the label" });
    assert.equal(under.isError, false, under.text);
    assert.equal(await mainEval("/form.html", `document.querySelector("#under").dataset.hits`), "1", "the agent's own click passes through its label");
    assert.match(under.text, /button "Under the label"/, "the target is the page's button, not the overlay");
    await h.clickInPage("/form.html", "#edge");
    assert.equal(await mainEval("/form.html", `document.querySelector("#edge").dataset.hits`), "1", "the frame takes no click");
  });

  test("the glow breathes while an action is in flight and holds still between actions", async () => {
    assert.equal((await h.call("click", { text: "More" })).isError, false);
    assert.equal((await state()).busy, true, "just after an action it is still breathing (one full breath at least)");
    await waitFor("still between actions", async () => ((await state()).busy === false ? true : null), { timeoutMs: 6000 });
    assert.equal((await state()).shown, true, "and the frame stays while the agent is at work");
  });

  test("the page cannot take it away: removed or hidden, it comes back", async () => {
    await mainEval("/form.html", `document.querySelector("[data-unieai-pass]").remove()`);
    await waitFor("put back", async () => (await mainEval("/form.html", `Boolean(document.querySelector("[data-unieai-pass]"))`)) || null);
    await mainEval("/form.html", `document.querySelector("[data-unieai-pass]").style.setProperty("display", "none", "important")`);
    await waitFor("restyled back", async () => (await mainEval("/form.html", `getComputedStyle(document.querySelector("[data-unieai-pass]")).display !== "none"`)) || null);
  });

  test("the agent's screenshots do not show it, and it is back afterwards", async () => {
    const before = await h.extensionEval(`unieai.indicator.debugState().conceals`);
    const shot = await h.call("screenshot", {});
    assert.equal(shot.isError, false, shot.text);
    assert.equal(await h.extensionEval(`unieai.indicator.debugState().conceals`), before + 1);
    const value = await state();
    assert.equal(value.shown && !value.hidden, true, "shown again after the capture");
  });

  test("it adds no noticeable time to an action", async () => {
    const time = async () => {
      const started = performance.now();
      for (let i = 0; i < 8; i++) assert.equal((await h.call("click", { text: "More" })).isError, false);
      return (performance.now() - started) / 8;
    };
    await time();
    const withIt = await time();
    await h.extensionEval(`unieai.indicator.setEnabled(false), true`);
    const without = await time();
    await h.extensionEval(`unieai.indicator.setEnabled(true), true`);
    console.log(`# a click: ${withIt.toFixed(0)} ms with the indicator, ${without.toFixed(0)} ms without`);
    assert.ok(withIt - without < 150, `${withIt.toFixed(0)} ms against ${without.toFixed(0)} ms`);
  });

  test("Pause in the page pauses the conversation and takes the indicator down at once", async () => {
    assert.equal((await h.call("click", { text: "Save" })).isError, false);
    const value = await waitFor("shown", async () => {
      const current = await state();
      return current.shown && !current.acting ? current : null;
    });
    // Neither a script's click nor one before the label has been up long enough counts.
    await h.pageWorldEval("/form.html", `true`);
    await mainEval("/form.html", `document.querySelector("[data-unieai-pass]").click(), true`);
    await sleep(900);
    assert.equal((await session()).stopped, false, "a script cannot press it");
    await h.inPage("/form.html", async (send) => {
      const { x, y } = value.button;
      await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
      await send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
      await send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    });
    const paused = await waitFor("paused", async () => ((await h.extensionEval(`unieai.sessions.listSessions()`)).find((entry) => entry.stopped) ?? null));
    // Taken down before the debugger lets go: within moments, not at the lease's end.
    await waitFor("gone with the pause", async () => ((await mainEval("/form.html", `Boolean(document.querySelector("[data-unieai-pass]"))`)) ? null : true), { timeoutMs: 1500 });
    const refused = await h.call("click", { text: "Save" });
    assert.equal(refused.code, "stopped_by_user", refused.text);
    assert.match(refused.text, /paused/);
    await h.extensionEval(`unieai.sessions.resumeSession(${JSON.stringify(paused.id)}), true`);
  });

  test("taken back, it goes at once; a new page gets it again; a page the policy refuses never does", async () => {
    assert.equal((await h.call("click", { text: "Save" })).isError, false);
    await waitFor("shown", async () => (await state()).shown || null);
    const { id, tabIds } = await session();
    await h.extensionEval(`unieai.sessions.releaseTab(unieai.sessions.getSession(${JSON.stringify(id)}), ${tabIds[0]}).then(() => true)`);
    await waitFor("gone with the tab", async () => ((await mainEval("/form.html", `Boolean(document.querySelector("[data-unieai-pass]"))`)) ? null : true), { timeoutMs: 1500 });

    // The released tab is the person's now; the agent opens another.
    assert.equal((await h.call("navigate", { url: h.url("/form.html?again=1") })).isError, false);
    assert.equal((await h.call("click", { text: "Save" })).isError, false);
    await waitFor("shown", async () => (await state("?again=1")).shown || null);
    assert.equal((await h.call("navigate", { url: h.url("/other.html") })).isError, false);
    await waitFor("on the new page", async () => (await state("/other.html")).shown || null);

    await h.extensionEval(`chrome.storage.local.set({ blockedHosts: "127.0.0.1\\nlocalhost" }).then(() => true)`);
    try {
      await waitFor("taken down on a refused page", async () => ((await mainEval("/other.html", `Boolean(document.querySelector("[data-unieai-pass]"))`)) ? null : true));
    } finally {
      await h.extensionEval(`chrome.storage.local.remove("blockedHosts").then(() => true)`);
    }
  });
});
