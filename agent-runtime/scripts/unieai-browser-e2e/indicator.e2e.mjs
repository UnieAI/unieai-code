// Copyright (c) 2026 UnieAI. All rights reserved.
// The agent at work, seen on the page (browser-extension/src/indicator.js, page/user-ui.js agentUi): a band in
// ink or light grey as the page is light or dark, a status tab whose caret blinks while an action is in flight,
// with Pause (this session is a terminal's: a side-panel conversation's says Stop, sidepanel.e2e.mjs), and its
// pointer where it acts, with ticks on a click; in ink and paper only; never in the way of either party's input,
// never in the agent's own screenshots, back when the page removes it, gone at pause, take-back and on a page
// the policy refuses.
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

// A button where the status tab's text sits (bottom left) and one at the very edge, under the band.
const FORM = `<!doctype html><title>Form</title>
<style>body{margin:0;padding:60px;box-sizing:border-box;height:100vh;font:16px sans-serif}
#under{position:fixed;left:40px;bottom:6px;width:120px;height:20px}
#edge{position:fixed;left:0;top:0;width:60px;height:30px}</style>
<button id="save" onclick="document.title='saved'">Save</button>
<button id="under" onclick="this.dataset.hits=(+this.dataset.hits||0)+1">Under the tab</button>
<button id="edge" onclick="this.dataset.hits=(+this.dataset.hits||0)+1">Edge</button>
<p id="count">0</p><button id="more" onclick="count.textContent=+count.textContent+1">More</button>`;

// A dark page, for the band's tone.
const DARK = `<!doctype html><title>Dark</title>
<style>body{margin:0;padding:60px;background:#0b0b0c;color:#e8e8e8;font:16px sans-serif}</style>
<button onclick="document.title='go'">Go</button>`;

/** The only colours the overlay paints: ink, paper, and their dark-page counterparts. */
const INK_AND_PAPER = ["rgb(23, 23, 23)", "rgb(255, 255, 255)", "rgb(237, 237, 237)", "rgb(10, 10, 10)"];

