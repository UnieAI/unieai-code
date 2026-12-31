// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/index.mjs — every browser tool, in the order tools/list shows them.
 * A tool is `{ name, description, inputSchema, annotations, handler(args, ctx) }`
 * with `ctx = { bridge, cwd, home }`; a group's file exports an array of them.
 */
import act from "./act.mjs";
import devtools from "./devtools.mjs";
import read from "./read.mjs";
import tabs from "./tabs.mjs";
import user from "./user.mjs";

export const TOOLS = Object.freeze([...tabs, ...read, ...act, ...devtools, ...user]);

export default TOOLS;
