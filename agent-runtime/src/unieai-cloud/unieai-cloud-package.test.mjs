// Copyright (c) 2026 UnieAI. All rights reserved.
// A project and its conversation leave, are restored, and come back as a branch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { packConversation, projectKey } from "./unieai-cloud-conversation.mjs";
import { packForCloud, restoreFromPackage } from "./unieai-cloud-package.mjs";
import { inspectProject, looksSecret, packProject, packResult, pullResult, restoreCheckpoint, restoreProject, saveCheckpoint } from "./unieai-cloud-project.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const put = (root, path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const status = (root) => git(root, "status", "--porcelain=v1", "-uall");

function scratch(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cloud-test-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Two commits, then one change of every kind. */
function project(dir, name = "app") {
  const root = join(dir, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-q", "-b", "feature/x");
  put(root, "a.txt", "one\n");
  put(root, "gone.txt", "bye\n");
  put(root, "both.txt", "1\n");
  put(root, ".gitignore", "ignored/\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "first");
  put(root, "a.txt", "two\n");
  git(root, "commit", "-qam", "second");
  return root;
}
function dirty(root) {
  put(root, "a.txt", "unstaged\n");
  put(root, "both.txt", "staged\n");
  git(root, "add", "both.txt");
  put(root, "both.txt", "staged then edited\n");
  put(root, "new-staged.txt", "s\n");
  git(root, "add", "new-staged.txt");
  put(root, "dir/space ü*.txt", "u\n");
  put(root, "ignored/x", "no\n");
  rmSync(join(root, "gone.txt"));
}
const fingerprint = (root) => [status(root), git(root, "for-each-ref"), git(root, "stash", "list"), git(root, "count-objects", "-v"), readFileSync(join(root, ".git/index")).toString("hex")];

function conversation(dir, { open = false, cwd = "/somewhere/app" } = {}) {
  const uacDir = join(dir, "uac");
  const at = join(uacDir, "rabi-home/sessions", projectKey(cwd), "sess-1");
  mkdirSync(at, { recursive: true });
  const body = [{ type: "turn/start" }, { type: "user/message", text: "hi 你好" }, ...(open ? [] : [{ type: "turn/end" }])];
  writeFileSync(
    join(at, "session.v4.jsonl.zstd"),
    Buffer.concat([zstdCompressSync(`${JSON.stringify({ type: "session", version: 4, id: "sess-1", cwd })}\n`), ...body.map((line) => zstdCompressSync(`${JSON.stringify(line)}\n`))]),
  );
  const thread = { id: "thread-1", cwd, model: "M", name: "hi", turnIds: ["t1"], turnMeta: { t1: { anchor: 1 } }, engineState: { sessionId: "sess-1" }, mcpOverrides: { x: { token: "SECRET-TOKEN" } }, permissions: { sandbox: "danger-full-access" } };
  writeFileSync(join(uacDir, "threads.json"), JSON.stringify({ version: 1, threads: { "thread-1": thread } }));
  return uacDir;
}

test("uncommitted work is restored as it was, and the repository it left is untouched", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  dirty(root);
  const before = fingerprint(root);
  const packed = await packProject({ cwd: join(root, "dir"), outDir: join(dir, "out") });
  assert.deepEqual(fingerprint(root), before);
  assert.equal(packed.history, "full");

  const dest = join(dir, "cloud");
  await restoreProject({ packDir: join(dir, "out"), project: packed, dest });
  assert.equal(status(dest), status(root));
  assert.equal(git(dest, "rev-parse", "HEAD"), git(root, "rev-parse", "HEAD"));
  assert.equal(git(dest, "branch", "--show-current"), "feature/x");
  assert.equal(git(dest, "diff"), git(root, "diff"));
  assert.equal(git(dest, "diff", "--cached"), git(root, "diff", "--cached"));
  assert.equal(git(dest, "log", "--format=%s"), "second\nfirst");
  assert.equal(existsSync(join(dest, "ignored")), false);
});

test("credential files stay, staged or not, and committed ones are named", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  put(root, "prod.env", "K=committed\n");
  git(root, "add", "prod.env");
  git(root, "commit", "-qm", "env");
  put(root, "prod.env", "K=NEWSECRET1\n");
  put(root, ".env", "K=NEWSECRET2\n");
  put(root, "keys/server.pem", "NEWSECRET3\n");
  put(root, ".env.example", "K=\n");
  git(root, "add", "keys/server.pem", "prod.env");
  const seen = await inspectProject({ cwd: root });
  assert.deepEqual(seen.committedSecrets, ["prod.env"]);
  assert.deepEqual(seen.untracked, [".env.example"]);
  assert.deepEqual(seen.excluded.map(({ path, reason }) => `${path} ${reason}`).sort(), [".env credentials", "keys/server.pem credentials", "prod.env credentials_change"]);
  const packed = await packProject({ cwd: root, outDir: join(dir, "out") });
  const dest = join(dir, "cloud");
  await restoreProject({ packDir: join(dir, "out"), project: packed, dest });
  assert.equal(readFileSync(join(dest, "prod.env"), "utf8"), "K=committed\n");
  assert.equal(status(dest), "?? .env.example");
  for (const object of git(dest, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)").split("\n")) {
    assert.doesNotMatch(git(dest, "cat-file", "-p", object), /NEWSECRET/);
  }
});

test("names that hold credentials, and names that only look like it", () => {
  for (const path of [".env", "a/.env.local", "id_ed25519", "x/.ssh/config", "tls.key", ".npmrc", "service-account-prod.json"]) assert.equal(looksSecret(path), true, path);
  for (const path of [".env.example", "environment.ts", "keys.ts", "id_rsa.pub", "src/credentials/index.ts", "monkey.txt"]) assert.equal(looksSecret(path), false, path);
});

test("the cloud's commits and loose changes come back as a branch beside newer local work", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  dirty(root);
  const packed = await packProject({ cwd: root, outDir: join(dir, "out") });
  const dest = join(dir, "cloud");
  await restoreProject({ packDir: join(dir, "out"), project: packed, dest });
  assert.deepEqual(await packResult({ cwd: dest, packDir: join(dir, "out"), project: packed, outDir: join(dir, "none") }), { changed: false });

  put(dest, "cloud.txt", "c\n");
  git(dest, "add", "cloud.txt");
  git(dest, "commit", "-qm", "cloud commit");
  put(dest, "a.txt", "cloud edit\n");
  const result = await packResult({ cwd: dest, packDir: join(dir, "out"), project: packed, outDir: join(dir, "back") });

  // Meanwhile the same file changed here too.
  put(root, "a.txt", "newer local edit\n");
  const files = [status(root), readFileSync(join(root, ".git/index")).toString("hex"), git(root, "rev-parse", "HEAD")];
  const pull = () => pullResult({ cwd: root, packDir: join(dir, "back"), project: packed, result, branch: "unieai-cloud/1" });
  await pull();
  assert.deepEqual([status(root), readFileSync(join(root, ".git/index")).toString("hex"), git(root, "rev-parse", "HEAD")], files);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "newer local edit\n");
  assert.equal(git(root, "show", "unieai-cloud/1:a.txt"), "cloud edit");
  assert.equal(git(root, "log", "--format=%s", "HEAD..unieai-cloud/1"), "Work done in the cloud\ncloud commit");
  git(root, "fsck", "--connectivity-only");
  await assert.rejects(pull(), { code: "branch_exists" });
});

