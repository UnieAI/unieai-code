// The two rabi capabilities uac switches on by itself: cross-session search and
// the Ralph loop. Both are plain patch rows in config.mjs, so the test is about
// the generated YAML — rabi rejects a patch row that does not restate the whole
// config of an existing plugin, and a row that silently disappears leaves the
// tool list short without anything failing.
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderPatch, selectPlugins } from "./config.mjs";

const patch = (options = {}) =>
  renderPatch({ defaultModel: "A", plugins: selectPlugins({}), home: "/h", ...options });

test("session search: the index plugin is switched on at first search, not at boot", () => {
  const text = patch();
  // rabi's base profile mounts this plugin `openAt: never`, which is why the
  // session tools were registered but could answer nothing. A patch row
  // replaces the plugin's whole config object, so `path` has to be restated.
  assert.match(text, /^- id: session-query-sqlite\n {2}config:\n {4}path: ':memory:'\n {4}openAt: first-search$/m);
  // 'file:'/'sqlite:' — a typo here would put an index file in the rabi home.
  assert.match(text, /^ {4}- id: tool-session-query\n {6}name: '@unieai\/rabi-tool-session-query'$/m);
});

test("minimal mode does not add the session tools", () => {
  const text = patch({ mode: "minimal" });
  assert.doesNotMatch(text, /@unieai\/rabi-tool-session-query/);
  // Nothing else would build the index in minimal mode, so the plugin stays as
  // the profile mounts it.
  assert.doesNotMatch(text, /openAt: first-search/);
});
