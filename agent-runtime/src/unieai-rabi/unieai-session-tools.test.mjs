// Cross-session search, which uac switches on by itself with plain patch rows in
// config.mjs, so the test is about
// the generated YAML — rabi rejects a patch row that does not restate the whole
// config of an existing plugin, and a row that silently disappears leaves the
// tool list short without anything failing.
import { test } from "node:test";
import assert from "node:assert/strict";

import { renderPatch, selectPlugins } from "./config.mjs";

const patch = (options = {}) =>
  renderPatch({ defaultModel: "A", plugins: selectPlugins({}), home: "/h", ...options });

test("session search: the index is filled after start, and a search waits for it", () => {
  const text = patch();
  assert.match(text, /^- id: session-search-sqlite\n {2}config:\n {4}warmup: true\n {4}queryWaitMs: 10000$/m);
  assert.match(text, /^ {4}- id: tool-session-query\n {6}name: '@unieai\/rabi-tool-session-query'$/m);
});

test("minimal mode does not add the session tools", () => {
  const text = patch({ mode: "minimal" });
  assert.doesNotMatch(text, /@unieai\/rabi-tool-session-query/);
  // Nothing else would build the index in minimal mode, so the plugin stays as
  // the profile mounts it.
  assert.doesNotMatch(text, /session-search-sqlite/);
});
