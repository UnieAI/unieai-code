// Copyright (c) 2026 UnieAI. All rights reserved.
// `/cloud` against a stand-in for Rabi: what is asked first, what is sent, what comes back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { projectKey } from "./unieai-cloud-conversation.mjs";
import { createCloudClient } from "./unieai-cloud-client.mjs";
import { packResult, restoreProject } from "./unieai-cloud-project.mjs";

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
const ROUTE = "/api/agent-next/cloud-move";

function setup(t, { bigFile = 0 } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cloud-client-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "app"), uacDir = join(dir, "uac");
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "a.txt"), "one\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "first");
  writeFileSync(join(root, "a.txt"), "two\n");
  writeFileSync(join(root, ".env"), "TOKEN=private\n");
  if (bigFile) writeFileSync(join(root, "big.bin"), randomBytes(bigFile));
  const at = join(uacDir, "rabi-home/sessions", projectKey(root), "sess-1");
  mkdirSync(at, { recursive: true });
  writeFileSync(join(at, "session.v4.jsonl.zstd"), Buffer.concat([{ type: "session", version: 4, id: "sess-1", cwd: root }, { type: "turn/start" }, { type: "user/message", text: "hi" }, { type: "turn/end" }].map((line) => zstdCompressSync(`${JSON.stringify(line)}\n`))));
  writeFileSync(join(uacDir, "threads.json"), JSON.stringify({ version: 1, threads: { t1: { id: "t1", cwd: root, name: "hi", engineState: { sessionId: "sess-1" } } } }));
  return { dir, root, uacDir };
}

/** Rabi, as far as this client can see it. */
function rabi(dir, { on = true, scope = true, work = true, fail = null } = {}) {
  const site = { calls: [], parts: new Map(), move: null, flaky: 0, tamper: false };
  const say = (status, body) => new Response(JSON.stringify(body), { status });
  site.fetch = async (url, init) => {
    const u = new URL(url), path = u.pathname.slice(ROUTE.length), q = u.searchParams;
    site.calls.push(`${init.method} ${path}`);
    assert.equal(init.headers.authorization, "Bearer key"); assert.equal(init.redirect, "error");
    if (!scope) return say(403, { error: "insufficient_scope" });
    if (!on) return say(404, { ok: false, error: "feature_disabled" });
    if (path === "/parts") {
      if (site.flaky-- > 0) throw new TypeError("fetch failed");
      assert.ok(init.body.length <= 1024 * 1024);
      const group = site.parts.get(q.get("id")) ?? []; group[Number(q.get("index"))] = Buffer.from(init.body); site.parts.set(q.get("id"), group);
      return say(200, { ok: true });
    }
    if (path === "" && init.method === "POST") {
      site.move = JSON.parse(init.body);
      const pack = join(dir, "site"); mkdirSync(pack, { recursive: true });
      const { bundle, conversation, manifest } = site.move;
      const joined = ({ id, count }) => { assert.equal(site.parts.get(id).length, count); return Buffer.concat(site.parts.get(id)); };
      assert.equal(createHash("sha256").update(joined(conversation)).digest("hex"), manifest.conversation.sha256);
      writeFileSync(join(pack, manifest.project.bundle.file), joined(bundle));
      if (!fail) await restoreProject({ packDir: pack, project: manifest.project, dest: join(dir, "cloud") });
      if (site.lost) throw new TypeError("fetch failed");
      return say(202, { ok: true, state: "receiving" });
    }
    if (q.get("moveId") !== site.move?.moveId) return say(404, { ok: false, error: "not_found" });
    if (path === "") return fail ? say(200, { ok: true, state: "failed", reason: fail }) : say(200, { ok: true, state: "ready", sessionId: "ses_1", folder: "app-1", work: site.move.prompt ? { started: work } : null });
    if (init.method === "POST") {
      const out = join(dir, "result"); rmSync(out, { recursive: true, force: true });
      site.result = await packResult({ cwd: join(dir, "cloud"), packDir: join(dir, "site"), project: site.move.manifest.project, outDir: out });
      return say(200, site.result.changed ? { ok: true, changed: true, tip: site.result.tip, bytes: site.result.bundle.bytes, sha256: site.result.bundle.sha256, leftOut: 1 } : { ok: true, changed: false });
    }
    const bytes = readFileSync(join(dir, "result", site.result.bundle.file));
    if (site.tamper) bytes[bytes.length - 1] ^= 1;
    return new Response(bytes);
  };
  return site;
}
const client = (s, site, extra = {}) => createCloudClient({ uacDir: s.uacDir, threadCwd: (id) => (id === "t1" ? s.root : null), account: () => ({ baseUrl: "https://rabi.test", apiKey: "key", account: "me" }), fetchImpl: site.fetch, sleep: async () => {}, ...extra });
const text = async (promise) => (await promise).lines.join("\n");

