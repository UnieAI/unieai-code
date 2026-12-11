// Copyright (c) 2026 UnieAI. All rights reserved.
// The side panel's Markdown subset (browser-extension/sidepanel/markdown.js): what it parses, and that model text never becomes markup.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInline, parseMarkdown, renderMarkdown, safeHref } from "../../browser-extension/sidepanel/markdown.js";

test("paragraphs, bold, inline code and links", () => {
  const blocks = parseMarkdown("Login API returns **500**: `session.ts` reads it.\n\nSee [the docs](https://example.com/a?b=1).");
  assert.equal(blocks.length, 2);
  assert.deepEqual(blocks[0].inline, [
    { type: "text", text: "Login API returns " },
    { type: "strong", children: [{ type: "text", text: "500" }] },
    { type: "text", text: ": " },
    { type: "code", text: "session.ts" },
    { type: "text", text: " reads it." },
  ]);
  assert.deepEqual(blocks[1].inline[1], { type: "link", href: "https://example.com/a?b=1", children: [{ type: "text", text: "the docs" }] });
});

test("fenced code keeps its text exactly, and an unclosed fence (still streaming) runs to the end", () => {
  const [code] = parseMarkdown("```ts\nconst a = `x` **not bold**;\n  indented\n```");
  assert.deepEqual(code, { type: "code", lang: "ts", text: "const a = `x` **not bold**;\n  indented", open: false });
  const streaming = parseMarkdown("Here:\n```\nline 1\nline 2");
  assert.equal(streaming[1].type, "code");
  assert.equal(streaming[1].open, true);
  assert.equal(streaming[1].text, "line 1\nline 2");
});

test("lists: bullets, numbers with their start, one level of nesting, a blank line inside", () => {
  const blocks = parseMarkdown("- one\n- two\n  - two a\n\n- three\n\n3. c\n4. d");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].ordered, false);
  assert.equal(blocks[0].items.length, 3);
  assert.equal(blocks[0].items[1].children.items[0].inline[0].text, "two a");
  assert.equal(blocks[1].ordered, true);
  assert.equal(blocks[1].start, 3);
});

test("headings become bold lines; half-typed markers stay text", () => {
  assert.equal(parseMarkdown("## Result")[0].type, "heading");
  assert.deepEqual(parseInline("a **b"), [{ type: "text", text: "a **b" }]);
  assert.deepEqual(parseInline("run `npm"), [{ type: "text", text: "run `npm" }]);
});

test("only http, https and mailto links keep an address", () => {
  assert.equal(safeHref("javascript:alert(1)"), null);
  assert.equal(safeHref("data:text/html,<b>x</b>"), null);
  assert.equal(safeHref("chrome://settings"), null);
  assert.equal(safeHref("https://ok.example/"), "https://ok.example/");
  assert.deepEqual(parseInline("[click](javascript:alert(1))"), [{ type: "text", text: "click" }]);
  assert.deepEqual(parseInline("open https://example.com/x."), [
    { type: "text", text: "open " },
    { type: "link", href: "https://example.com/x", children: [{ type: "text", text: "https://example.com/x" }] },
    { type: "text", text: "." },
  ]);
});

// A document with just what renderMarkdown uses, to see the nodes it builds.
function fakeDocument() {
  class Node {
    constructor(name) {
      this.nodeName = name;
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this._text = "";
    }
    append(...nodes) {
      for (const node of nodes) {
        if (node.nodeName === "#fragment") this.children.push(...node.children);
        else this.children.push(node);
      }
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }
    set textContent(value) {
      this._text = String(value);
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map((child) => child.textContent).join("");
    }
  }
  return {
    createElement: (name) => new Node(name.toUpperCase()),
    createTextNode: (text) => Object.assign(new Node("#text"), { _text: String(text) }),
    createDocumentFragment: () => new Node("#fragment"),
  };
}

test("rendering builds elements and text nodes only: markup in the text stays text", () => {
  const doc = fakeDocument();
  const fragment = renderMarkdown(parseMarkdown('<img src=x onerror=alert(1)> **<b>bold</b>** [x](https://e.example/)\n\n```\n<script>alert(1)</script>\n```'), doc);
  const [p, pre] = fragment.children;
  assert.equal(p.nodeName, "P");
  assert.equal(p.children[0].nodeName, "#text");
  assert.equal(p.children[0].textContent, "<img src=x onerror=alert(1)> ");
  assert.equal(p.children[1].nodeName, "STRONG");
  assert.equal(p.children[1].textContent, "<b>bold</b>");
  const link = p.children[3];
  assert.equal(link.nodeName, "A");
  assert.deepEqual(link.attributes, { href: "https://e.example/", target: "_blank", rel: "noopener noreferrer" });
  assert.equal(pre.nodeName, "PRE");
  assert.equal(pre.children[0].textContent, "<script>alert(1)</script>");
  const walk = (node) => [node.nodeName, ...node.children.flatMap(walk)];
  assert.deepEqual([...new Set(fragment.children.flatMap(walk))].sort(), ["#text", "A", "CODE", "P", "PRE", "STRONG"]);
});
