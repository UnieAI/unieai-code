// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * unieai-cloud-package.mjs — the package that moves a conversation and its
 * project to the cloud: a manifest naming every file with its hash, the
 * project and the conversation (docs/unieai/move-to-cloud-design.md).
 */
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { packConversation, restoreConversation } from "./unieai-cloud-conversation.mjs";
import { MANIFEST_FILE, MANIFEST_VERSION, inspectProject, packProject, readManifest, restoreProject } from "./unieai-cloud-project.mjs";

/** Pack into `outDir`, which must not exist; it is complete once it does. */
export async function packForCloud({ cwd, uacDir, threadId, outDir, maxBytes, now = Date.now }) {
  const partial = `${outDir}.partial`;
  await rm(partial, { recursive: true, force: true });
  await mkdir(partial, { recursive: true, mode: 0o700 });
  await chmod(partial, 0o700);
  try {
    // The conversation first: it is the one that can be busy.
    const conversation = await packConversation({ uacDir, threadId, outDir: partial });
    const inspected = await inspectProject({ cwd, maxBytes });
    const project = await packProject({ cwd, outDir: partial, maxBytes, inspected });
    const manifest = { version: MANIFEST_VERSION, createdAt: new Date(now()).toISOString(), project, conversation };
    await writeFile(join(partial, MANIFEST_FILE), JSON.stringify(manifest, null, 2), { mode: 0o600 });
    await rename(partial, outDir);
    return { manifest, leaving: { changed: inspected.changed, untracked: inspected.untracked, committedSecrets: inspected.committedSecrets }, staying: inspected.excluded };
  } catch (error) {
    await rm(partial, { recursive: true, force: true });
    throw error;
  }
}

/** Restore a package: the project into `dest`, the conversation under `uacDir`. All of it or none. */
export async function restoreFromPackage({ packDir, dest, uacDir }) {
  const manifest = await readManifest(packDir);
  await restoreProject({ packDir, project: manifest.project, dest });
  try {
    const { threadId } = await restoreConversation({ packDir, conversation: manifest.conversation, uacDir, cwd: dest });
    return { manifest, threadId };
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    throw error;
  }
}
