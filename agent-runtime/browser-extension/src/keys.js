// Copyright (c) 2026 UnieAI. All rights reserved.
/**
 * keys.js — key names to CDP `Input.dispatchKeyEvent` parameters (US
 * layout): `key`, `code`, `windowsVirtualKeyCode`, `text` and modifier bits,
 * for combos such as `Enter`, `Control+a`, `ControlOrMeta+k`, `Shift+Tab`.
 *
 * macOS performs editing shortcuts and caret movement for real key presses
 * through its own key bindings, which synthetic events skip; there the key
 * events carry the editing `commands` (`selectAll`, `copy`, `deleteBackward`…)
 * a real press would have run. No other module state: importable from Node.
 */

export const MODIFIER_BITS = Object.freeze({ Alt: 1, Control: 2, Meta: 4, Shift: 8 });
const MODIFIER_ORDER = ["Control", "Alt", "Meta", "Shift"];
const MODIFIER_KEYS = {
  Alt: { key: "Alt", code: "AltLeft", keyCode: 18, location: 1 },
  Control: { key: "Control", code: "ControlLeft", keyCode: 17, location: 1 },
  Meta: { key: "Meta", code: "MetaLeft", keyCode: 91, location: 1 },
  Shift: { key: "Shift", code: "ShiftLeft", keyCode: 16, location: 1 },
};

const ALIASES = {
  ctrl: "Control",
  control: "Control",
  cmd: "Meta",
  command: "Meta",
  meta: "Meta",
  super: "Meta",
  win: "Meta",
  windows: "Meta",
  option: "Alt",
  opt: "Alt",
  alt: "Alt",
  shift: "Shift",
  controlormeta: "ControlOrMeta",
  ctrlormeta: "ControlOrMeta",
  cmdorctrl: "ControlOrMeta",
  commandorcontrol: "ControlOrMeta",
  mod: "ControlOrMeta",
  esc: "Escape",
  escape: "Escape",
  return: "Enter",
  enter: "Enter",
  del: "Delete",
  delete: "Delete",
  backspace: "Backspace",
  tab: "Tab",
  space: " ",
  spacebar: " ",
  up: "ArrowUp",
  down: "ArrowDown",
  left: "ArrowLeft",
  right: "ArrowRight",
  arrowup: "ArrowUp",
  arrowdown: "ArrowDown",
  arrowleft: "ArrowLeft",
  arrowright: "ArrowRight",
  pgup: "PageUp",
  pageup: "PageUp",
  pgdn: "PageDown",
  pagedown: "PageDown",
  home: "Home",
  end: "End",
  ins: "Insert",
  insert: "Insert",
  plus: "+",
  minus: "-",
  contextmenu: "ContextMenu",
  capslock: "CapsLock",
};

const NAMED = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Escape: { code: "Escape", keyCode: 27 },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
  Insert: { code: "Insert", keyCode: 45 },
  ContextMenu: { code: "ContextMenu", keyCode: 93 },
  CapsLock: { code: "CapsLock", keyCode: 20 },
};
for (let n = 1; n <= 12; n++) NAMED[`F${n}`] = { code: `F${n}`, keyCode: 111 + n };

/** US layout: character -> [code, keyCode, shifted]. */
const PUNCTUATION = {
  "-": ["Minus", 189, false],
  "=": ["Equal", 187, false],
  "[": ["BracketLeft", 219, false],
  "]": ["BracketRight", 221, false],
  "\\": ["Backslash", 220, false],
  ";": ["Semicolon", 186, false],
  "'": ["Quote", 222, false],
  ",": ["Comma", 188, false],
  ".": ["Period", 190, false],
  "/": ["Slash", 191, false],
  "`": ["Backquote", 192, false],
  _: ["Minus", 189, true],
  "+": ["Equal", 187, true],
  "{": ["BracketLeft", 219, true],
  "}": ["BracketRight", 221, true],
  "|": ["Backslash", 220, true],
  ":": ["Semicolon", 186, true],
  '"': ["Quote", 222, true],
  "<": ["Comma", 188, true],
  ">": ["Period", 190, true],
  "?": ["Slash", 191, true],
  "~": ["Backquote", 192, true],
  "!": ["Digit1", 49, true],
  "@": ["Digit2", 50, true],
  "#": ["Digit3", 51, true],
  $: ["Digit4", 52, true],
  "%": ["Digit5", 53, true],
  "^": ["Digit6", 54, true],
  "&": ["Digit7", 55, true],
  "*": ["Digit8", 56, true],
  "(": ["Digit9", 57, true],
  ")": ["Digit0", 48, true],
};

