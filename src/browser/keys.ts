/**
 * Key names for the browser toolset's `key`, `hold_key` and click `modifiers` inputs.
 *
 * Claude writes keys the way it learned them from xdotool / computer use ("Return", "BackSpace",
 * "Page_Down", "ctrl+a", "cmd+shift+p") and from the web ("Enter", "ArrowUp"). This module turns those
 * into Playwright key strings. Pure – no browser needed.
 */

export type PlaywrightModifier = 'Alt' | 'Control' | 'ControlOrMeta' | 'Meta' | 'Shift';

export class KeyNameError extends Error {
  override name = 'KeyNameError';
}

/** One chord: modifiers held while `key` is pressed. `key` is a Playwright key name or a single character. */
export interface KeyChord {
  modifiers: PlaywrightModifier[];
  key: string;
}

/**
 * Modifier names. `cmd`/`command` mean "the platform's shortcut modifier": the browser runs on
 * Linux, where a Mac-style `cmd+a` should still select all, so they map to Playwright's ControlOrMeta.
 */
const MODIFIERS: Record<string, PlaywrightModifier> = {
  ctrl: 'Control',
  control: 'Control',
  ctl: 'Control',
  control_l: 'Control',
  control_r: 'Control',
  shift: 'Shift',
  shift_l: 'Shift',
  shift_r: 'Shift',
  alt: 'Alt',
  alt_l: 'Alt',
  alt_r: 'Alt',
  option: 'Alt',
  opt: 'Alt',
  altgr: 'Alt',
  meta: 'Meta',
  meta_l: 'Meta',
  meta_r: 'Meta',
  super: 'Meta',
  super_l: 'Meta',
  super_r: 'Meta',
  win: 'Meta',
  windows: 'Meta',
  hyper: 'Meta',
  cmd: 'ControlOrMeta',
  command: 'ControlOrMeta',
};

/** Playwright key to press when a modifier name is the chord's main key ("shift" alone). */
const MODIFIER_AS_KEY: Record<PlaywrightModifier, string> = {
  Alt: 'Alt',
  Control: 'Control',
  ControlOrMeta: 'ControlOrMeta',
  Meta: 'Meta',
  Shift: 'Shift',
};

/** Named keys, lower-cased: xdotool/X11 keysyms, Playwright/DOM names and common shorthands. */
const NAMED_KEYS: Record<string, string> = (() => {
  const m: Record<string, string> = {
    return: 'Enter',
    enter: 'Enter',
    kp_enter: 'Enter',
    linefeed: 'Enter',
    escape: 'Escape',
    esc: 'Escape',
    backspace: 'Backspace',
    back_space: 'Backspace',
    bksp: 'Backspace',
    tab: 'Tab',
    space: 'Space',
    spacebar: 'Space',
    kp_space: 'Space',
    delete: 'Delete',
    del: 'Delete',
    kp_delete: 'Delete',
    insert: 'Insert',
    ins: 'Insert',
    kp_insert: 'Insert',
    home: 'Home',
    kp_home: 'Home',
    begin: 'Home',
    end: 'End',
    kp_end: 'End',
    up: 'ArrowUp',
    down: 'ArrowDown',
    left: 'ArrowLeft',
    right: 'ArrowRight',
    kp_up: 'ArrowUp',
    kp_down: 'ArrowDown',
    kp_left: 'ArrowLeft',
    kp_right: 'ArrowRight',
    arrowup: 'ArrowUp',
    arrowdown: 'ArrowDown',
    arrowleft: 'ArrowLeft',
    arrowright: 'ArrowRight',
    arrow_up: 'ArrowUp',
    arrow_down: 'ArrowDown',
    arrow_left: 'ArrowLeft',
    arrow_right: 'ArrowRight',
    page_up: 'PageUp',
    pageup: 'PageUp',
    pgup: 'PageUp',
    prior: 'PageUp',
    kp_prior: 'PageUp',
    kp_page_up: 'PageUp',
    page_down: 'PageDown',
    pagedown: 'PageDown',
    pgdn: 'PageDown',
    next: 'PageDown',
    kp_next: 'PageDown',
    kp_page_down: 'PageDown',
    caps_lock: 'CapsLock',
    capslock: 'CapsLock',
    num_lock: 'NumLock',
    numlock: 'NumLock',
    scroll_lock: 'ScrollLock',
    scrolllock: 'ScrollLock',
    print: 'PrintScreen',
    printscreen: 'PrintScreen',
    print_screen: 'PrintScreen',
    sys_req: 'PrintScreen',
    pause: 'Pause',
    break: 'Pause',
    menu: 'ContextMenu',
    contextmenu: 'ContextMenu',
    apps: 'ContextMenu',
    kp_add: 'NumpadAdd',
    kp_subtract: 'NumpadSubtract',
    kp_multiply: 'NumpadMultiply',
    kp_divide: 'NumpadDivide',
    kp_decimal: 'NumpadDecimal',
    kp_separator: 'NumpadDecimal',
    // punctuation keysyms
    plus: '+',
    minus: '-',
    equal: '=',
    equals: '=',
    comma: ',',
    period: '.',
    dot: '.',
    slash: '/',
    backslash: '\\',
    semicolon: ';',
    colon: ':',
    apostrophe: "'",
    quoteright: "'",
    quotedbl: '"',
    grave: '`',
    quoteleft: '`',
    backtick: '`',
    asciitilde: '~',
    tilde: '~',
    exclam: '!',
    at: '@',
    numbersign: '#',
    dollar: '$',
    percent: '%',
    asciicircum: '^',
    ampersand: '&',
    asterisk: '*',
    parenleft: '(',
    parenright: ')',
    underscore: '_',
    bracketleft: '[',
    bracketright: ']',
    braceleft: '{',
    braceright: '}',
    bar: '|',
    less: '<',
    greater: '>',
    question: '?',
  };
  for (let i = 1; i <= 24; i++) m[`f${i}`] = `F${i}`;
  for (let i = 0; i <= 9; i++) {
    m[`kp_${i}`] = `Numpad${i}`;
    m[`numpad${i}`] = `Numpad${i}`;
  }
  return m;
})();

