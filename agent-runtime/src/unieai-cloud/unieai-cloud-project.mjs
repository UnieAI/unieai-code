// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-cloud-project.mjs — a git project as files that can leave this
 * computer, be restored elsewhere with its uncommitted work, and come back as
 * a branch (docs/unieai/move-to-cloud-design.md).
 *
 * The user's repository is only read while packing: new objects, the scratch
 * indexes and the refs the bundle names all live in a temporary repository
 * that borrows the real one's objects. Coming back adds one new branch and
 * never touches the working tree.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";

export const MANIFEST_VERSION = 1;
export const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
export const PROJECT_FILE = "project.bundle";
export const RESULT_FILE = "result.bundle";
export const MANIFEST_FILE = "manifest.json";

const REF = { head: "refs/unieai-cloud/head", index: "refs/unieai-cloud/index", worktree: "refs/unieai-cloud/worktree", result: "refs/unieai-cloud/result" };
const IDENTITY = {
  GIT_AUTHOR_NAME: "UnieAI Code",
  GIT_AUTHOR_EMAIL: "noreply@unieai.com",
  GIT_COMMITTER_NAME: "UnieAI Code",
  GIT_COMMITTER_EMAIL: "noreply@unieai.com",
};

/** A reason the user can act on; `code` is for callers. */
export class CloudMoveError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CloudMoveError";
    this.code = code;
  }
}

// Files that usually hold credentials, by name. Examples and templates of
// them do not, and are part of a project.
const SECRET_NAME = /^(?:\.env(?:\..+)?|.+\.env|\.envrc|\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.credentials(?:\..+)?|credentials(?:\.(?:json|ya?ml|toml|ini))?|secrets?\.(?:json|ya?ml|toml|ini|env)|service[-_]?account.*\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:_.+)?|.+\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk)|kubeconfig|\.htpasswd)$/i;
const SECRET_DIR = /^(?:\.ssh|\.aws|\.gnupg|\.kube|\.docker|\.azure|\.unieai)$/i;
const SAMPLE_NAME = /\.(?:example|sample|template|dist|pub)$/i;

export function looksSecret(path) {
  const parts = path.split("/");
  const name = parts.pop();
  if (parts.some((part) => SECRET_DIR.test(part))) return true;
  return SECRET_NAME.test(name) && !SAMPLE_NAME.test(name);
}

