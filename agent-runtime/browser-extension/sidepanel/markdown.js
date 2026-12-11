// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * markdown.js — the part of Markdown the side panel draws in the agent's
 * messages: paragraphs, headings (as bold lines), bold, inline code, fenced
 * code blocks, bulleted and numbered lists (one level of nesting), and links.
 *
 * `parseMarkdown` is pure: text in, a small tree out. `renderMarkdown` builds
 * DOM nodes from that tree with createElement and textContent only, so the
 * model's text can never become markup. A link keeps its href only when it
 * is http, https or mailto, and opens in a new tab without an opener.
 *
 * The text may be half streamed: an unclosed fence is a code block up to the
 * end, and an unclosed `**` or backtick is plain text.
 */

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/;
const BULLET = /^( *)([-*+])\s+(.*)$/;
const ORDERED = /^( *)(\d{1,9})[.)]\s+(.*)$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

/** Blocks: `{ type: "p" | "heading", inline }`, `{ type: "code", lang, text, open }`, `{ type: "list", ordered, start, items: [{ inline, children? }] }`. */
export function parseMarkdown(source) {
  const lines = String(source ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let paragraph = [];
  let list = null;

  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ type: "p", inline: parseInline(paragraph.join("\n")) });
    paragraph = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const fence = FENCE.exec(line);
    if (fence) {
      flushParagraph();
      flushList();
      const marker = fence[1];
      const body = [];
      let open = true;
      for (index++; index < lines.length; index++) {
        const closing = lines[index].trim();
        if (closing.startsWith(marker[0].repeat(marker.length)) && /^(`{3,}|~{3,})$/.test(closing)) {
          open = false;
          break;
        }
        body.push(lines[index]);
      }
      blocks.push({ type: "code", lang: fence[2] || "", text: body.join("\n"), open });
      continue;
    }
    if (!line.trim()) {
      flushParagraph();
      // A blank line inside a list does not end it when the list goes on.
      const next = lines.slice(index + 1).find((candidate) => candidate.trim());
      if (list && next && (BULLET.test(next) || ORDERED.test(next))) continue;
      flushList();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading && !list) {
      flushParagraph();
      blocks.push({ type: "heading", level: heading[1].length, inline: parseInline(heading[2]) });
      continue;
    }
    if (RULE.test(line) && !paragraph.length) {
      flushList();
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet ? null : ORDERED.exec(line);
    const item = bullet ?? ordered;
    if (item) {
      flushParagraph();
      const indent = item[1].length;
      const isOrdered = Boolean(ordered);
      if (list && indent >= 2 && list.items.length) {
        const parent = list.items[list.items.length - 1];
        parent.children ??= { type: "list", ordered: isOrdered, start: isOrdered ? Number(item[2]) : 1, items: [] };
        parent.children.items.push({ inline: parseInline(item[3]) });
        continue;
      }
      if (list && list.ordered !== isOrdered) flushList();
      list ??= { type: "list", ordered: isOrdered, start: isOrdered ? Number(item[2]) : 1, items: [] };
      list.items.push({ inline: parseInline(item[3]) });
      continue;
    }
    if (list) {
      // A continuation line of the last item.
      if (/^\s+\S/.test(line) && list.items.length) {
        const last = list.items[list.items.length - 1];
        const target = last.children?.items.at(-1) ?? last;
        target.inline = [...target.inline, { type: "text", text: " " }, ...parseInline(line.trim())];
        continue;
      }
      flushList();
    }
    paragraph.push(line);
  }
  flushParagraph();
  flushList();
  return blocks;
}

const SAFE_SCHEMES = new Set(["http:", "https:", "mailto:"]);

/** The href to use for `url`, or null when it is not one the panel opens. */
export function safeHref(url) {
  try {
    const parsed = new URL(String(url).trim());
    return SAFE_SCHEMES.has(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}

/** Inline nodes: `{ type: "text", text }`, `{ type: "code", text }`, `{ type: "strong", children }`, `{ type: "link", href, children }`. */
export function parseInline(text) {
  const out = [];
  let plain = "";
  const pushText = () => {
    if (plain) out.push({ type: "text", text: plain });
    plain = "";
  };
  const source = String(text ?? "");
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\" && index + 1 < source.length && /[\\`*_[\]()#+\-.!>]/.test(source[index + 1])) {
      plain += source[index + 1];
      index += 2;
      continue;
    }
    if (char === "`") {
      const run = /^`+/.exec(source.slice(index))[0];
      const end = source.indexOf(run, index + run.length);
      if (end > index) {
        pushText();
        let code = source.slice(index + run.length, end);
        if (/^ .* $/.test(code) && code.trim()) code = code.slice(1, -1);
        out.push({ type: "code", text: code });
        index = end + run.length;
        continue;
      }
      plain += run;
      index += run.length;
      continue;
    }
    if ((char === "*" || char === "_") && source[index + 1] === char) {
      const marker = char + char;
      const end = source.indexOf(marker, index + 2);
      if (end > index + 2 && source[index + 2] !== " ") {
        pushText();
        out.push({ type: "strong", children: parseInline(source.slice(index + 2, end)) });
        index = end + 2;
        continue;
      }
    }
    if (char === "[") {
      const close = findClosing(source, index);
      if (close > 0 && source[close + 1] === "(") {
        const paren = findClosing(source, close + 1, "(", ")");
        if (paren > 0) {
          const label = source.slice(index + 1, close);
          const href = safeHref(source.slice(close + 2, paren).split(/\s+/)[0]);
          pushText();
          if (href) out.push({ type: "link", href, children: parseInline(label) });
          else out.push(...parseInline(label));
          index = paren + 1;
          continue;
        }
      }
    }
    if ((char === "h" && /^https?:\/\//.test(source.slice(index, index + 8))) && (index === 0 || /[\s(（「]/.test(source[index - 1]))) {
      const match = /^https?:\/\/[^\s<>()（）「」，。]+/.exec(source.slice(index));
      const url = match[0].replace(/[.,;:!?]+$/, "");
      const href = safeHref(url);
      if (href) {
        pushText();
        out.push({ type: "link", href, children: [{ type: "text", text: url }] });
        index += url.length;
        continue;
      }
    }
    plain += char;
    index++;
  }
  pushText();
  return out;
}

/** Index of the bracket that closes the one at `open` (nested pairs counted), or -1. */
function findClosing(source, open, opening = "[", closing = "]") {
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === "\\") {
      index++;
      continue;
    }
    if (source[index] === opening) depth++;
    else if (source[index] === closing && --depth === 0) return index;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// DOM

function renderInline(nodes, doc) {
  const fragment = doc.createDocumentFragment();
  for (const node of nodes) {
    if (node.type === "text") fragment.append(doc.createTextNode(node.text));
    else if (node.type === "code") {
      const code = doc.createElement("code");
      code.textContent = node.text;
      fragment.append(code);
    } else if (node.type === "strong") {
      const strong = doc.createElement("strong");
      strong.append(renderInline(node.children, doc));
      fragment.append(strong);
    } else if (node.type === "link") {
      const link = doc.createElement("a");
      link.setAttribute("href", node.href);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener noreferrer");
      link.title = node.href;
      link.append(renderInline(node.children, doc));
      fragment.append(link);
    }
  }
  return fragment;
}

function renderList(block, doc) {
  const list = doc.createElement(block.ordered ? "ol" : "ul");
  if (block.ordered && block.start !== 1) list.setAttribute("start", String(block.start));
  for (const item of block.items) {
    const li = doc.createElement("li");
    li.append(renderInline(item.inline, doc));
    if (item.children) li.append(renderList(item.children, doc));
    list.append(li);
  }
  return list;
}

/** The blocks of `parseMarkdown` as DOM nodes, in a fragment. */
export function renderMarkdown(blocks, doc = globalThis.document) {
  const fragment = doc.createDocumentFragment();
  for (const block of blocks) {
    if (block.type === "p" || block.type === "heading") {
      const p = doc.createElement("p");
      if (block.type === "heading") p.className = "md-heading";
      p.append(renderInline(block.inline, doc));
      fragment.append(p);
    } else if (block.type === "code") {
      const pre = doc.createElement("pre");
      pre.className = "md-code";
      pre.tabIndex = 0;
      const code = doc.createElement("code");
      code.textContent = block.text;
      if (block.lang) pre.dataset.lang = block.lang;
      pre.append(code);
      fragment.append(pre);
    } else if (block.type === "list") {
      fragment.append(renderList(block, doc));
    }
  }
  return fragment;
}