/** Keys that are themselves a chord (xdotool's ISO_Left_Tab is Shift+Tab). */
const CHORD_KEYS: Record<string, KeyChord> = {
  iso_left_tab: { modifiers: ['Shift'], key: 'Tab' },
};

const EXAMPLES = 'Enter/Return, Escape, Tab, BackSpace, Delete, Up/Down/Left/Right, Page_Up/Page_Down, Home, End, F1–F12, space, or a single character';

/** Resolve one key name (not a chord) to a Playwright key. Throws KeyNameError for unknown names. */
export function resolveKeyName(name: string): KeyChord {
  if (name.length === 0) throw new KeyNameError(`Empty key name. Use ${EXAMPLES}.`);
  // a single character (or a single astral code point) is pressed as itself
  if ([...name].length === 1) return { modifiers: [], key: name };
  const lower = name.toLowerCase();
  const chord = CHORD_KEYS[lower];
  if (chord) return { modifiers: [...chord.modifiers], key: chord.key };
  const named = NAMED_KEYS[lower];
  if (named) return { modifiers: [], key: named };
  const mod = MODIFIERS[lower];
  if (mod) return { modifiers: [], key: MODIFIER_AS_KEY[mod] };
  throw new KeyNameError(`Unknown key name "${name}". Use ${EXAMPLES}; combine with "+" (e.g. "ctrl+a") and separate a sequence with spaces.`);
}

/** Split "ctrl+shift+a" into parts, keeping a literal "+" key ("ctrl++" → ["ctrl", "+"]). */
function splitChord(token: string): string[] {
  if (token === '+') return ['+'];
  const parts: string[] = [];
  let cur = '';
  for (const ch of token) {
    if (ch === '+' && cur) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur) parts.push(cur);
  return parts;
}

/** Parse one chord such as "ctrl+a", "cmd+shift+P", "Return" or "shift". */
export function parseKeyChord(token: string): KeyChord {
  const parts = splitChord(token.trim());
  if (!parts.length) throw new KeyNameError(`Empty key chord. Use ${EXAMPLES}.`);
  const modifiers: PlaywrightModifier[] = [];
  for (const p of parts.slice(0, -1)) {
    const mod = MODIFIERS[p.toLowerCase()];
    if (!mod) throw new KeyNameError(`"${p}" in "${token}" is not a modifier. Modifiers are ctrl, shift, alt, cmd (ctrl on this browser), meta/super.`);
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  const main = resolveKeyName(parts[parts.length - 1]!);
  for (const m of main.modifiers) if (!modifiers.includes(m)) modifiers.push(m);
  return { modifiers, key: main.key };
}

/**
 * Parse the `key` member's text: a single key, a "+" chord, or a space-separated sequence of those
 * ("ctrl+a BackSpace", "Down Down Return"). " + " with spaces around it is read as a chord.
 */
export function parseKeySequence(text: string): KeyChord[] {
  if (typeof text !== 'string' || text.length === 0) throw new KeyNameError(`No key given. Use ${EXAMPLES}.`);
  if (text.trim() === '') return [{ modifiers: [], key: 'Space' }]; // " " means the space bar
  if (text.trim() === '+') return [{ modifiers: [], key: '+' }];
  const normalized = text.trim().replace(/(\S)\s+\+\s+(\S)/g, '$1+$2');
  return normalized.split(/\s+/).filter(Boolean).map(parseKeyChord);
}

/** Playwright `keyboard.press` string for a chord, e.g. "Control+Shift+P". */
export function chordToPlaywright(chord: KeyChord): string {
  const mods = chord.modifiers.filter((m) => m !== chord.key);
  return [...mods, chord.key].join('+');
}

/** Parse a click's `modifiers` chord ("shift", "ctrl+shift", "cmd+alt"); every part must be a modifier. */
export function parseModifiers(text: string | null | undefined): PlaywrightModifier[] {
  if (text == null || text.trim() === '') return [];
  const out: PlaywrightModifier[] = [];
  for (const raw of text.split(/[+\s]+/).filter(Boolean)) {
    const mod = MODIFIERS[raw.toLowerCase()];
    if (!mod) throw new KeyNameError(`"${raw}" is not a modifier key. Use shift, ctrl, alt, cmd or meta joined with "+" (e.g. "ctrl+shift").`);
    if (!out.includes(mod)) out.push(mod);
  }
  return out;
}

/** Human-readable form of a chord for result text ("ctrl+a" → "Control+a"). */
export function describeChords(chords: KeyChord[]): string {
  return chords.map(chordToPlaywright).join(' ');
}