function git(cwd, args, { env = {}, input = null, raw = false } = {}) {
  // A hook's or a caller's GIT_* must not redirect these to another repository.
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  return new Promise((done, fail) => {
    const child = execFile(
      "git",
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.quotePath=false", ...args],
      { cwd, env: { ...clean, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...env }, maxBuffer: 256 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          fail(Object.assign(new Error(`git ${args[0]} failed: ${(stderr || error.message).trim()}`), { exitCode: error.code }));
        } else done(raw ? stdout : stdout.trim());
      },
    );
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

const quiet = (promise, fallback = null) => promise.catch(() => fallback);
const nul = (text) => text.split("\0").filter(Boolean);
const exists = (path) => lstat(path).then(() => true, () => false);

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

/**
 * What would leave this computer, and what would not. Throws a
 * CloudMoveError when the project cannot be moved as it is.
 */
export async function inspectProject({ cwd, maxBytes = DEFAULT_MAX_BYTES, keepCredentials = false }) {
  const heldName = (path) => !keepCredentials && looksSecret(path);
  const top = await quiet(git(cwd, ["rev-parse", "--show-toplevel"]));
  if (!top) throw new CloudMoveError("not_git", "Only git projects can move to the cloud. Run `git init` and make a first commit, then try again.");
  const root = await realpath(top);
  const head = await quiet(git(root, ["rev-parse", "--verify", "HEAD^{commit}"]));
  if (!head) throw new CloudMoveError("no_commit", "This project has no commits yet. Make a first commit, then try again.");
  const gitPath = async (name) => resolve(root, await git(root, ["rev-parse", "--git-path", name]));
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    if (await exists(await gitPath(marker))) {
      throw new CloudMoveError("in_progress", "A merge, rebase, cherry-pick or revert is in progress. Finish or abort it, then try again.");
    }
  }
  const tracked = nul(await git(root, ["ls-files", "-z"], { raw: true }));
  const inHead = new Set(nul(await git(root, ["ls-tree", "-r", "-z", "--name-only", "HEAD"], { raw: true })));
  const found = nul(await git(root, ["ls-files", "-z", "--others", "--exclude-standard"], { raw: true }));
  const attributes = await git(root, ["check-attr", "-z", "--stdin", "filter"], { raw: true, input: tracked.join("\0") });
  if (/\0filter\0lfs(?:\0|$)/.test(attributes)) {
    throw new CloudMoveError("lfs", "This project keeps files in Git LFS, which cannot move to the cloud yet.");
  }
  const stages = nul(await git(root, ["ls-files", "-s", "-z"], { raw: true }));
  const submodules = stages.filter((line) => line.startsWith("160000 ")).map((line) => line.slice(line.indexOf("\t") + 1));
  if (submodules.length > 0) {
    const dirty = nul(await git(root, ["diff", "-z", "--name-only", "HEAD", "--", ...submodules], { raw: true }));
    if (dirty.length > 0) {
      throw new CloudMoveError("dirty_submodule", `These submodules have changes that would be left behind: ${dirty.join(", ")}. Commit and push them, then try again.`);
    }
  }

  const untracked = [];
  const excluded = [];
  let untrackedBytes = 0;
  for (const path of found) {
    // A directory entry is another repository inside this one.
    if (path.endsWith("/")) excluded.push({ path, reason: "nested_repository" });
    else if (heldName(path)) excluded.push({ path, reason: "credentials" });
    else {
      untracked.push(path);
      untrackedBytes += (await lstat(join(root, path))).size;
    }
  }
  if (untrackedBytes > maxBytes) {
    throw new CloudMoveError("too_large", `The untracked files add up to ${megabytes(untrackedBytes)} MB; the limit is ${megabytes(maxBytes)} MB. Add what is not needed to .gitignore, then try again.`);
  }
  const changed = new Set([
    ...nul(await git(root, ["diff", "-z", "--name-only", "--no-renames"], { raw: true })),
    ...nul(await git(root, ["diff", "-z", "--name-only", "--no-renames", "--cached"], { raw: true })),
  ]);
  const heldBack = [...changed].filter(heldName).sort();
  for (const path of heldBack) excluded.push({ path, reason: inHead.has(path) ? "credentials_change" : "credentials" });
  return {
    root,
    name: basename(root),
    head,
    branch: await quiet(git(root, ["symbolic-ref", "--short", "-q", "HEAD"])),
    shallow: (await git(root, ["rev-parse", "--is-shallow-repository"])) === "true",
    changed: [...changed].filter((path) => !heldName(path)).sort(),
    untracked: untracked.sort(),
    excluded,
    // Already in the commit, so the commit cannot leave without them.
    committedSecrets: [...inHead].filter(looksSecret).sort(),
    submodules,
    heldBack,
  };
}

const megabytes = (bytes) => Math.ceil(bytes / 1024 / 1024);

async function scratchRepo(root, dir) {
  await git(dir, ["init", "-q", "--bare", "repo.git"]);
  const repo = join(dir, "repo.git");
  const objects = resolve(root, await git(root, ["rev-parse", "--git-path", "objects"]));
  await mkdir(join(repo, "objects", "info"), { recursive: true });
  await writeFile(join(repo, "objects", "info", "alternates"), `${objects}\n`);
  return { repo, env: { GIT_OBJECT_DIRECTORY: join(repo, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects } };
}

/** Write the project's bundle into `outDir`; the manifest part describing it. */
export async function packProject({ cwd, outDir, maxBytes = DEFAULT_MAX_BYTES, inspected = null }) {
  const project = inspected ?? (await inspectProject({ cwd, maxBytes }));
  const { root, head } = project;
  await mkdir(outDir, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), "unieai-cloud-"));
  try {
    const { repo, env } = await scratchRepo(root, scratch);
    const index = join(scratch, "index");
    const userIndex = resolve(root, await git(root, ["rev-parse", "--git-path", "index"]));
    const withIndex = { ...env, GIT_INDEX_FILE: index };
    if (await exists(userIndex)) await copyFile(userIndex, index);
    else await git(root, ["read-tree", "--empty"], { env: withIndex });
    const literal = ["--pathspec-from-file=-", "--pathspec-file-nul"];
    const lits = (paths) => paths.map((path) => `:(top,literal)${path}`).join("\0");
    const holdBack = async () => {
      if (project.heldBack.length > 0) {
        await git(root, ["reset", "-q", ...literal, "HEAD"], { env: withIndex, input: lits(project.heldBack) });
      }
    };
    await holdBack();
    const indexTree = await git(root, ["write-tree"], { env: withIndex });
    await git(root, ["add", "-u", "--", ":/"], { env: withIndex });
    await holdBack();
    if (project.untracked.length > 0) {
      await git(root, ["add", "-f", ...literal], { env: withIndex, input: lits(project.untracked) });
    }
    const worktreeTree = await git(root, ["write-tree"], { env: withIndex });

    const commit = (tree, parent, message) =>
      git(root, ["commit-tree", tree, "-p", parent, "-m", message], { env: { ...env, ...IDENTITY } });
    const bundlePath = join(outDir, PROJECT_FILE);
    const write = async (base) => {
      const commits = {
        head: base,
        index: await commit(indexTree, base, "UnieAI Code: staged changes"),
        worktree: await commit(worktreeTree, base, "UnieAI Code: working tree"),
      };
      for (const [name, sha] of Object.entries(commits)) await git(repo, ["update-ref", REF[name], sha]);
      await git(repo, ["bundle", "create", "-q", bundlePath, REF.head, REF.index, REF.worktree]);
      return { commits, bytes: (await lstat(bundlePath)).size };
    };
    // A shallow clone's history is incomplete, and a large one may not fit:
    // the files of the current commit go alone then.
    let history = project.shallow ? "snapshot" : "full";
    let written = history === "full" ? await write(head) : null;
    if (!written || written.bytes > maxBytes) {
      history = "snapshot";
      written = await write(await snapshotCommit(root, env, head));
    }
    if (written.bytes > maxBytes) {
      await rm(bundlePath, { force: true });
      throw new CloudMoveError("too_large", `The project is ${megabytes(written.bytes)} MB without its history; the limit is ${megabytes(maxBytes)} MB.`);
    }
    return {
      name: project.name,
      branch: project.branch,
      base: head,
      history,
      commits: written.commits,
      bundle: { file: PROJECT_FILE, bytes: written.bytes, sha256: await sha256File(bundlePath) },
      submodules: project.submodules,
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function checkFile(dir, entry, expected) {
  if (entry?.file !== expected) throw new CloudMoveError("bad_manifest", "The package does not name the file it should.");
  const path = join(dir, expected);
  if (!(await exists(path)) || (await sha256File(path)) !== entry.sha256) {
    throw new CloudMoveError("hash_mismatch", `${expected} did not arrive intact. Nothing was changed; try again.`);
  }
  return path;
}

const isSha = (value) => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

/** Restore a packed project into `dest`, which must be absent or empty. */
export async function restoreProject({ packDir, project, dest }) {
  if (!isAbsolute(dest)) throw new CloudMoveError("bad_destination", "The destination must be an absolute path.");
  const commits = project?.commits ?? {};
  if (![commits.head, commits.index, commits.worktree].every(isSha)) throw new CloudMoveError("bad_manifest", "The package does not name its commits.");
  const bundle = await checkFile(packDir, project.bundle, PROJECT_FILE);
  const existed = await exists(dest);
  if (existed && (await readdir(dest)).length > 0) throw new CloudMoveError("bad_destination", `${dest} is not empty.`);
  await mkdir(dest, { recursive: true });
  try {
    await git(dest, ["init", "-q"]);
    await git(dest, ["fetch", "-q", "--no-tags", bundle, "refs/unieai-cloud/*:refs/unieai-cloud/*"]);
    for (const name of ["head", "index", "worktree"]) {
      if ((await git(dest, ["rev-parse", REF[name]])) !== commits[name]) throw new CloudMoveError("hash_mismatch", "The package's commits are not the ones it lists. Nothing was changed; try again.");
    }
    if (project.branch) {
      await git(dest, ["check-ref-format", "--branch", project.branch]);
      await git(dest, ["symbolic-ref", "HEAD", `refs/heads/${project.branch}`]);
      await git(dest, ["update-ref", `refs/heads/${project.branch}`, commits.head]);
    } else await git(dest, ["update-ref", "--no-deref", "HEAD", commits.head]);
    // Files from the working tree, then the index as it was staged: what
    // differs between the three is staged, unstaged or untracked again.
    await git(dest, ["read-tree", "-u", "--reset", commits.worktree]);
    await git(dest, ["read-tree", commits.index]);
    await quiet(git(dest, ["update-index", "-q", "--refresh"]));
  } catch (error) {
    if (existed) for (const name of await readdir(dest)) await rm(join(dest, name), { recursive: true, force: true });
    else await rm(dest, { recursive: true, force: true });
    throw error;
  }
  return { root: dest };
}

const CHECKPOINT = /^checkpoint-(\d{15})$/;

/**
 * In the cloud: save the work where it outlives the sandbox, whose own disk
 * goes with it. Credential files made there are kept: `dir` is the user's own
 * storage, not another computer. A save that is cut off leaves the last one.
 */
export async function saveCheckpoint({ cwd, dir, maxBytes = DEFAULT_MAX_BYTES, now = Date.now }) {
  await mkdir(dir, { recursive: true });
  const older = (await readdir(dir)).filter((name) => CHECKPOINT.test(name)).sort();
  const last = older.length > 0 ? Number(CHECKPOINT.exec(older.at(-1))[1]) : 0;
  const name = `checkpoint-${String(Math.max(now(), last + 1)).padStart(15, "0")}`;
  const partial = join(dir, `${name}.partial`);
  try {
    const inspected = await inspectProject({ cwd, maxBytes, keepCredentials: true });
    const project = await packProject({ cwd, outDir: partial, maxBytes, inspected });
    await writeFile(join(partial, MANIFEST_FILE), JSON.stringify({ version: MANIFEST_VERSION, project }, null, 2), { mode: 0o600 });
    await rename(partial, join(dir, name));
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
  // The one before stays too, in case this one turns out damaged.
  for (const old of older.slice(0, -1)) await rm(join(dir, old), { recursive: true, force: true });
  for (const left of await readdir(dir)) {
    if (/^checkpoint-\d{15}\.partial$/.test(left)) await rm(join(dir, left), { recursive: true, force: true });
  }
  return { name };
}

/** In a new sandbox: the newest checkpoint that is whole, or null when there is none. */
export async function restoreCheckpoint({ dir, dest }) {
  const names = ((await quiet(readdir(dir))) ?? []).filter((name) => CHECKPOINT.test(name)).sort().reverse();
  let damaged = null;
  for (const name of names) {
    const packDir = join(dir, name);
    try {
      const { project } = await readManifest(packDir);
      await restoreProject({ packDir, project, dest });
      return { name, skipped: damaged !== null };
    } catch (error) {
      if (!["hash_mismatch", "bad_manifest"].includes(error.code)) throw error;
      damaged = error;
    }
  }
  if (damaged) throw damaged;
  return null;
}

/**
 * In the cloud: what the work there came to, as a bundle holding only what the
 * computer does not have. Uncommitted changes become a last commit. `packDir`
 * is the package the work started from: after a restored checkpoint the
 * project itself no longer has that starting point.
 */
export async function packResult({ cwd, packDir, project, outDir, maxBytes = DEFAULT_MAX_BYTES }) {
  const { commits } = project;
  const start = await checkFile(packDir, project.bundle, PROJECT_FILE);
  const inspected = await inspectProject({ cwd, maxBytes });
  await mkdir(outDir, { recursive: true });
  const parts = await mkdtemp(join(tmpdir(), "unieai-cloud-"));
  try {
    const { repo, env } = await scratchRepo(inspected.root, parts);
    const packed = await packProject({ cwd, outDir: join(parts, "now"), maxBytes, inspected });
    await git(repo, ["fetch", "-q", "--no-tags", join(parts, "now", PROJECT_FILE), `${REF.worktree}:${REF.worktree}`]);
    const tree = await git(repo, ["rev-parse", `${REF.worktree}^{tree}`]);
    await git(repo, ["fetch", "-q", "--no-tags", start, `${REF.worktree}:refs/unieai-cloud/start`]);
    const moved = inspected.head !== commits.head;
    const parent = moved ? inspected.head : commits.worktree;
    const unchanged = tree === (await git(repo, ["rev-parse", `${parent}^{tree}`]));
    if (!moved && unchanged) return { changed: false };
    const tip = unchanged ? parent : await git(repo, ["commit-tree", tree, "-p", parent, "-m", "Work done in the cloud"], { env: { ...env, ...IDENTITY } });
    await git(repo, ["update-ref", REF.result, tip]);
    const path = join(outDir, RESULT_FILE);
    await git(repo, ["bundle", "create", "-q", path, REF.result, `^${commits.head}`]);
    const bytes = (await lstat(path)).size;
    if (bytes > maxBytes) {
      await rm(path, { force: true });
      throw new CloudMoveError("too_large", `The result is ${megabytes(bytes)} MB; the limit is ${megabytes(maxBytes)} MB.`);
    }
    return { changed: true, tip, bundle: { file: RESULT_FILE, bytes, sha256: await sha256File(path) } };
  } finally {
    await rm(parts, { recursive: true, force: true });
  }
}

/**
 * On the computer: add the result as a new branch. The working tree, the index
 * and every existing branch stay as they are; merging is the user's move.
 */
export async function pullResult({ cwd, packDir, project, result, branch }) {
  if (!result?.changed) return { branch: null };
  if (!isSha(result.tip)) throw new CloudMoveError("bad_manifest", "The result does not name its commit.");
  const root = await quiet(git(cwd, ["rev-parse", "--show-toplevel"]));
  if (!root) throw new CloudMoveError("not_git", "Run this inside the project that moved to the cloud.");
  if (!(await quiet(git(root, ["rev-parse", "--verify", "-q", `${project.base}^{commit}`])))) {
    throw new CloudMoveError("other_project", "This is not the project that moved to the cloud: it does not have the commit the work started from.");
  }
  await git(root, ["check-ref-format", "--branch", branch]);
  const bundle = await checkFile(packDir, result.bundle, RESULT_FILE);
  const scratch = await mkdtemp(join(tmpdir(), "unieai-cloud-"));
  try {
    const { repo, env } = await scratchRepo(root, scratch);
    if (project.history === "snapshot") {
      // The cloud started from a parentless copy of the base commit; make the
      // same commit here so that the bundle has what it builds on.
      const made = await snapshotCommit(repo, env, project.base);
      if (made !== project.commits.head) throw new CloudMoveError("other_project", "The work's starting point could not be rebuilt here.");
    }
    await git(repo, ["fetch", "-q", "--no-tags", bundle, `${REF.result}:${REF.result}`]);
    let tip = await git(repo, ["rev-parse", REF.result]);
    if (tip !== result.tip) throw new CloudMoveError("hash_mismatch", "The result's commit is not the one it lists. Nothing was changed; try again.");
    if (project.history === "snapshot") {
      tip = await git(repo, ["commit-tree", `${tip}^{tree}`, "-p", project.base, "-m", "Work done in the cloud"], { env: { ...env, ...IDENTITY } });
      await git(repo, ["update-ref", REF.result, tip]);
    }
    // No `+`: a branch that is already there is never moved.
    if (await quiet(git(root, ["rev-parse", "--verify", "-q", `refs/heads/${branch}`]))) {
      throw new CloudMoveError("branch_exists", `The branch ${branch} already exists. Rename or delete it, then try again.`);
    }
    await git(root, ["fetch", "-q", "--no-tags", "--no-write-fetch-head", repo, `${REF.result}:refs/heads/${branch}`]);
    return { branch, tip };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The base commit's files without its history. Same base, same commit: the way back rebuilds it. */
function snapshotCommit(cwd, env, base) {
  const date = "2026-01-01T00:00:00Z";
  return git(cwd, ["commit-tree", `${base}^{tree}`, "-m", `UnieAI Code: snapshot of ${base}`], {
    env: { ...env, ...IDENTITY, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

export async function readManifest(packDir) {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(packDir, MANIFEST_FILE), "utf8"));
  } catch {
    throw new CloudMoveError("bad_manifest", "The package has no readable manifest.");
  }
  if (manifest?.version !== MANIFEST_VERSION) {
    throw new CloudMoveError("bad_manifest", "The package was made by another version of UnieAI Code. Update it, then try again.");
  }
  return manifest;
}
