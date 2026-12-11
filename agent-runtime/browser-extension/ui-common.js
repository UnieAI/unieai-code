// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * ui-common.js — helpers shared by the side panel, the permit window and the
 * options page: messages, element building, and how a site is named.
 */
export const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;
export const $ = (selector) => document.querySelector(selector);

/** Fill every `[data-i18n]` node and set the document language. */
export function applyI18n() {
  document.documentElement.lang = chrome.i18n.getUILanguage();
  for (const node of document.querySelectorAll("[data-i18n]")) node.textContent = t(node.dataset.i18n);
}

/** A message from the service worker: `{ ok, value }` or `{ ok: false, message }`. */
export async function send(type, extra = {}) {
  const response = await chrome.runtime.sendMessage({ type, ...extra });
  if (!response?.ok) throw new Error(response?.message ?? "no answer");
  return response.value;
}

export function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "text") node.textContent = value;
    else if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children) if (child) node.append(child);
  return node;
}

/** Text with `code` spans for the parts between backticks. */
export function formatCode(text) {
  return String(text ?? "")
    .split("`")
    .map((part, index) => (index % 2 ? el("code", { text: part }) : document.createTextNode(part)));
}

/**
 * What an origin or URL adds beyond its host name: the scheme when it is
 * not https, the port when it is not the scheme's default. `insecure` is
 * true for plain http, which is shown in the warning colour.
 */
export function siteExtras(address) {
  let url;
  try {
    url = new URL(address);
  } catch {
    return { text: "", insecure: false };
  }
  const parts = [];
  const scheme = url.protocol.replace(/:$/, "");
  if (scheme !== "https") parts.push(scheme);
  if (url.port) parts.push(t("sitePort", url.port));
  return { text: parts.join(" · "), insecure: scheme === "http" };
}

/** The host name of an origin or URL, or the text itself when it is neither. */
export function hostOf(address) {
  try {
    return new URL(address).hostname || address;
  } catch {
    return address ?? "";
  }
}
