// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * tools/read.mjs — snapshot, get_text and screenshot. Browser side:
 * the extension's engine/src/handlers/read.js.
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { BridgeError } from "../bridge-client.mjs";
import { READ_ONLY, clampInt, imageResult, objectSchema, pageHeader, param, textResult } from "../tool-format.mjs";

const tabId = param.integer();

const snapshot = {
  name: "snapshot",
  description:
    'Page outline: one line per element with role, name, state and a ref (e12) for click and fill. mode "full" adds text; query filters by words; ref shows one part.',
  inputSchema: objectSchema({
    query: param.string("Words to match."),
    ref: param.string("Show only this part."),
    mode: param.enum(["interactive", "full"]),
    max_chars: param.integer(),
    tab_id: tabId,
  }),
  annotations: { title: "Page outline", ...READ_ONLY },
  async handler(args, { bridge }) {
    const result = await bridge.request("page.snapshot", {
      ref: args.ref,
      query: args.query,
      mode: args.mode,
      maxChars: clampInt(args.max_chars, { min: 500, max: 200_000, fallback: undefined }),
      tabId: args.tab_id,
    });
    return textResult(`${pageHeader(result)}\n${result.text}`);
  },
};

const getText = {
  name: "get_text",
  description: "The page's readable text as Markdown. Long pages come in parts: call again with the offset it gives.",
  inputSchema: objectSchema({
    ref: param.string("Only this element."),
    offset: param.integer(),
    max_chars: param.integer(),
    tab_id: tabId,
  }),
  annotations: { title: "Page text", ...READ_ONLY },
  async handler(args, { bridge }) {
    const result = await bridge.request("page.text", {
      ref: args.ref,
      offset: args.offset,
      maxChars: clampInt(args.max_chars, { min: 500, max: 200_000, fallback: undefined }),
      tabId: args.tab_id,
    });
    const lines = [pageHeader(result), result.text || "(no readable text)"];
    lines.push("--- end of page content ---");
    if (result.truncated) lines.push(`Characters ${result.offset}–${result.nextOffset} of ${result.totalChars}. For more, call get_text with offset ${result.nextOffset}.`);
    else if (result.offset > 0) lines.push(`Characters ${result.offset}–${result.totalChars} of ${result.totalChars} (the end).`);
    return textResult(lines.join("\n"));
  },
};

const screenshot = {
  name: "screenshot",
  description: "Image of the visible page (full_page: all of it; ref: one element). Image points are the x, y click takes. path also saves it.",
  inputSchema: objectSchema({
    ref: param.string("Only this element."),
    full_page: param.boolean(),
    format: param.enum(["png", "jpeg"]),
    path: param.string("Relative to the working directory."),
    tab_id: tabId,
  }),
  annotations: { title: "Screenshot", ...READ_ONLY },
  async handler(args, { bridge, cwd }) {
    const wantsJpeg = args.format === "jpeg" || (!args.format && typeof args.path === "string" && /\.jpe?g$/i.test(args.path));
    const result = await bridge.request("page.screenshot", { ref: args.ref, fullPage: args.full_page, format: wantsJpeg ? "jpeg" : "png", tabId: args.tab_id }, { timeoutMs: 45_000 });
    let line = `Screenshot ${result.width}×${result.height} (CSS pixels)${result.target ? ` of ${result.target}` : ""}.`;
    if (result.cut) line += ` The page is ${result.fullHeight}px tall; only the top ${result.height}px are in it.`;
    if (args.path) {
      const file = path.resolve(cwd ?? process.cwd(), args.path);
      try {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, Buffer.from(result.data, "base64"));
      } catch (error) {
        throw new BridgeError("internal", `Took the screenshot but could not save it to ${file}: ${error.message}`);
      }
      line += ` Saved to ${file}.`;
    }
    return imageResult({ data: result.data, mimeType: result.mimeType }, line);
  },
};

export default [snapshot, getText, screenshot];
