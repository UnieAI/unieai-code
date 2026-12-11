// Copyright (c) 2026 UnieAI. All rights reserved.
// The on-page indicator's tone (browser-extension/page/user-ui.js pageTone): light or dark from the page's own
// background, so its band is ink on a light page and light grey on a dark one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { EXTENSION_SOURCE } from "./install.mjs";

// The page script as the extension evaluates it, in a context of its own: its top-level functions are the context's.
const page = vm.createContext({ __unieai: { define() {} } });
vm.runInContext(readFileSync(path.join(EXTENSION_SOURCE, "page/user-ui.js"), "utf8"), page);
const { pageTone, rgbaOf } = page;

const WHITE = [255, 255, 255, 1];
const CLEAR = [0, 0, 0, 0];

test("pageTone: the body's colour when it has one, else the root's, else white", () => {
  assert.equal(pageTone(WHITE, WHITE), "light");
  assert.equal(pageTone([11, 11, 12, 1], WHITE), "dark", "a dark body over a white root");
  assert.equal(pageTone(CLEAR, [10, 10, 10, 1]), "dark", "no body colour: the root's");
  assert.equal(pageTone(CLEAR, CLEAR), "light", "neither: the white canvas");
  assert.equal(pageTone(null, null), "light", "nothing known: white");
  assert.equal(pageTone([250, 250, 250, 1], [10, 10, 10, 1]), "light", "the body wins over the root");
});

test("pageTone: the band takes the tone that stands out more, around a luminance of 0.18", () => {
  assert.equal(pageTone([128, 128, 128, 1], null), "light", "mid grey (0.22): ink stands out more");
  assert.equal(pageTone([110, 110, 110, 1], null), "dark", "darker grey (0.16): light grey stands out more");
  assert.equal(pageTone([36, 41, 47, 1], null), "dark", "a slate dark theme");
  assert.equal(pageTone([255, 227, 194, 1], null), "light", "a pale tint");
  assert.equal(pageTone([0, 0, 255, 1], null), "dark", "saturated blue is dark");
  assert.equal(pageTone([255, 255, 0, 1], null), "light", "yellow is light");
});

test("pageTone: translucent colours are blended over what is under them", () => {
  assert.equal(pageTone([0, 0, 0, 0.9], WHITE), "dark");
  assert.equal(pageTone([0, 0, 0, 0.2], WHITE), "light");
  assert.equal(pageTone([0, 0, 0, 0.3], [0, 0, 0, 0.6]), "dark", "two translucent layers add up");
  assert.equal(pageTone(CLEAR, CLEAR, { darkCanvas: true }), "dark", "a page in a dark scheme with no colour shows the dark canvas");
  assert.equal(pageTone(WHITE, CLEAR, { darkCanvas: true }), "light", "its own colour still wins");
});

test("rgbaOf reads computed colours; other colour spaces go through a canvas the page has", () => {
  assert.deepEqual([...rgbaOf("rgb(11, 11, 12)")], [11, 11, 12, 1]);
  assert.deepEqual([...rgbaOf("rgba(0, 0, 0, 0)")], [0, 0, 0, 0]);
  assert.deepEqual([...rgbaOf("rgba(23, 23, 23, 0.5)")], [23, 23, 23, 0.5]);
  assert.deepEqual([...rgbaOf("rgb(23 23 23 / 50%)")], [23, 23, 23, 0.5]);
  assert.deepEqual([...rgbaOf("transparent")], [0, 0, 0, 0]);
  // No canvas here (Node): unknown, which pageTone passes over.
  assert.equal(rgbaOf("oklch(0.2 0.01 260)"), null);
  assert.equal(pageTone(rgbaOf("oklch(0.2 0.01 260)"), WHITE), "light");
});
