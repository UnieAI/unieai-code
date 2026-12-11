// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * handlers/read.js — page.snapshot, page.text and page.screenshot (MCP side:
 * src/unieai-browser/tools/read.mjs). The outline and the text are made by
 * page/runtime.js in the page's isolated world; screenshots by
 * Page.captureScreenshot, scaled to CSS pixels so a point in the image is a
 * point click takes (see captureRegion for regions larger than the viewport).
 */
import { fail, invalidParams } from "../errors.js";
import * as indicator from "../indicator.js";
import { callPage } from "../page-world.js";
import * as sessions from "../sessions.js";
import "../changes.js";

/** A full-page screenshot stops here (CSS pixels); taller pages are cut. */
const MAX_FULL_PAGE_HEIGHT = 16_384;

const clampInt = (value, min, max, fallback) => (Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback);
const optionalRef = (ref) => (typeof ref === "string" && ref.trim() ? ref.trim() : undefined);

/**
 * A hidden tab draws no frames, so there is nothing to capture. Show the tab
 * for the capture: `shown` tells that it was brought forward (its viewport is
 * still being resized then, see page/runtime.js settledLayout), and
 * `giveBack` gives the window back the tab the user had. The window itself is
 * never focused.
 */
async function showForCapture(tabId) {
  const none = { shown: false, giveBack: async () => {} };
  let info;
  try {
    info = await chrome.tabs.get(tabId);
  } catch {
    return none;
  }
  if (info.active) return none;
  const [previous] = await chrome.tabs.query({ active: true, windowId: info.windowId });
  await chrome.tabs.update(tabId, { active: true });
  return {
    shown: true,
    giveBack: async () => {
      if (previous?.id !== undefined) await chrome.tabs.update(previous.id, { active: true }).catch(() => {});
    },
  };
}

/** One Page.captureScreenshot of a clip inside the viewport (document coordinates); base64. */
async function captureClip(tab, clip, { format, quality, scale, signal }) {
  const params = { format, clip: { ...clip, scale }, captureBeyondViewport: false, fromSurface: true };
  if (quality !== undefined) params.quality = quality;
  // The model sees the page as it is: the indicator (frame, label, pointer) is hidden for the capture.
  const reveal = await indicator.conceal(tab.tabId);
  let shot;
  try {
    shot = await sessions.sendOrDialog(tab.tabId, "Page.captureScreenshot", params, { timeoutMs: 30_000, signal });
  } finally {
    reveal();
  }
  if (shot.interruptedByDialog) throw sessions.dialogOpenError(shot.interruptedByDialog);
  return shot.data;
}

const toBytes = (base64) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));

function toBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

/**
 * The image of a region of the document (CSS pixels). A region inside the
 * viewport is one capture. A larger one is captured a viewport at a time,
 * scrolling the window, and the parts are drawn onto one canvas; the scroll
 * position is restored afterwards. (Page.captureScreenshot's
 * captureBeyondViewport would do it in one call, but it can leave the page
 * laid out without its scrollbars afterwards.) Fixed elements show in every
 * part.
 */
async function captureRegion(tab, region, layout, opts) {
  const vw = layout.viewportWidth;
  const vh = layout.viewportHeight;
  const inside = (x, y) => region.x >= x && region.y >= y && region.x + region.width <= x + vw + 0.5 && region.y + region.height <= y + vh + 0.5;
  if (inside(layout.scrollX, layout.scrollY)) return captureClip(tab, region, opts);
  const scrollTo = (x, y) => callPage(tab.tabId, "scrollToPosition", { x, y });
  const original = { x: layout.scrollX, y: layout.scrollY };
  try {
    if (region.height <= vh) {
      const at = await scrollTo(Math.max(0, region.x - (vw - region.width) / 2), Math.max(0, region.y - (vh - region.height) / 2));
      if (inside(at.scrollX, at.scrollY)) return await captureClip(tab, region, opts);
    }
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(region.width)), Math.max(1, Math.round(region.height)));
    const context = canvas.getContext("2d");
    for (let top = region.y; top < region.y + region.height - 0.5; ) {
      const at = await scrollTo(region.x, top);
      const partTop = Math.max(top, at.scrollY);
      const partBottom = Math.min(region.y + region.height, at.scrollY + vh);
      if (partBottom - partTop < 0.5) break;
      const left = Math.max(region.x, at.scrollX);
      const clip = { x: left, y: partTop, width: Math.min(region.x + region.width, at.scrollX + vw) - left, height: partBottom - partTop };
      const data = await captureClip(tab, clip, { ...opts, format: "png", quality: undefined });
      const bitmap = await createImageBitmap(new Blob([toBytes(data)], { type: "image/png" }));
      context.drawImage(bitmap, Math.round(clip.x - region.x), Math.round(clip.y - region.y), Math.round(clip.width), Math.round(clip.height));
      bitmap.close();
      top = partBottom;
    }
    const blob = await canvas.convertToBlob(opts.format === "jpeg" ? { type: "image/jpeg", quality: (opts.quality ?? 80) / 100 } : { type: "image/png" });
    return toBase64(await blob.arrayBuffer());
  } finally {
    await scrollTo(original.x, original.y).catch(() => {});
  }
}