test("closed or not permitted: said before anything is packed or sent", async (t) => {
  const s = setup(t);
  for (const [options, expected] of [[{ on: false }, /has not opened moving to the cloud yet/], [{ scope: false }, /unieai login --rabi/]]) {
    const site = rabi(s.dir, options);
    for (const words of ["", "send", "send go on"]) await assert.rejects(client(s, site).run({ text: words, threadId: "t1" }), expected);
    assert.deepEqual(new Set(site.calls), new Set(["GET "]));
  }
  assert.equal(existsSync(join(s.uacDir, "cloud-moves")), false);
});

test("the preview names what leaves and what stays, and sends nothing", async (t) => {
  const s = setup(t), site = rabi(s.dir);
  const said = await text(client(s, site).run({ threadId: "t1" }));
  assert.match(said, /1 uncommitted change: a\.txt/); assert.match(said, /Stays on this computer: \.env/); assert.match(said, /Nothing has been sent/);
  assert.deepEqual(site.calls, ["GET "]);
});

test("send, continue, and pull the work back twice as new branches", async (t) => {
  const s = setup(t, { bigFile: 2_500_000 }), site = rabi(s.dir);
  site.flaky = 2;
  const cloud = client(s, site);
  const said = await text(cloud.run({ text: "send  finish the tests\nthen stop ", threadId: "t1" }));
  assert.match(said, /https:\/\/rabi\.test\/c\/ses_1/); assert.match(said, /continuing the work/);
  assert.equal(site.move.prompt, "finish the tests\nthen stop");
  assert.ok(site.parts.get(site.move.bundle.id).length > 1, "sent in parts");
  assert.equal(existsSync(join(s.dir, "cloud/.env")), false);
  assert.deepEqual(readdirSync(join(s.uacDir, "cloud-moves")), [`${site.move.moveId}.json`], "the package is gone");
  assert.equal(readFileSync(join(s.uacDir, "cloud-moves", `${site.move.moveId}.json`), "utf8").includes('"key"'), false);
  assert.match(await text(cloud.run({ text: "status", cwd: s.root })), /ses_1/);
  assert.match(await text(cloud.run({ text: "pull", cwd: s.root })), /Nothing has changed/);

  writeFileSync(join(s.dir, "cloud/a.txt"), "from the cloud\n");
  const before = [git(s.root, "status", "--porcelain"), git(s.root, "rev-parse", "HEAD")];
  const first = /new branch (\S+)\./.exec(await text(cloud.run({ text: "pull", cwd: s.root })))[1];
  assert.equal(git(s.root, "show", `${first}:a.txt`), "from the cloud");
  assert.deepEqual([git(s.root, "status", "--porcelain"), git(s.root, "rev-parse", "HEAD")], before);
  assert.equal(/new branch (\S+)\./.exec(await text(cloud.run({ text: `pull ${site.move.moveId}`, cwd: s.root })))[1], `${first}-2`);

  site.tamper = true;
  await assert.rejects(cloud.run({ text: "pull", cwd: s.root }), /damaged/);
  assert.deepEqual(readdirSync(join(s.uacDir, "cloud-moves")), [`${site.move.moveId}.json`]);
  await assert.rejects(client(s, site, { account: () => ({ baseUrl: "https://rabi.test", apiKey: "key", account: "someone else" }) }).run({ text: "pull", cwd: s.root }), /another Rabi sign-in/);
});

