// Copyright (c) 2026 UnieAI. All rights reserved.
// The launcher refuses an unsupported Node.js and says what to install.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("../bin/codex.js", import.meta.url));

/** Run the launcher as if this Node.js were `version`. */
function launch(version) {
  const pretend = `Object.defineProperty(process.versions, "node", { value: "${version}" }); Object.defineProperty(process, "version", { value: "v${version}" });`;
  return spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(pretend)}`, launcher, "--version"],
    { encoding: "utf8" },
  );
}

test("an unsupported Node.js is refused with how to install one", () => {
  for (const version of ["18.20.8", "22.23.2", "23.11.0", "24.22.2", "25.9.0", "26.13.0"]) {
    const { status, stderr } = launch(version);
    assert.equal(status, 1, version);
    assert.ok(stderr.includes(`This is v${version}, so it did not start.`), stderr);
    assert.match(stderr, /無法啟動[\s\S]*nvm install 24/);
  }
});

test("a supported Node.js goes on to the CLI", () => {
  for (const version of ["24.22.3", "24.30.0", "26.13.1", "27.0.0"]) {
    assert.ok(!launch(version).stderr.includes("needs Node.js"), version);
  }
});