describe("the agent at work, on the page", { skip: chrome ? false : "no Chrome for Testing found" }, () => {
  let h;
  const state = async (part = "/form.html") => (await h.pageWorldEval(part, `globalThis.__unieai.call("agentUi.state", {})`)).value;
  const mainEval = (part, expression) => h.pageEval(part, expression);
  const session = async () => (await h.extensionEval(`unieai.sessions.listSessions()`)).find((entry) => entry.tabIds.length > 0);
  /** Run `fn(send, world)` in a DevTools session of the page (emulation holds while it lasts); `world(expression)` evaluates in the extension's world. */
  const withSession = (part, fn) =>
    h.inPage(part, async (send, sessionId) => {
      const contexts = [];
      const stop = h.devtools.on((message) => {
        if (message.sessionId === sessionId && message.method === "Runtime.executionContextCreated") contexts.push(message.params.context);
      });
      try {
        await send("Runtime.enable");
        const world = async (expression) => {
          const context = contexts.filter((entry) => entry.name === "unieai_code").at(-1);
          if (!context) throw new Error("no unieai_code world");
          const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, contextId: context.id, returnByValue: true, awaitPromise: true });
          if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
          return result.value;
        };
        return await fn(send, world);
      } finally {
        stop();
        await send("Runtime.disable").catch(() => {});
      }
    });

  before(async () => {
    h = await startHarness({ chrome, routes: { "/form.html": { body: FORM }, "/other.html": { body: "<!doctype html><title>Other</title><p>other</p>" }, "/dark.html": { body: DARK } } });
  });
  after(async () => {
    if (!h) return;
    const leftovers = await h.close();
    assert.deepEqual(leftovers, [], "no Chrome or native host process outlives the tests");
  });

  test("acting shows the band, the status tab and the pointer, in a closed shadow root the page cannot read", async () => {
    assert.equal((await h.call("navigate", { url: h.url("/form.html") })).isError, false);
    const clicked = await h.call("click", { text: "Save" });
    assert.equal(clicked.isError, false, clicked.text);
    const shown = await waitFor("the indicator", async () => {
      const value = await state();
      return value.shown && value.connected ? value : null;
    });
    assert.equal(shown.text, await h.extensionEval(`chrome.i18n.getMessage("agentWorking")`));
    assert.equal(shown.buttonText, await h.extensionEval(`chrome.i18n.getMessage("panelStop")`), "a terminal's conversation is paused from the page");
    assert.equal(shown.buttonGlyph, "pause");
    assert.ok(shown.pointer, "the pointer went where the agent clicked");
    assert.equal(await mainEval("/form.html", `document.title`), "saved", "the agent's click reached the page");
    assert.deepEqual(
      await mainEval("/form.html", `(() => { const host = document.querySelector("[data-unieai-pass]"); return [Boolean(host), host?.shadowRoot ?? null, getComputedStyle(host).pointerEvents]; })()`),
      [true, null, "none"],
      "the page sees a host it cannot open, which takes no input",
    );
    assert.equal(await mainEval("/form.html", `document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight`), true, "no layout change");

    // The tab sits flush with the band's bottom-left corner; on a white page the band is ink.
    const viewport = await mainEval("/form.html", `innerHeight`);
    assert.deepEqual([shown.tab.x, shown.tab.y + shown.tab.height, shown.tab.height], [0, viewport, 32]);
    assert.ok(Number.isInteger(shown.tab.width), `the tab is a whole number of pixels wide (${shown.tab.width})`);
    assert.equal(shown.tone, "light");
    assert.equal(shown.band, "rgb(23, 23, 23)");
    // Ink and paper, nothing of the old look: no accent, glow, rings, filters or drop shadows.
    for (const colour of shown.colours) assert.ok(INK_AND_PAPER.includes(colour), `${colour} is not ink or paper (${shown.colours.join(", ")})`);
    assert.deepEqual(shown.filters, [], "no filter");
    assert.deepEqual(shown.shadows, ["rgb(255, 255, 255) 0px 0px 0px 1px inset"], "the only shadow is the band's keyline");
    for (const gone of ["glow", "label", "ring", "tag"]) assert.equal(shown.classes.includes(gone), false, `no .${gone}`);
    for (const name of shown.animations) assert.ok(["blink", "tick"].includes(name), `no other animation (${name})`);
  });

  test("never in the way: the agent's click under the tab, the person's click on the tab's text and under the band", async () => {
    const under = await h.call("click", { text: "Under the tab" });
    assert.equal(under.isError, false, under.text);
    assert.equal(await mainEval("/form.html", `document.querySelector("#under").dataset.hits`), "1", "the agent's own click passes through its tab");
    assert.match(under.text, /button "Under the tab"/, "the target is the page's button, not the overlay");
    await waitFor("the agent done acting", async () => ((await state()).acting ? null : true));
    const value = await state();
    assert.equal(value.tabTakesInput, false, "only the tab's button takes input");
    const underAt = await mainEval("/form.html", `(() => { const r = document.querySelector("#under").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    assert.ok(underAt.x < value.button.x - 40 && underAt.y > value.tab.y, "the page's button lies under the tab's text, not its button");
    await h.clickInPage("/form.html", "#under");
    assert.equal(await mainEval("/form.html", `document.querySelector("#under").dataset.hits`), "2", "the person's click on the tab's text reaches the page");
    await h.clickInPage("/form.html", "#edge");
    assert.equal(await mainEval("/form.html", `document.querySelector("#edge").dataset.hits`), "1", "the band takes no click");
  });

  test("the caret blinks while an action is in flight and holds still between actions; a click shows ticks", async () => {
    const before = await state();
    assert.equal((await h.call("click", { text: "More" })).isError, false);
    const after = await state();
    assert.ok(after.blinks > before.blinks, "the action set the caret blinking");
    assert.equal(after.clicks, before.clicks + 1, "the click showed its ticks");
    assert.equal((await h.call("click", { text: "More", kind: "hover" })).isError, false);
    assert.equal((await state()).clicks, before.clicks + 1, "a hover shows none");
    await waitFor("still between actions", async () => {
      const value = await state();
      return value.busy === false && value.caret.animation === "none" ? true : null;
    }, { timeoutMs: 6000 });
    assert.equal((await state()).shown, true, "and the band stays while the agent is at work");

    // What the page draws while an action is in flight: a stepped blink, and stepped ticks on a click.
    const busy = await h.pageWorldEval("/form.html", `(async () => {
      await globalThis.__unieai.call("agentUi.keep", { active: true });
      await globalThis.__unieai.call("agentUi.point", { x: 200, y: 200, kind: "click" });
      return (await globalThis.__unieai.call("agentUi.state", {})).value;
    })()`);
    assert.equal(busy.busy, true);
    assert.deepEqual(busy.caret, { animation: "blink", timing: "steps(1)" });
    assert.deepEqual(busy.ticks, { animation: "tick", timing: "steps(1)" });
    await waitFor("still again", async () => ((await state()).busy === false ? true : null), { timeoutMs: 6000 });
  });

  test("with reduced motion the caret holds still and a click's ticks show once without stepping", async () => {
    const value = await withSession("/form.html", async (send, world) => {
      await send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
      return world(`(async () => {
        await globalThis.__unieai.call("agentUi.keep", { active: true });
        await globalThis.__unieai.call("agentUi.point", { x: 200, y: 200, kind: "click" });
        return (await globalThis.__unieai.call("agentUi.state", {})).value;
      })()`);
    });
    assert.equal(value.busy, true);
    assert.equal(value.caret.animation, "none", "the caret holds still");
    assert.equal(value.ticks.animation, "tick-still", "the ticks show at their outer place, once");
    await waitFor("still again", async () => ((await state()).busy === false ? true : null), { timeoutMs: 6000 });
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
    // Neither a script's click nor one before the tab has been up long enough counts.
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

  test("the band follows the page's own background: light grey on a dark page, and a page that switches theme", async () => {
    assert.equal((await h.call("navigate", { url: h.url("/dark.html") })).isError, false);
    assert.equal((await h.call("click", { text: "Go" })).isError, false);
    const dark = await waitFor("dark", async () => {
      const value = await state("/dark.html");
      return value.shown && value.tone === "dark" ? value : null;
    });
    assert.equal(dark.band, "rgb(237, 237, 237)");
    assert.deepEqual(dark.shadows, ["rgb(10, 10, 10) 0px 0px 0px 1px inset"], "the keyline is the dark tone");
    for (const colour of dark.colours) assert.ok(INK_AND_PAPER.includes(colour), colour);
    // The page turns light: the band follows at the next renewal of its lease.
    await mainEval("/dark.html", `document.body.style.background = "#ffffff", true`);
    await waitFor("light", async () => ((await state("/dark.html")).band === "rgb(23, 23, 23)" ? true : null), { timeoutMs: 5000 });
    // A dark root in another colour space, the body without a colour of its own.
    await mainEval("/dark.html", `document.body.style.background = "transparent", document.documentElement.style.background = "oklch(0.2 0.01 260)", true`);
    await waitFor("dark again", async () => ((await state("/dark.html")).tone === "dark" ? true : null), { timeoutMs: 5000 });
  });
});