export default {
  async "page.snapshot"(session, { tabId, ref, query, mode, maxChars }, { signal }) {
    if (mode !== undefined && mode !== "interactive" && mode !== "full") throw invalidParams('mode must be "interactive" or "full".');
    const tab = await sessions.requireTab(session, tabId, { signal });
    return callPage(tab.tabId, "snapshot", { ref: optionalRef(ref), query: typeof query === "string" ? query : undefined, mode: mode ?? "interactive", maxChars: clampInt(maxChars, 500, 200_000, 12_000) }, { timeoutMs: 20_000 });
  },

  async "page.text"(session, { tabId, ref, maxChars, offset }, { signal }) {
    const tab = await sessions.requireTab(session, tabId, { signal });
    return callPage(tab.tabId, "pageText", { ref: optionalRef(ref), maxChars: clampInt(maxChars, 500, 200_000, 20_000), offset: clampInt(offset, 0, Number.MAX_SAFE_INTEGER, 0) }, { timeoutMs: 20_000 });
  },

  async "page.screenshot"(session, { tabId, ref, fullPage, format = "png", quality }, { signal }) {
    if (format !== "png" && format !== "jpeg") throw invalidParams('format must be "png" or "jpeg".');
    const tab = await sessions.requireTab(session, tabId, { signal });
    const { shown, giveBack } = await showForCapture(tab.tabId);
    try {
      return await capture(session, tab, { ref, fullPage, format, quality, shown }, signal);
    } finally {
      await giveBack();
    }
  },
};

async function capture(session, tab, { ref, fullPage, format, quality, shown }, signal) {
  {
    // Sized from a viewport that has stopped changing, or the image is cut short.
    const layout = await callPage(tab.tabId, "settledLayout", { shown });
    sessions.throwIfAborted(signal);
    const vw = layout.viewportWidth;
    const vh = layout.viewportHeight;
    let region;
    let cut = false;
    let description = null;
    if (optionalRef(ref)) {
      const rect = await callPage(tab.tabId, "rectFor", { ref: optionalRef(ref) });
      description = rect.description;
      // Document coordinates, within the page and at most the viewport's width.
      const left = Math.max(0, rect.x + layout.scrollX);
      const top = Math.max(0, rect.y + layout.scrollY);
      const right = Math.min(Math.max(layout.contentWidth, vw), rect.x + layout.scrollX + rect.width, left + vw);
      const bottom = Math.min(Math.max(layout.contentHeight, vh), rect.y + layout.scrollY + rect.height);
      if (right - left < 1 || bottom - top < 1) throw fail("not_found", `${rect.description} [ref=${optionalRef(ref)}] has no visible size, so there is nothing to capture. Take a snapshot to find what is shown.`);
      region = { x: left, y: top, width: right - left, height: Math.min(bottom - top, MAX_FULL_PAGE_HEIGHT) };
      cut = bottom - top > MAX_FULL_PAGE_HEIGHT;
    } else if (fullPage) {
      region = { x: layout.scrollX, y: 0, width: vw, height: Math.min(Math.max(layout.contentHeight, vh), MAX_FULL_PAGE_HEIGHT) };
      cut = layout.contentHeight > MAX_FULL_PAGE_HEIGHT;
    } else {
      // The layout viewport without scrollbars: what the page draws, and where click's x, y land.
      region = { x: layout.scrollX, y: layout.scrollY, width: vw, height: vh };
    }
    const opts = { format, quality: format === "jpeg" ? clampInt(quality, 1, 100, 80) : undefined, scale: 1 / (layout.dpr || 1), signal };
    const data = await captureRegion(tab, region, layout, opts);
    return {
      data,
      mimeType: format === "jpeg" ? "image/jpeg" : "image/png",
      width: Math.round(region.width),
      height: Math.round(region.height),
      ...(cut ? { cut: true, fullHeight: Math.round(layout.contentHeight) } : {}),
      ...(description ? { target: description } : {}),
    };
  }
}