/**
 * macOS editing commands by `<modifiers>+<key or code>` (modifiers in the
 * order Control, Alt, Meta, Shift). Insertions are left out: the key's text
 * already inserts.
 */
const MAC_COMMANDS = {
  Backspace: "deleteBackward",
  Delete: "deleteForward",
  ArrowUp: "moveUp",
  ArrowDown: "moveDown",
  ArrowLeft: "moveLeft",
  ArrowRight: "moveRight",
  "Shift+ArrowUp": "moveUpAndModifySelection",
  "Shift+ArrowDown": "moveDownAndModifySelection",
  "Shift+ArrowLeft": "moveLeftAndModifySelection",
  "Shift+ArrowRight": "moveRightAndModifySelection",
  Home: "scrollToBeginningOfDocument",
  End: "scrollToEndOfDocument",
  PageUp: "scrollPageUp",
  PageDown: "scrollPageDown",
  "Shift+Home": "moveToBeginningOfDocumentAndModifySelection",
  "Shift+End": "moveToEndOfDocumentAndModifySelection",
  "Shift+Backspace": "deleteBackward",
  "Alt+Backspace": "deleteWordBackward",
  "Alt+Delete": "deleteWordForward",
  "Alt+ArrowLeft": "moveWordLeft",
  "Alt+ArrowRight": "moveWordRight",
  "Alt+ArrowUp": "moveToBeginningOfParagraph",
  "Alt+ArrowDown": "moveToEndOfParagraph",
  "Alt+Shift+ArrowLeft": "moveWordLeftAndModifySelection",
  "Alt+Shift+ArrowRight": "moveWordRightAndModifySelection",
  "Meta+Backspace": "deleteToBeginningOfLine",
  "Meta+ArrowLeft": "moveToLeftEndOfLine",
  "Meta+ArrowRight": "moveToRightEndOfLine",
  "Meta+ArrowUp": "moveToBeginningOfDocument",
  "Meta+ArrowDown": "moveToEndOfDocument",
  "Meta+Shift+ArrowLeft": "moveToLeftEndOfLineAndModifySelection",
  "Meta+Shift+ArrowRight": "moveToRightEndOfLineAndModifySelection",
  "Meta+Shift+ArrowUp": "moveToBeginningOfDocumentAndModifySelection",
  "Meta+Shift+ArrowDown": "moveToEndOfDocumentAndModifySelection",
  "Control+KeyA": "moveToBeginningOfParagraph",
  "Control+KeyE": "moveToEndOfParagraph",
  "Meta+KeyA": "selectAll",
  "Meta+KeyC": "copy",
  "Meta+KeyX": "cut",
  "Meta+KeyV": "paste",
  "Meta+KeyZ": "undo",
  "Meta+Shift+KeyZ": "redo",
};

export class KeyError extends Error {}

/** One key name: canonical `key` plus code, keyCode and text (US layout). */
export function keyDefinition(name) {
  if (typeof name !== "string" || !name.length) throw new KeyError("An empty key name.");
  const alias = ALIASES[name.toLowerCase()];
  const key = alias ?? name;
  if (MODIFIER_KEYS[key]) return { ...MODIFIER_KEYS[key], modifier: key };
  if (key === "ControlOrMeta") return { modifier: "ControlOrMeta" };
  const named = NAMED[key] ?? Object.entries(NAMED).find(([known]) => known.toLowerCase() === key.toLowerCase());
  if (named) {
    const [known, def] = Array.isArray(named) ? named : [key, named];
    return { key: known, code: def.code, keyCode: def.keyCode, text: def.text ?? "" };
  }
  const chars = [...key];
  if (chars.length !== 1) throw new KeyError(`Unknown key "${name}". Use a single character or a name such as Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Home, F5.`);
  const char = chars[0];
  if (/^[a-z]$/i.test(char)) {
    const upper = char.toUpperCase();
    return { key: char, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: char, letter: true };
  }
  if (/^[0-9]$/.test(char)) return { key: char, code: `Digit${char}`, keyCode: char.charCodeAt(0), text: char };
  const punctuation = PUNCTUATION[char];
  if (punctuation) return { key: char, code: punctuation[0], keyCode: punctuation[1], text: char, shifted: punctuation[2] };
  return { key: char, code: "", keyCode: 0, text: char };
}

/** Split `Control+Shift+a` into parts; a trailing `+` is the plus key. */
function splitCombo(combo) {
  const text = combo.trim();
  if (text === "+") return ["+"];
  if (text.endsWith("++")) return [...text.slice(0, -2).split("+").filter(Boolean), "+"];
  return text.split("+").map((part) => part.trim());
}