test("a move that fails says why; work that does not start is not called started", async (t) => {
  const s = setup(t);
  await assert.rejects(client(s, rabi(s.dir, { fail: "damaged" })).run({ text: "send", threadId: "t1" }), /arrived damaged.*unchanged/);
  await assert.rejects(client(s, rabi(s.dir)).run({ text: "pull", cwd: s.root }), /has not been moved/);
  const s2 = setup(t);
  assert.match(await text(client(s2, rabi(s2.dir, { work: false })).run({ text: "send go", threadId: "t1" })), /did not start/);
});

test("a lost answer is not a lost move; a move that never arrived is said to be lost", async (t) => {
  const s = setup(t), site = rabi(s.dir);
  site.lost = true;
  assert.match(await text(client(s, site).run({ text: "send", threadId: "t1" })), /ses_1/);
  assert.equal(site.calls.filter((call) => call === "POST ").length, 1, "not sent twice");
  const s2 = setup(t), never = rabi(s2.dir);
  let clock = 0;
  const fetchImpl = async (url, init) => (init.method === "POST" && !url.includes("/parts") ? new Response("", { status: 502 }) : never.fetch(url, init));
  await assert.rejects(client(s2, never, { fetchImpl, now: () => (clock += 10_000) }).run({ text: "send", threadId: "t1" }), /did not receive the move/);
});

test("from a phone: what would go as data, a move that goes on by itself, and how it went", async (t) => {
  const s = setup(t), site = rabi(s.dir), { remote } = client(s, site);
  const seen = await remote.preview({ threadId: "t1" });
  assert.deepEqual(seen, { ok: true, name: "app", branch: "main", changed: { count: 1, names: ["a.txt"] }, untracked: { count: 0, names: [] }, committedSecrets: { count: 0, names: [] }, staying: { count: 1, names: [".env"] } });
  assert.deepEqual(await remote.status({ threadId: "t1" }), { state: "none" });
  assert.deepEqual([remote.send({ threadId: "t1", prompt: " go on " }), remote.send({ threadId: "t1" })], [{ state: "sending" }, { state: "sending" }]);
  const settled = async (api) => { for (;;) { const now = await api.status({ threadId: "t1" }); if (!["sending", "receiving"].includes(now.state)) return now; await new Promise((done) => setTimeout(done, 20)); } };
  assert.deepEqual(await settled(remote), { state: "ready", sessionId: "ses_1", url: "https://rabi.test/c/ses_1", work: { started: true } });
  assert.equal(site.move.prompt, "go on"); assert.equal(site.calls.filter((call) => call === "POST ").length, 1, "pressed twice, moved once");
  assert.equal((await client(s, site).remote.status({ threadId: "t1" })).state, "ready", "known after a restart");

  const s2 = setup(t), closed = client(s2, rabi(s2.dir, { on: false })).remote;
  assert.equal((await closed.preview({ threadId: "t1" })).error.code, "not_open");
  closed.send({ threadId: "t1" });
  assert.equal((await settled(closed)).error.code, "not_open");
  assert.equal((await remote.preview({ threadId: "unknown" })).error.code, "no_conversation");
});

test("what it does not know, it refuses", async (t) => {
  const s = setup(t), cloud = client(s, rabi(s.dir));
  await assert.rejects(cloud.run({ text: "sned", threadId: "t1" }), /\/cloud send/);
  await assert.rejects(cloud.run({ text: "send" }), /Open the conversation/);
  await assert.rejects(cloud.run({ text: "send", threadId: "new" }), /Send a message first/);
  await assert.rejects(cloud.run({ text: "pull ../../x", cwd: s.root }), /not the id/);
  assert.match(await text(cloud.run({ text: "status", cwd: s.root })), /Nothing has been moved/);
});