test("without cloud commits, the branch's last commit is only the cloud's work", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  dirty(root);
  const packed = await packProject({ cwd: root, outDir: join(dir, "out") });
  const dest = join(dir, "cloud");
  await restoreProject({ packDir: join(dir, "out"), project: packed, dest });
  put(dest, "cloud.txt", "c\n");
  const result = await packResult({ cwd: dest, packDir: join(dir, "out"), project: packed, outDir: join(dir, "back") });
  await pullResult({ cwd: root, packDir: join(dir, "back"), project: packed, result, branch: "back" });
  assert.equal(git(root, "show", "--format=", "--name-only", "back"), "cloud.txt");
});

test("a shallow clone goes without history and its result still lands on the real commit", async (t) => {
  const dir = scratch(t);
  const origin = project(dir, "origin");
  git(dir, "clone", "-q", "--depth=1", `file://${origin}`, "shallow");
  const root = join(dir, "shallow");
  put(root, "a.txt", "edit\n");
  const packed = await packProject({ cwd: root, outDir: join(dir, "out") });
  assert.equal(packed.history, "snapshot");
  const dest = join(dir, "cloud");
  await restoreProject({ packDir: join(dir, "out"), project: packed, dest });
  assert.equal(status(dest), " M a.txt");
  put(dest, "cloud.txt", "c\n");
  const result = await packResult({ cwd: dest, packDir: join(dir, "out"), project: packed, outDir: join(dir, "back") });
  await pullResult({ cwd: root, packDir: join(dir, "back"), project: packed, result, branch: "back" });
  assert.equal(git(root, "rev-parse", "back^"), git(root, "rev-parse", "HEAD"));
  assert.equal(git(root, "diff", "--name-only", "HEAD", "back"), "a.txt\ncloud.txt");
});

