// Copyright (c) 2026 UnieAI. All rights reserved.
// The extension's manifest and constants agree with the Node side.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { EXTENSION_SOURCE } from "./install.mjs";
import { BROWSER_VERSION, EXTENSION_KEY, HOST_NAME, PROTOCOL } from "./protocol.mjs";

const read = (file) => readFileSync(path.join(EXTENSION_SOURCE, file), "utf8");
const manifest = JSON.parse(read("manifest.json"));

test("manifest.json: MV3 module worker, the development key, the version of this release", () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, BROWSER_VERSION);
  assert.equal(manifest.key, EXTENSION_KEY);
  assert.deepEqual(manifest.background, { service_worker: "background.js", type: "module" });
  assert.deepEqual([...manifest.permissions].sort(), ["alarms", "debugger", "nativeMessaging", "sidePanel", "storage", "tabGroups", "tabs"]);
  // The toolbar button opens the side panel (setPanelBehavior), so no popup is declared.
  assert.equal(manifest.side_panel?.default_path, "sidepanel.html");
  assert.equal(manifest.action?.default_popup, undefined);
  assert.equal(manifest.host_permissions, undefined, "page code runs through CDP, so no host permissions");
  assert.equal(manifest.content_scripts, undefined);
  assert.ok(manifest.action?.default_title);
});

test("names come from _locales/en and _locales/zh_TW, and every icon exists", () => {
  assert.equal(manifest.default_locale, "en");
  const used = JSON.stringify(manifest).match(/__MSG_(\w+)__/g).map((token) => token.slice(6, -2));
  for (const locale of ["en", "zh_TW"]) {
    const messages = JSON.parse(read(`_locales/${locale}/messages.json`));
    for (const key of used) assert.ok(messages[key]?.message, `${locale} has ${key}`);
  }
  for (const [size, file] of Object.entries(manifest.icons)) {
    const png = readFileSync(path.join(EXTENSION_SOURCE, file));
    assert.equal(png.readUInt32BE(16), Number(size), `${file} width`);
    assert.equal(png.readUInt32BE(20), Number(size), `${file} height`);
  }
});

test("the extension's host name and protocol match the Node side's", () => {
  const port = read("src/native-port.js");
  assert.match(port, new RegExp(`export const HOST_NAME = "${HOST_NAME.replace(/\./g, "\\.")}";`));
  assert.match(port, new RegExp(`export const PROTOCOL = ${PROTOCOL};`));
});

test("every page script the extension evaluates exists, runtime.js first", () => {
  const list = read("src/page-world.js").match(/export const PAGE_SCRIPTS = \[([^\]]*)\]/)[1];
  const scripts = [...list.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
  assert.equal(scripts[0], "page/runtime.js");
  for (const script of scripts) assert.ok(existsSync(path.join(EXTENSION_SOURCE, script)), script);
});

test("every source file starts with the copyright line", () => {
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
  for (const file of walk(EXTENSION_SOURCE).filter((name) => name.endsWith(".js"))) {
    assert.ok(readFileSync(file, "utf8").startsWith("// Copyright (c) 2026 UnieAI. All rights reserved."), file);
  }
});

test("the side panel replaces the popup; every message the pages use exists in both locales, and the locales have the same keys", () => {
  for (const gone of ["popup.html", "popup.js", "popup.css"]) assert.equal(existsSync(path.join(EXTENSION_SOURCE, gone)), false, `${gone} is gone`);
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
  const files = walk(EXTENSION_SOURCE).filter((name) => /\.(js|html)$/.test(name) && !name.includes(`${path.sep}page${path.sep}`));
  const used = new Set();
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bt\("(\w+)"/g)) used.add(match[1]);
    for (const match of text.matchAll(/data-i18n(?:-label)?="(\w+)"/g)) used.add(match[1]);
  }
  assert.ok(used.has("panelSessions") && used.has("cardMouseOnly"), "the side panel's messages are found");
  const en = JSON.parse(read("_locales/en/messages.json"));
  const zh = JSON.parse(read("_locales/zh_TW/messages.json"));
  for (const key of used) {
    assert.ok(en[key]?.message, `en has ${key}`);
    assert.ok(zh[key]?.message, `zh_TW has ${key}`);
  }
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.equal(Object.keys(en).some((key) => key.startsWith("popup")), false, "no popup messages are left");
});