/**
 * Parse one combo. Returns `{ modifiers: string[], key: definition }`; the
 * key may itself be a modifier (`Shift` alone). `mac` resolves ControlOrMeta.
 */
export function parseCombo(combo, { mac = false } = {}) {
  if (typeof combo !== "string" || !combo.trim()) throw new KeyError("No key given.");
  const parts = splitCombo(combo);
  if (parts.some((part) => !part)) throw new KeyError(`"${combo}" is not a key combination; write it like Control+a or Shift+Tab.`);
  const defs = parts.map(keyDefinition);
  const modifiers = [];
  for (const def of defs.slice(0, -1)) {
    if (!def.modifier) throw new KeyError(`"${combo}": only the last part may be a key that is not Control, Alt, Meta, Shift or ControlOrMeta.`);
    const name = def.modifier === "ControlOrMeta" ? (mac ? "Meta" : "Control") : def.modifier;
    if (!modifiers.includes(name)) modifiers.push(name);
  }
  let key = defs[defs.length - 1];
  if (key.modifier === "ControlOrMeta") key = { ...MODIFIER_KEYS[mac ? "Meta" : "Control"], modifier: mac ? "Meta" : "Control" };
  modifiers.sort((a, b) => MODIFIER_ORDER.indexOf(a) - MODIFIER_ORDER.indexOf(b));
  return { modifiers, key };
}

const bitsOf = (modifiers) => modifiers.reduce((bits, name) => bits | MODIFIER_BITS[name], 0);

/** The macOS editing commands for a parsed combo. */
export function macCommands(modifiers, key) {
  const id = key.letter ? key.code : key.key;
  const name = [...modifiers, id].join("+");
  const command = MAC_COMMANDS[name];
  return command ? [command] : [];
}

/**
 * The `Input.dispatchKeyEvent` parameter objects for one combo, in order:
 * modifiers down, the key down and up, modifiers up.
 */
export function keyEvents(combo, { mac = false } = {}) {
  const { modifiers, key } = parseCombo(combo, { mac });
  const events = [];
  const held = [];
  for (const name of modifiers) {
    held.push(name);
    const def = MODIFIER_KEYS[name];
    events.push({ type: "rawKeyDown", key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, location: def.location, modifiers: bitsOf(held) });
  }
  if (key.modifier) {
    const bits = bitsOf([...held, key.modifier]);
    events.push({ type: "rawKeyDown", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, location: key.location, modifiers: bits });
    events.push({ type: "keyUp", key: key.key, code: key.code, windowsVirtualKeyCode: key.keyCode, location: key.location, modifiers: bitsOf(held) });
  } else {
    const bits = bitsOf(held);
    const shift = held.includes("Shift");
    const chord = held.some((name) => name !== "Shift");
    let keyName = key.key;
    let text = key.text;
    if (key.letter) {
      keyName = shift ? key.key.toUpperCase() : key.key.toLowerCase();
      text = keyName;
    }
    if (chord) text = "";
    const down = { type: text ? "keyDown" : "rawKeyDown", key: keyName, code: key.code, windowsVirtualKeyCode: key.keyCode, modifiers: bits };
    if (text) {
      down.text = text;
      down.unmodifiedText = key.letter ? key.key.toLowerCase() : text;
    }
    if (key.code === "Enter" || key.code === "Space") down.autoRepeat = false;
    if (mac) {
      const commands = macCommands(held, key);
      if (commands.length) down.commands = commands;
    }
    events.push(down);
    events.push({ type: "keyUp", key: keyName, code: key.code, windowsVirtualKeyCode: key.keyCode, modifiers: bits });
  }
  for (let index = held.length - 1; index >= 0; index--) {
    const name = held[index];
    const def = MODIFIER_KEYS[name];
    held.splice(index, 1);
    events.push({ type: "keyUp", key: def.key, code: def.code, windowsVirtualKeyCode: def.keyCode, location: def.location, modifiers: bitsOf(held) });
  }
  return events;
}

/** Split a `press` value into combos: `Tab Tab Enter` is three presses. */
export function splitPresses(press) {
  return String(press ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/** Mouse/keyboard modifier bits for a list of names (`ControlOrMeta` resolved by `mac`). */
export function modifierBits(names = [], { mac = false } = {}) {
  let bits = 0;
  for (const raw of names) {
    const def = keyDefinition(String(raw));
    if (!def.modifier) throw new KeyError(`"${raw}" is not a modifier; use Alt, Control, Meta, Shift or ControlOrMeta.`);
    const name = def.modifier === "ControlOrMeta" ? (mac ? "Meta" : "Control") : def.modifier;
    bits |= MODIFIER_BITS[name];
  }
  return bits;
}