test("projects that cannot move say why", async (t) => {
  const dir = scratch(t);
  mkdirSync(join(dir, "plain"));
  await assert.rejects(inspectProject({ cwd: join(dir, "plain") }), { code: "not_git" });
  mkdirSync(join(dir, "empty"));
  git(join(dir, "empty"), "init", "-q");
  await assert.rejects(inspectProject({ cwd: join(dir, "empty") }), { code: "no_commit" });

  const root = project(dir);
  put(root, "big.bin", "x".repeat(5000));
  await assert.rejects(inspectProject({ cwd: root, maxBytes: 1000 }), { code: "too_large" });
  rmSync(join(root, "big.bin"));
  writeFileSync(join(root, ".git/MERGE_HEAD"), `${git(root, "rev-parse", "HEAD")}\n`);
  await assert.rejects(inspectProject({ cwd: root }), { code: "in_progress" });
  rmSync(join(root, ".git/MERGE_HEAD"));

  const library = project(dir, "library");
  git(root, "submodule", "add", "-q", library, "lib");
  git(root, "commit", "-qm", "submodule");
  assert.deepEqual((await inspectProject({ cwd: root })).submodules, ["lib"]);
  put(root, "lib/a.txt", "changed\n");
  await assert.rejects(inspectProject({ cwd: root }), { code: "dirty_submodule" });

  put(library, ".gitattributes", "*.bin filter=lfs\n");
  put(library, "x.bin", "v\n");
  git(library, "-c", "filter.lfs.clean=cat", "-c", "filter.lfs.required=false", "add", "-A");
  await assert.rejects(inspectProject({ cwd: library }), { code: "lfs" });
});

test("a whole package is restored, without tokens, permissions or the old path in its settings", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  dirty(root);
  const uacDir = conversation(dir, { cwd: root });
  const packDir = join(dir, "pack");
  const { manifest } = await packForCloud({ cwd: root, uacDir, threadId: "thread-1", outDir: packDir });
  const text = readFileSync(join(packDir, "manifest.json"), "utf8");
  assert.doesNotMatch(text, /SECRET-TOKEN|danger-full-access/);
  assert.equal(text.includes(root), false);

  const dest = join(dir, "cloud app");
  const cloudUac = join(dir, "cloud-uac");
  const { threadId } = await restoreFromPackage({ packDir, dest, uacDir: cloudUac });
  assert.equal(threadId, "thread-1");
  const log = readFileSync(join(cloudUac, "rabi-home/sessions", projectKey(dest), "sess-1/session.v4.jsonl.zstd"));
  const lines = zstdDecompressSync(log).toString().trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines, [{ type: "session", version: 4, id: "sess-1", cwd: dest }, { type: "turn/start" }, { type: "user/message", text: "hi 你好" }, { type: "turn/end" }]);
  // Rabi refuses a log whose first frame holds more than the header line.
  const second = log.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), 4);
  assert.equal(zstdDecompressSync(log.subarray(0, second)).toString(), `${JSON.stringify(lines[0])}\n`);
  const saved = JSON.parse(readFileSync(join(cloudUac, "threads.json"), "utf8")).threads["thread-1"];
  assert.equal(saved.cwd, dest);
  assert.deepEqual(saved.engineState, { sessionId: "sess-1" });

  // Pressed twice: the second finds it there and leaves nothing behind.
  await assert.rejects(restoreFromPackage({ packDir, dest: join(dir, "again"), uacDir: cloudUac }), { code: "already_there" });
  assert.equal(existsSync(join(dir, "again")), false);

  // Damaged on the way: nothing is restored.
  for (const file of [manifest.project.bundle.file, manifest.conversation.file]) {
    const whole = readFileSync(join(packDir, file));
    appendFileSync(join(packDir, file), "x");
    await assert.rejects(restoreFromPackage({ packDir, dest: join(dir, "bad"), uacDir: join(dir, "bad-uac") }), { code: "hash_mismatch" });
    assert.equal(existsSync(join(dir, "bad")), false);
    assert.equal(existsSync(join(dir, "bad-uac")), false);
    writeFileSync(join(packDir, file), whole);
  }
});

test("a conversation that is still working does not move", async (t) => {
  const dir = scratch(t);
  await assert.rejects(packConversation({ uacDir: conversation(dir, { open: true }), threadId: "thread-1", outDir: join(dir, "out") }), { code: "busy" });
  const root = project(dir);
  await assert.rejects(packForCloud({ cwd: root, uacDir: join(dir, "uac"), threadId: "thread-1", outDir: join(dir, "pack") }), { code: "busy" });
  assert.equal(existsSync(join(dir, "pack")), false);
  assert.equal(existsSync(join(dir, "pack.partial")), false);
});

test("a recycled sandbox continues from its last whole checkpoint, and the result still comes back", async (t) => {
  const dir = scratch(t);
  const root = project(dir);
  dirty(root);
  const out = join(dir, "out");
  const packed = await packProject({ cwd: root, outDir: out });
  const first = join(dir, "box1");
  const saved = join(dir, "saved");
  assert.equal(await restoreCheckpoint({ dir: saved, dest: join(dir, "none") }), null);
  await restoreProject({ packDir: out, project: packed, dest: first });
  put(first, ".env", "K=made in the cloud\n");
  for (const turn of ["one", "two", "three"]) {
    put(first, "cloud.txt", `${turn}\n`);
    await saveCheckpoint({ cwd: first, dir: saved, now: () => 1000 });
  }
  const before = status(first);
  // Cut off while saving the next one.
  mkdirSync(join(saved, "checkpoint-000000000009999.partial"));
  rmSync(first, { recursive: true });

  const second = join(dir, "box2");
  assert.deepEqual(await restoreCheckpoint({ dir: saved, dest: second }), { name: "checkpoint-000000000001002", skipped: false });
  assert.equal(status(second), before);
  assert.equal(readFileSync(join(second, "cloud.txt"), "utf8"), "three\n");
  assert.equal(readFileSync(join(second, ".env"), "utf8"), "K=made in the cloud\n");

  // The credential file made there stays there.
  const result = await packResult({ cwd: second, packDir: out, project: packed, outDir: join(dir, "back") });
  await pullResult({ cwd: root, packDir: join(dir, "back"), project: packed, result, branch: "back" });
  assert.equal(git(root, "show", "--format=", "--name-only", "back"), "cloud.txt");

  // The newest is damaged: the one before it is used.
  appendFileSync(join(saved, "checkpoint-000000000001002", "project.bundle"), "x");
  const third = join(dir, "box3");
  assert.deepEqual(await restoreCheckpoint({ dir: saved, dest: third }), { name: "checkpoint-000000000001001", skipped: true });
  assert.equal(readFileSync(join(third, "cloud.txt"), "utf8"), "two\n");

  await saveCheckpoint({ cwd: third, dir: saved });
  assert.equal(readdirSync(saved).length, 2);
});
