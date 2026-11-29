/**
 * Page reading for the browser toolset: an accessibility-tree-like snapshot of what is rendered
 * (read_page / find), the visible text (get_page_text), Showdown tooltips (hover) and small
 * descriptions of the element under a point or behind a ref.
 *
 * `browserProbe` runs IN THE BROWSER (passed to page.evaluate), so it must stay self-contained: no
 * references to anything outside its body. Everything else here is pure Node code.
 */

/** DOM attribute holding the toolset's element references ("ref_12"). Not data-shoggoth-ref (src/site/refs.ts). */
export const BROWSER_REF_ATTR = 'data-browser-ref';

export const READ_PAGE_MAX_CHARS = 50_000;
export const FIND_LIMIT = 20;

export type SnapshotMode = 'visible' | 'interactive' | 'all';

/** One line of read_page / find output. */
export interface TreeItem {
  /** Nesting depth of the printed tree (0 = top level). */
  d: number;
  /** ARIA-style role ("button", "link", "textbox", "heading", "text", …). */
  role: string;
  /** Accessible name / text content. */
  name: string;
  ref?: string;
  /**
   * State words printed after the ref: focused, disabled, checked, unchecked, selected, expanded, has-tooltip,
   * untrusted (inside a chat line written by another user) …
   */
  flags?: string[];
  level?: number;
  value?: string;
  placeholder?: string;
  href?: string;
  /** Interactive element (1) – used by find ranking. */
  i?: 1;
  /** Intersects the viewport (1) – set in "all" mode, used by find ranking. */
  v?: 1;
  /** Hidden hints for find: DOM name/id/title/placeholder/classes. Never printed. */
  h?: string;
}

export interface SnapshotRequest {
  kind: 'snapshot';
  mode: SnapshotMode;
  maxDepth: number;
  rootRef: string | null;
  refAttr: string;
  /** First ref number to hand out (the executor keeps one counter for all tabs so refs are never reused). */
  nextRef: number;
  /** The executor's token: refs in a document marked with another token (an earlier executor's) are removed first. */
  claim?: string;
  maxItems: number;
  /** Give text runs the ref of the element that holds them (find). */
  refText: boolean;
  hints: boolean;
}

export interface SnapshotResult {
  items: TreeItem[];
  nextRef: number;
  depthCut: boolean;
  itemCut: boolean;
  rootFound: boolean;
  rootVisible: boolean;
}

export interface TextRequest {
  kind: 'text';
}
export interface TooltipRequest {
  kind: 'tooltip';
}
export interface DescribeRequest {
  kind: 'describe';
  refAttr: string;
  ref?: string;
  x?: number;
  y?: number;
  /** Describe the focused element (document.activeElement). */
  focus?: boolean;
  /** As SnapshotRequest.claim (for ref lookups). */
  claim?: string;
}
export interface DescribeResult {
  found: boolean;
  visible: boolean;
  role: string;
  name: string;
  tag: string;
  /** title attribute of the element or its closest ancestor (a native hover tooltip). */
  title: string;
  /** Really disabled (disabled attribute, aria-disabled, disabled fieldset): clicks do nothing. */
  disabled: boolean;
  /** Only styled as disabled (Showdown's class="disabled"): greyed out, but the page still gets the click. */
  dimmed: boolean;
  /** For form_input: what kind of form control this is. */
  control: 'checkbox' | 'radio' | 'select' | 'text' | 'contenteditable' | 'file' | 'button' | 'other';
  options?: Array<{ value: string; text: string }>;
  hoverable: boolean;
}
/** Record the scroll positions of the scrollable elements under a point (and the document). */
export interface ScrollBeforeRequest {
  kind: 'scroll-before';
  x: number;
  y: number;
}
/** Read the positions of the elements recorded by the last scroll-before. */
export interface ScrollAfterRequest {
  kind: 'scroll-after';
  x: number;
  y: number;
}
export type ScrollProbeRequest = ScrollBeforeRequest | ScrollAfterRequest;
export type ProbeRequest = SnapshotRequest | TextRequest | TooltipRequest | DescribeRequest | ScrollProbeRequest;

/* eslint-disable */
/**
 * The in-page reader. One function with a `kind` switch so the helpers (visibility, roles, names,
 * text extraction) are shared by every reader. Runs in the browser.
 */
export function browserProbe(req: ProbeRequest): unknown {
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE', 'OBJECT', 'EMBED']);
  const INTERACTIVE_ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'switch', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'listbox', 'treeitem',
  ]);
  const NAME_FROM_CONTENT = new Set([
    'button', 'link', 'tab', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'heading', 'treeitem',
    'checkbox', 'radio', 'switch', 'cell', 'columnheader', 'rowheader', 'generic', 'tooltip-anchor',
  ]);
  /** Roles whose subtree is summarised by their name: only interactive descendants are listed under them. */
  const LEAF_ROLES = new Set([
    'button', 'link', 'tab', 'option', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'heading', 'treeitem',
    'checkbox', 'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'slider', 'spinbutton', 'img', 'generic',
  ]);
  const collapse = (s: string | null | undefined): string => (s ?? '').replace(/[\s ]+/g, ' ').trim();
  const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n - 1) + '…' : s);
  const W = window.innerWidth;
  const H = window.innerHeight;

  // refs belong to one executor: drop the ones an earlier executor left in this document
  // (new refs are numbered above the dropped ones, so an old ref is reported as stale, not re-pointed)
  const refWin = window as unknown as { __browserRefOwner?: string; __browserRefFloor?: number };
  if ((req.kind === 'snapshot' || req.kind === 'describe') && req.claim && refWin.__browserRefOwner !== req.claim) {
    let floor = refWin.__browserRefFloor ?? 1;
    for (const el of Array.from(document.querySelectorAll(`[${req.refAttr}]`))) {
      const m = /^ref_(\d+)$/.exec(el.getAttribute(req.refAttr) ?? '');
      if (m) floor = Math.max(floor, Number(m[1]) + 1);
      el.removeAttribute(req.refAttr);
    }
    refWin.__browserRefOwner = req.claim;
    refWin.__browserRefFloor = floor;
  }

  /**
   * The author of a chat line written by another user (Showdown's `.chat.chatmessage-<userid>` in
   * chat rooms, battle logs and PM windows), or null for anything else – your own lines included.
   * Their text is untrusted.
   */
  const shared = (window as unknown as { __shoggoth?: { untrustedTag?: (el: Element, o?: { includeMine?: boolean }) => string | null } }).__shoggoth;
  /** The logged-in user's id ('' for none / no client). */
  const myUserid = (): string => {
    try {
      const app = (window as unknown as { app?: { user?: { get(k: string): unknown } } }).app;
      return String(app?.user?.get('userid') ?? '');
    } catch {
      return '';
    }
  };
  /**
   * The untrusted-content tag of an element ("[chat from X – untrusted]"), or null. With the page
   * helpers (site/actions.ts authorOf) also for what the client shows without the author's name –
   * a player's "/raw" box in a battle log, a PM invite – and for room HTML posted by staff or bots.
   */
  const chatTag = (el: Element): string | null => {
    const cls = typeof el.className === 'string' ? el.className : '';
    const m = /(?:^|\s)chatmessage-([a-z0-9]+)/.exec(cls);
    if (m) {
      // your own lines carry chatmessage-<your id> too: they are not untrusted (as in authorOf)
      const me = myUserid();
      if ((me && me === m[1]) || el.classList.contains('mine')) return null;
      const u = el.querySelector('.username');
      const raw = u?.getAttribute('data-name') || collapse(u?.textContent) || m[1]!;
      return `[chat from ${cut(collapse(raw).replace(/^[+%@*#&~☆§^]+/, '').replace(/:$/, '') || m[1]!, 40)} – untrusted]`;
    }
    if (el.classList.contains('userstatus')) return '[status set by that user – untrusted]';
    return shared?.untrustedTag ? shared.untrustedTag(el) : null;
  };
  /** The client's own popups are children of <body> (or of its .ps-overlay); a .ps-popup elsewhere is room HTML. */
  const isClientPopup = (el: Element): boolean => el.matches('body > .ps-popup, body > .ps-overlay > .ps-popup');

  const hiddenStyle = (st: CSSStyleDeclaration): boolean =>
    st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse';

  /** Rendered (not display:none anywhere up the tree, not visibility:hidden, has a box). */
  const isRendered = (el: Element): boolean => {
    const he = el as HTMLElement;
    if (!he.isConnected) return false;
    if (typeof (he as any).checkVisibility === 'function') {
      if (!(he as any).checkVisibility({ visibilityProperty: true })) return false;
    } else {
      for (let e: Element | null = he; e; e = e.parentElement) if (hiddenStyle(getComputedStyle(e))) return false;
    }
    return he.getClientRects().length > 0;
  };

  /** Text of a subtree as a person reads it: alt text of images included, hidden parts skipped. */
  const textOf = (root: Element, max: number): string => {
    let out = '';
    const walk = (n: Node): void => {
      if (out.length > max) return;
      if (n.nodeType === 3) {
        out += (n as Text).data;
        return;
      }
      if (n.nodeType !== 1) return;
      const el = n as HTMLElement;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag) || tag === 'SELECT' || tag === 'TEXTAREA') return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      const st = getComputedStyle(el);
      if (hiddenStyle(st)) return;
      if (tag === 'IMG') {
        const alt = collapse(el.getAttribute('alt'));
        if (alt) out += ` ${alt} `;
        return;
      }
      if (tag === 'INPUT') {
        const t = ((el as HTMLInputElement).type || '').toLowerCase();
        if (t === 'button' || t === 'submit' || t === 'reset') out += ` ${(el as HTMLInputElement).value} `;
        return;
      }
      if (tag === 'BR') {
        out += ' ';
        return;
      }
      // block-level children separate words ("<div>a</div><div>b</div>"); inline ones do not
      const sep = st.display.startsWith('inline') ? '' : ' ';
      out += sep;
      for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
      out += sep;
    };
    for (let c = root.firstChild; c; c = c.nextSibling) walk(c);
    return cut(collapse(out), max);
  };

  /** Multi-line visible text of a subtree (get_page_text, tooltips). */
  const blockText = (root: Element, skip: Set<Element> | null): string => {
    const out: string[] = [];
    const walk = (n: Node): void => {
      if (n.nodeType === 3) {
        out.push((n as Text).data.replace(/[\s ]+/g, ' '));
        return;
      }
      if (n.nodeType !== 1) return;
      const el = n as HTMLElement;
      if (skip && skip.has(el)) return;
      const tag = el.tagName;
      if (SKIP_TAGS.has(tag)) return;
      if (el.getAttribute('aria-hidden') === 'true') return;
      const st = getComputedStyle(el);
      if (hiddenStyle(st)) return;
      if (tag === 'BR') {
        out.push('\n');
        return;
      }
      if (tag === 'IMG') {
        const alt = collapse(el.getAttribute('alt'));
        if (alt) out.push(` ${alt} `);
        return;
      }
      if (tag === 'INPUT') {
        const inp = el as HTMLInputElement;
        const t = (inp.type || 'text').toLowerCase();
        if (t === 'password' || t === 'hidden' || t === 'file') return;
        if (t === 'checkbox' || t === 'radio') out.push(inp.checked ? ' [x] ' : ' [ ] ');
        else if (inp.value) out.push(` ${inp.value} `);
        return;
      }
      if (tag === 'TEXTAREA') {
        const v = (el as HTMLTextAreaElement).value;
        if (v) out.push(` ${v} `);
        return;
      }
      if (tag === 'SELECT') {
        const o = (el as HTMLSelectElement).selectedOptions[0];
        if (o) out.push(` ${o.text} `);
        return;
      }
      const display = st.display;
      const cell = display === 'table-cell';
      const msgTag = chatTag(el);
      if (msgTag !== null) {
        // every line of the message carries the tag (a multi-line "!code" box included)
        const start = out.length;
        for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
        const inner = out
          .splice(start)
          .join('')
          .split('\n')
          .map((l) => l.replace(/ +/g, ' ').trim())
          .filter(Boolean)
          .map((l) => `${msgTag} ${l}`);
        out.push('\n', inner.join('\n'), '\n');
        return;
      }
      const block = !cell && display !== 'contents' && !display.startsWith('inline');
      if (cell) out.push('\t');
      else if (block) out.push('\n');
      for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
      if (block) out.push('\n');
    };
    walk(root);
    return out
      .join('')
      .split('\n')
      .map((l) =>
        l
          .replace(/ +/g, ' ')
          .replace(/\s*\t\s*/g, ' | ')
          .trim()
          .replace(/^\|\s*/, '')
          .replace(/\s*\|$/, '')
          .trim(),
      )
      .filter(Boolean)
      .join('\n');
  };

  const isHoverable = (el: Element): boolean => el.classList.contains('has-tooltip') || el.hasAttribute('data-tooltip');

  /** Name for Showdown's transparent hover boxes over the battle scene (".tooltips [data-id=p1a]"). */
  const tooltipAnchorName = (el: Element): string => {
    const tt = el.getAttribute('data-tooltip') || '';
    const [kind, a, b] = tt.split('|');
    if (kind === 'activepokemon') {
      // side 0 is the near side: yours when playing
      const slot = Number(b ?? 0);
      return `${a === '0' ? 'Your' : "Opponent's"} active Pokémon${slot ? ` (position ${slot + 1})` : ''}`;
    }
    if (kind === 'field') return 'Field conditions';
    return '';
  };

  const roleOf = (el: Element): string => {
    const tag = el.tagName;
    const cls = el.classList;
    // Pokémon Showdown structures
    if (cls.contains('roomtab')) return 'tab';
    if (cls.contains('ps-popup') && isClientPopup(el)) return 'dialog';
    if (el.id === 'tooltipwrapper') return 'tooltip';
    if (cls.contains('ps-room')) return 'region';
    if (cls.contains('statbar') && el.closest('.battle')) return 'group';
    const explicit = collapse(el.getAttribute('role')).split(' ')[0]!.toLowerCase();
    if (explicit && explicit !== 'presentation' && explicit !== 'none' && explicit !== 'generic') return explicit;
    switch (tag) {
      case 'A':
        return el.hasAttribute('href') ? 'link' : '';
      case 'BUTTON':
      case 'SUMMARY':
        return 'button';
      case 'INPUT': {
        const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
        if (t === 'hidden') return '';
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image' || t === 'file') return 'button';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      case 'SELECT':
        return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? 'listbox' : 'combobox';
      case 'TEXTAREA':
        return 'textbox';
      case 'OPTION':
        return 'option';
      case 'H1':
      case 'H2':
      case 'H3':
      case 'H4':
      case 'H5':
      case 'H6':
        return 'heading';
      case 'IMG':
        return collapse(el.getAttribute('alt')) || collapse(el.getAttribute('aria-label')) || collapse(el.getAttribute('title')) ? 'img' : '';
      case 'NAV':
        return 'navigation';
      case 'MAIN':
        return 'main';
      case 'ASIDE':
        return 'complementary';
      case 'HEADER':
        return el.parentElement?.closest('article,section,main,aside,nav') ? '' : 'banner';
      case 'FOOTER':
        return el.parentElement?.closest('article,section,main,aside,nav') ? '' : 'contentinfo';
      case 'DIALOG':
        return 'dialog';
      case 'FORM':
        return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'form' : '';
      case 'IFRAME':
        return 'iframe';
      case 'VIDEO':
        return 'video';
      case 'CANVAS':
        return 'canvas';
    }
    if ((el as HTMLElement).isContentEditable && el.hasAttribute('contenteditable')) return 'textbox';
    return '';
  };

  const labelText = (label: Element): string => textOf(label, 200);
  const isFormControl = (e: Element): boolean =>
    (e.tagName === 'INPUT' && (e as HTMLInputElement).type !== 'hidden') || e.tagName === 'TEXTAREA' || e.tagName === 'SELECT';
  /** The control a <label> names: its `control`, or (Showdown style, no for=) the next visible sibling control. */
  const labelTarget = (label: Element): Element | null => {
    const c = (label as HTMLLabelElement).control;
    if (c) return c;
    if (label.hasAttribute('for')) return null;
    for (let e = label.nextElementSibling; e; e = e.nextElementSibling) {
      if (e.getAttribute('aria-hidden') === 'true') continue;
      return isFormControl(e) ? e : null;
    }
    return null;
  };
  /** A preceding sibling <label> without for= that names `el` (skipping hidden clones in between). */
  const siblingLabel = (el: Element): Element | null => {
    for (let e = el.previousElementSibling; e; e = e.previousElementSibling) {
      if (e.getAttribute('aria-hidden') === 'true') continue;
      return e.tagName === 'LABEL' && labelTarget(e) === el ? e : null;
    }
    return null;
  };

  const nameOf = (el: Element, role: string): string => {
    const tag = el.tagName;
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = collapse(
        lb
          .split(/\s+/)
          .map((id) => document.getElementById(id))
          .filter((e): e is HTMLElement => !!e)
          .map((e) => textOf(e, 200))
          .join(' '),
      );
      if (t) return cut(t, 300);
    }
    const aria = collapse(el.getAttribute('aria-label'));
    if (aria) return cut(aria, 300);
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      const inp = el as HTMLInputElement;
      const t = (inp.type || '').toLowerCase();
      if (tag === 'INPUT' && (t === 'button' || t === 'submit' || t === 'reset')) return cut(collapse(inp.value) || collapse(inp.title) || (t === 'submit' ? 'Submit' : t === 'reset' ? 'Reset' : ''), 300);
      if (tag === 'INPUT' && t === 'image') return cut(collapse(inp.alt) || collapse(inp.title), 300);
      const labels = (el as HTMLInputElement).labels;
      let lab = '';
      if (labels && labels.length) lab = collapse(Array.from(labels).map(labelText).join(' '));
      if (!lab) {
        // Showdown writes "<label>Name:</label> <textarea>" without for=
        const prev = siblingLabel(el);
        if (prev) lab = labelText(prev);
      }
      if (tag === 'TEXTAREA' && el.closest('form.chatbox')) {
        // Showdown's chat box: the label is the name you chat as
        const who = lab.replace(/:\s*$/, '');
        return who ? `Chat message (as ${cut(who, 60)})` : 'Chat message';
      }
      if (lab) return cut(lab, 300);
      return cut(collapse(el.getAttribute('placeholder')) || collapse(el.getAttribute('title')), 300);
    }
    if (tag === 'IMG') return cut(collapse(el.getAttribute('alt')) || collapse(el.getAttribute('title')), 300);
    if (role === 'group' && el.classList.contains('statbar')) {
      // rstatbar = the near side (yours when playing), lstatbar = the far side
      return el.classList.contains('lstatbar') ? "Opponent's active Pokémon" : 'Your active Pokémon';
    }
    if (role === 'region' && el.classList.contains('ps-room')) {
      const id = el.id.startsWith('room-') ? el.id.slice(5) : el.id;
      const tab = document.querySelector(`.roomtab[href="/${CSS.escape(id)}"]`);
      const t = tab ? textOf(tab, 120) : '';
      return t || (id ? id : 'Home');
    }
    if (NAME_FROM_CONTENT.has(role) || isHoverable(el)) {
      const t = textOf(el, 300);
      if (t) return t;
    }
    const title = collapse(el.getAttribute('title'));
    if (title) return cut(title, 300);
    if (isHoverable(el)) return tooltipAnchorName(el);
    if (role === 'button' || role === 'link' || role === 'tab' || role === 'menuitem') return iconName(el);
    return '';
  };

  /** A name for an icon-only control (Showdown's close/minimize buttons, Font Awesome icons). */
  const iconName = (el: Element): string => {
    const cls = typeof el.className === 'string' ? el.className : '';
    if (/close/i.test(cls)) return 'Close';
    if (/minimi[sz]e/i.test(cls)) return 'Minimize';
    if (/maximi[sz]e/i.test(cls)) return 'Maximize';
    const icon = el.querySelector('i[class*="fa-"], span[class*="fa-"]');
    const m = icon ? /\bfa-(?!fw\b|lg\b|2x\b)([a-z0-9-]+)/.exec(icon.className) : null;
    if (m) return `${m[1]!.replace(/-/g, ' ')} icon`;
    const dom = el.getAttribute('name');
    return dom ? `(${dom})` : '';
  };

  const isReallyDisabled = (el: Element): boolean =>
    (el as HTMLButtonElement).disabled === true || el.getAttribute('aria-disabled') === 'true' || !!el.closest('fieldset[disabled]');
  const isDisabled = (el: Element): boolean => isReallyDisabled(el) || el.classList.contains('disabled');

  const controlKind = (el: Element): DescribeResult['control'] => {
    const tag = el.tagName;
    if (tag === 'SELECT') return 'select';
    if (tag === 'TEXTAREA') return 'text';
    if (tag === 'INPUT') {
      const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'file') return 'file';
      if (t === 'button' || t === 'submit' || t === 'reset' || t === 'image') return 'button';
      return 'text';
    }
    if ((el as HTMLElement).isContentEditable) return 'contenteditable';
    if (tag === 'BUTTON') return 'button';
    return 'other';
  };

  // ------------------------------------------------------------------ describe
  if (req.kind === 'describe') {
    let el: Element | null = null;
    if (req.ref) {
      const all = Array.from(document.querySelectorAll(`[${req.refAttr}="${CSS.escape(req.ref)}"]`));
      el = all.find(isRendered) ?? all[0] ?? null;
    } else if (req.x != null && req.y != null) {
      el = document.elementFromPoint(req.x, req.y);
    } else if (req.focus) {
      el = document.activeElement;
    }
    if (!el) return { found: false, visible: false, role: '', name: '', tag: '', title: '', disabled: false, dimmed: false, control: 'other', hoverable: false } satisfies DescribeResult;
    // describe the meaningful element: the closest interactive / hoverable ancestor of a point hit
    let target: Element = el;
    if (!req.ref && !req.focus) {
      for (let e: Element | null = el; e && e !== document.body; e = e.parentElement) {
        const r = roleOf(e);
        if (INTERACTIVE_ROLES.has(r) || isHoverable(e)) {
          target = e;
          break;
        }
      }
    }
    let role = roleOf(target) || (isHoverable(target) ? (collapse(target.textContent) ? 'generic' : 'img') : '');
    const titled = target.closest('[title]');
    const res: DescribeResult = {
      found: true,
      visible: isRendered(target),
      role: role || target.tagName.toLowerCase(),
      name: nameOf(target, role || 'generic') || cut(textOf(target, 120), 120),
      tag: target.tagName.toLowerCase(),
      title: titled ? collapse(titled.getAttribute('title')) : '',
      disabled: isReallyDisabled(target),
      dimmed: !isReallyDisabled(target) && isDisabled(target),
      control: controlKind(target),
      hoverable: isHoverable(target) || !!target.closest('.has-tooltip'),
    };
    if (target.tagName === 'SELECT') {
      res.options = Array.from((target as HTMLSelectElement).options).map((o) => ({ value: o.value, text: collapse(o.text) }));
    }
    return res;
  }

  // ------------------------------------------------------------------ tooltip
  if (req.kind === 'tooltip') {
    const w = document.getElementById('tooltipwrapper');
    if (!w || !isRendered(w)) return null;
    const inner = w.querySelector('.tooltipinner') ?? w;
    const t = blockText(inner, null);
    return t || null;
  }

  // ------------------------------------------------------------------ text
  if (req.kind === 'text') {
    const visibleAll = (sel: string): Element[] => {
      const found = Array.from(document.querySelectorAll(sel)).filter(isRendered);
      return found.filter((e) => !found.some((o) => o !== e && o.contains(e))); // outermost only
    };
    const rooms = visibleAll('.ps-room');
    const mains = rooms.length ? rooms : visibleAll('main, [role=main], article');
    const popups = visibleAll('body > .ps-popup, body > .ps-overlay > .ps-popup, [role=dialog], [role=alertdialog], dialog[open]').filter((p) => !mains.some((m) => m.contains(p)));
    const tipEl = document.getElementById('tooltipwrapper');
    const tip = tipEl && isRendered(tipEl) && collapse(tipEl.textContent) ? [tipEl] : [];
    const covered = new Set<Element>([...mains, ...popups, ...tip]);
    const sections: string[] = [];
    for (const m of mains) {
      const t = blockText(m, null);
      if (t) sections.push(t);
    }
    for (const p of popups) {
      const t = blockText(p, null);
      if (t) sections.push(`[Popup]\n${t}`);
    }
    for (const t of tip) {
      const s = blockText(t, null);
      if (s) sections.push(`[Tooltip]\n${s}`);
    }
    const rest = document.body ? blockText(document.body, covered) : '';
    if (rest) sections.push(rest);
    return sections.join('\n\n');
  }

  // ------------------------------------------------------------------ scroll probes
  if (req.kind === 'scroll-before' || req.kind === 'scroll-after') {
    const w = window as unknown as { __browserScrollProbe?: Element[] };
    if (req.kind === 'scroll-before') {
      const chain: Element[] = [];
      for (let e: Element | null = document.elementFromPoint(req.x, req.y); e; e = e.parentElement) {
        const st = getComputedStyle(e);
        const scrollY = /(auto|scroll|overlay)/.test(st.overflowY) && e.scrollHeight > e.clientHeight + 1;
        const scrollX = /(auto|scroll|overlay)/.test(st.overflowX) && e.scrollWidth > e.clientWidth + 1;
        if (scrollY || scrollX) chain.push(e);
      }
      const se = document.scrollingElement;
      if (se && !chain.includes(se)) chain.push(se);
      w.__browserScrollProbe = chain;
    }
    const chain = w.__browserScrollProbe ?? [];
    return chain.map((e) => [Math.round(e.scrollLeft), Math.round(e.scrollTop)]);
  }

  // ------------------------------------------------------------------ snapshot
  const items: TreeItem[] = [];
  let nextRef = Math.max(1, req.nextRef | 0, req.claim ? (refWin.__browserRefFloor ?? 0) | 0 : 0);
  let depthCut = false;
  let itemCut = false;
  const assigned = new Map<Element, string>();
  const usedRefs = new Set<string>();
  /** > 0 while walking inside a chat line written by a user. */
  let untrusted = 0;
  const interactiveMode = req.mode === 'interactive';
  const allMode = req.mode === 'all';
  const focused = document.activeElement;
  // Showdown renders six hover boxes over the battle scene even in singles; keep the b/c slots only
  // when more than one Pokémon per side is on the field.
  const statbars = Array.from(document.querySelectorAll('.battle .statbar')).filter(isRendered).length;

  const refFor = (el: Element): string => {
    const known = assigned.get(el);
    if (known) return known;
    let r = el.getAttribute(req.refAttr);
    if (!r || usedRefs.has(r) || !/^ref_\d+$/.test(r)) {
      r = `ref_${nextRef++}`;
      el.setAttribute(req.refAttr, r);
    }
    assigned.set(el, r);
    usedRefs.add(r);
    return r;
  };
  const push = (item: TreeItem): boolean => {
    if (items.length >= req.maxItems) {
      itemCut = true;
      return false;
    }
    items.push(item);
    return true;
  };

  let run = '';
  let runDepth = 0;
  let runOwner: Element | null = null;
  const flush = (): void => {
    if (!run) return;
    const t = collapse(run);
    run = '';
    if (!t || interactiveMode) return;
    const item: TreeItem = { d: runDepth, role: 'text', name: cut(t, 2000) };
    if (req.refText && runOwner) item.ref = refFor(runOwner);
    push(item);
  };
  const addText = (s: string, depth: number, owner: Element): void => {
    if (!run.trim()) {
      runDepth = depth;
      runOwner = owner;
    }
    run += s;
  };

  type Clip = { l: number; t: number; r: number; b: number };
  const viewport: Clip = { l: 0, t: 0, r: W, b: H };
  const overlaps = (r: DOMRect, c: Clip): boolean => r.right > c.l && r.left < c.r && r.bottom > c.t && r.top < c.b;

  const hints = (el: Element): string =>
    collapse(
      [el.getAttribute('name'), el.id, el.getAttribute('title'), el.getAttribute('placeholder'), el.getAttribute('value'), el.getAttribute('data-tooltip'), el.className && typeof el.className === 'string' ? el.className : '']
        .filter(Boolean)
        .join(' '),
    ).slice(0, 300);

  /**
   * @param textOk   direct text children may be added to the current text run
   * @param inLeaf   inside a leaf item (button, link, heading…): only interactive descendants are listed
   */
  const walkChildren = (parent: Element, depth: number, clip: Clip, textOk: boolean, inLeaf: boolean, parentCursor: string): void => {
    for (let n = parent.firstChild; n; n = n.nextSibling) {
      if (itemCut) return;
      if (n.nodeType === 3) {
        if (textOk && !inLeaf) addText((n as Text).data, depth, parent);
        continue;
      }
      if (n.nodeType === 1) walkEl(n as Element, depth, clip, inLeaf, parentCursor, false);
    }
  };

  const walkEl = (el: Element, depth: number, clip: Clip, inLeaf: boolean, parentCursor: string, isRoot: boolean): void => {
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return;
    if (el.getAttribute('aria-hidden') === 'true') return;
    const st = getComputedStyle(el);
    if (hiddenStyle(st)) return;
    if (tag === 'BR') {
      flush();
      return;
    }
    const display = st.display;
    const contents = display === 'contents';
    const rect = el.getBoundingClientRect();
    const hasBox = contents || rect.width > 0 || rect.height > 0;
    const inViewport = contents || (hasBox && overlaps(rect, clip));
    const inView = allMode ? hasBox : inViewport;
    const hoverable = isHoverable(el);
    if (hoverable && statbars <= 2 && /^p\d[bc]$/.test(el.getAttribute('data-id') ?? '') && el.parentElement?.classList.contains('tooltips')) return;
    const transparent = Number(st.opacity) === 0 && !hoverable;
    let childClip = clip;
    if (st.position === 'fixed') childClip = viewport;
    if (!contents && !allMode && (st.overflowX !== 'visible' || st.overflowY !== 'visible')) {
      childClip = { l: Math.max(childClip.l, rect.left), t: Math.max(childClip.t, rect.top), r: Math.min(childClip.r, rect.right), b: Math.min(childClip.b, rect.bottom) };
      if (childClip.r <= childClip.l || childClip.b <= childClip.t) return; // everything inside is clipped away
    }
    if (transparent) {
      // opacity:0 – nothing inside is seen; only hover boxes (handled above) count
      return;
    }

    const author = inLeaf ? null : chatTag(el);
    if (author !== null) {
      // a chat line written by a user: one text line tagged as untrusted; the links/buttons inside it
      // are listed under it with the flag "untrusted"
      flush();
      const listed = inView && !interactiveMode;
      if (listed) {
        if (depth >= req.maxDepth) {
          depthCut = true;
          return;
        }
        const item: TreeItem = { d: depth, role: 'text', name: cut(`${author} ${textOf(el, 1500)}`, 2000) };
        if (req.refText) item.ref = refFor(el);
        if (!push(item)) return;
      }
      untrusted++;
      try {
        walkChildren(el, listed ? depth + 1 : depth, childClip, false, true, st.cursor);
      } finally {
        untrusted--;
      }
      flush();
      return;
    }

    let role = roleOf(el);
    const cursor = st.cursor;
    if (tag === 'IMG' && role === 'img' && !hoverable && !isRoot && display.startsWith('inline') && cursor !== 'pointer') {
      // an inline picture with alt text reads as part of the sentence (gender icons, type icons)
      if (inView && !inLeaf) addText(` ${collapse(el.getAttribute('alt')) || collapse(el.getAttribute('aria-label')) || collapse(el.getAttribute('title'))} `, depth, el.parentElement ?? el);
      return;
    }
    const clickable =
      !role &&
      tag !== 'LABEL' &&
      !inLeaf &&
      (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && (el as HTMLElement).tabIndex >= 0) || (cursor === 'pointer' && parentCursor !== 'pointer'));
    let interactive = INTERACTIVE_ROLES.has(role) || hoverable || clickable;
    if (!role && interactive) role = collapse(el.textContent) ? 'generic' : 'img';
    if (!role && !interactive && el.hasAttribute('aria-label') && !el.firstElementChild && !collapse(el.textContent)) role = 'img';
    if (!role && isRoot) role = 'generic';

    const cell = display === 'table-cell';
    const block = !cell && !contents && !display.startsWith('inline');

    if (!role) {
      if (cell && run.trim()) run += ' | ';
      if (block) flush();
      // a <label> tied to a listed control already names it: don't repeat its text as a text line
      const namesControl = tag === 'LABEL' && !!labelTarget(el);
      walkChildren(el, depth, childClip, inView, inLeaf || namesControl, cursor);
      if (block) flush();
      return;
    }

    // a zero-size container (children absolutely positioned) cannot be judged by its own box: list it when
    // something inside it is listed
    const zeroBoxContainer = !hasBox && !contents && !interactive && !LEAF_ROLES.has(role) && !inLeaf && !interactiveMode;
    const emit = (inView || zeroBoxContainer) && (!interactiveMode || interactive) && (!inLeaf || interactive);
    if (!emit) {
      if (block) flush();
      walkChildren(el, depth, childClip, inView, inLeaf, cursor);
      if (block) flush();
      return;
    }
    if (depth >= req.maxDepth) {
      depthCut = true;
      return;
    }
    flush();
    const item: TreeItem = { d: depth, role, name: nameOf(el, role), ref: refFor(el) };
    const flags: string[] = [];
    if (el === focused && el !== document.body) flags.push('focused');
    if (interactive && isDisabled(el)) flags.push('disabled');
    if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
      const ac = el.getAttribute('aria-checked');
      const checked = tag === 'INPUT' ? (el as HTMLInputElement).checked : ac === 'true';
      flags.push(ac === 'mixed' || (el as HTMLInputElement).indeterminate ? 'mixed' : checked ? 'checked' : 'unchecked');
    }
    if ((role === 'tab' && el.classList.contains('cur')) || el.getAttribute('aria-selected') === 'true' || (tag === 'OPTION' && (el as HTMLOptionElement).selected)) flags.push('selected');
    const expanded = el.getAttribute('aria-expanded');
    if (expanded === 'true') flags.push('expanded');
    else if (expanded === 'false') flags.push('collapsed');
    if (el.getAttribute('aria-pressed') === 'true') flags.push('pressed');
    if (hoverable) flags.push('has-tooltip');
    if (untrusted > 0) flags.push('untrusted');
    if (flags.length) item.flags = flags;
    if (role === 'heading') {
      const m = /^H([1-6])$/.exec(tag);
      item.level = m ? Number(m[1]) : Number(el.getAttribute('aria-level')) || 2;
    }
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const inp = el as HTMLInputElement;
      const t = (inp.type || '').toLowerCase();
      if (t === 'password') item.value = inp.value ? `(${inp.value.length} characters hidden)` : '';
      else if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton' || role === 'slider' || role === 'combobox') item.value = cut(inp.value ?? '', 300);
      const ph = collapse(el.getAttribute('placeholder'));
      if (ph && ph !== item.name) item.placeholder = cut(ph, 120);
    } else if (tag === 'SELECT') {
      const sel = el as HTMLSelectElement;
      item.value = cut(collapse(sel.selectedOptions[0]?.text ?? ''), 200);
    } else if (role === 'textbox' && (el as HTMLElement).isContentEditable) {
      item.value = cut(collapse((el as HTMLElement).innerText), 300);
    }
    if (role === 'link') {
      const href = el.getAttribute('href');
      if (href && !/^javascript:/i.test(href)) item.href = cut(href, 200);
    }
    if (interactive) item.i = 1;
    if (allMode && inViewport) item.v = 1;
    if (req.hints) item.h = hints(el);
    if (!push(item)) return;
    const before = items.length;
    const leaf = inLeaf || LEAF_ROLES.has(role);
    walkChildren(el, depth + 1, childClip, inView, leaf, cursor);
    flush();
    if (zeroBoxContainer && !inView && items.length === before && items[items.length - 1] === item) items.pop();
  };

  let rootFound = true;
  let rootVisible = true;
  if (req.rootRef) {
    const all = Array.from(document.querySelectorAll(`[${req.refAttr}="${CSS.escape(req.rootRef)}"]`));
    const root = all.find(isRendered) ?? all[0];
    if (!root) {
      rootFound = false;
    } else {
      rootVisible = isRendered(root);
      if (rootVisible) walkEl(root, 0, allMode ? { l: -1e9, t: -1e9, r: 1e9, b: 1e9 } : viewport, false, '', true);
    }
  } else if (document.body) {
    walkChildren(document.body, 0, viewport, true, false, getComputedStyle(document.body).cursor);
  }
  flush();
  return { items, nextRef, depthCut, itemCut, rootFound, rootVisible } satisfies SnapshotResult;
}
/* eslint-enable */

// ---------------------------------------------------------------------------
// Pure Node helpers (unit-tested)
// ---------------------------------------------------------------------------

/** One read_page line: `button "Battle! Find a random opponent" [ref_12] disabled`. */
export function formatTreeItem(item: TreeItem, indent = true): string {
  let line = (indent ? '  '.repeat(Math.max(0, item.d)) : '') + item.role;
  if (item.name) line += ` ${JSON.stringify(item.name)}`;
  if (item.ref) line += ` [${item.ref}]`;
  for (const f of item.flags ?? []) line += ` ${f}`;
  if (item.level) line += ` level=${item.level}`;
  if (item.value !== undefined && item.value !== '') line += ` value=${JSON.stringify(item.value)}`;
  else if (item.value === '' && /^(textbox|searchbox|combobox|spinbutton)$/.test(item.role)) line += ' value=""';
  if (item.placeholder) line += ` placeholder=${JSON.stringify(item.placeholder)}`;
  if (item.href) line += ` href=${JSON.stringify(item.href)}`;
  return line;
}

export interface FormatTreeOptions {
  maxChars?: number;
  indent?: boolean;
  depthCut?: boolean;
  itemCut?: boolean;
  maxDepth?: number;
  /** Text when nothing is listed. */
  emptyText?: string;
}

/** Join read_page lines, capping the output (default 50,000 characters) with a note saying so. */
export function formatTree(items: TreeItem[], opts: FormatTreeOptions = {}): { text: string; capped: boolean } {
  const maxChars = opts.maxChars ?? READ_PAGE_MAX_CHARS;
  const lines: string[] = [];
  let used = 0;
  let capped = false;
  let shown = 0;
  for (const item of items) {
    const line = formatTreeItem(item, opts.indent ?? true);
    if (used + line.length + 1 > maxChars - 300) {
      capped = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
    shown++;
  }
  const notes: string[] = [];
  if (capped || opts.itemCut) {
    const more = items.length - shown;
    notes.push(
      `[Output capped at ${maxChars.toLocaleString('en-US')} characters${more > 0 ? `; ${more} more element(s) not shown` : ''}. Narrow the read with filter "interactive", a smaller depth, or the ref of a container.]`,
    );
  }
  if (opts.depthCut) notes.push(`[Elements deeper than depth ${opts.maxDepth ?? '?'} were omitted; raise depth or read a subtree with ref.]`);
  if (!lines.length) return { text: [opts.emptyText ?? '(no visible elements)', ...notes].join('\n'), capped };
  return { text: [...lines, ...notes].join('\n'), capped: capped || !!opts.itemCut };
}

/** Cap free text (get_page_text) with a note. */
export function capText(text: string, maxChars = READ_PAGE_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const note = `\n[Text capped at ${maxChars.toLocaleString('en-US')} characters of ${text.length.toLocaleString('en-US')}.]`;
  return text.slice(0, maxChars - note.length) + note;
}

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'for', 'on', 'in', 'with', 'and', 'or', 'that', 'this', 'which', 'me', 'my', 'please',
  'element', 'elements', 'is', 'it', 'at', 'where', 'find', 'any', 'all', 'some', 'thing', 'area', 'section', 'part',
]);

/** Query words that name a kind of element rather than its text. */
const ROLE_WORDS: Record<string, string[]> = {
  button: ['button'],
  buttons: ['button'],
  btn: ['button'],
  link: ['link'],
  links: ['link'],
  field: ['textbox', 'searchbox', 'combobox', 'spinbutton'],
  input: ['textbox', 'searchbox', 'combobox', 'spinbutton', 'checkbox', 'radio'],
  textbox: ['textbox', 'searchbox'],
  textarea: ['textbox'],
  box: ['textbox', 'searchbox', 'checkbox'],
  searchbox: ['searchbox', 'textbox'],
  checkbox: ['checkbox'],
  toggle: ['checkbox', 'switch', 'button'],
  radio: ['radio'],
  dropdown: ['combobox', 'listbox', 'button'],
  select: ['combobox', 'listbox', 'button'],
  // Showdown's pickers (format, team) are buttons that open a list
  picker: ['combobox', 'listbox', 'button'],
  chooser: ['combobox', 'listbox', 'button'],
  selector: ['combobox', 'listbox', 'button'],
  menu: ['menu', 'menuitem', 'combobox', 'button'],
  option: ['option', 'menuitem'],
  tab: ['tab'],
  tabs: ['tab'],
  heading: ['heading'],
  header: ['heading', 'banner'],
  title: ['heading'],
  image: ['img'],
  icon: ['img', 'button'],
  picture: ['img'],
  tooltip: ['tooltip'],
  dialog: ['dialog'],
  popup: ['dialog'],
  modal: ['dialog'],
  text: ['text'],
  message: ['text'],
};

/** Lower-case, strip accents ("Pokémon" → "pokemon") and punctuation. */
export function normalizeForSearch(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Score how well a read_page item matches a natural-language find() query (0 = no match). */
export function scoreFindItem(query: string, item: TreeItem): number {
  const words = normalizeForSearch(query)
    .replace(/\btext (box|field|input|area)\b/g, 'textbox')
    .replace(/\binput (box|field)\b/g, 'textbox')
    .replace(/\bcheck box\b/g, 'checkbox')
    .replace(/\bdrop down\b/g, 'dropdown')
    .split(' ')
    .filter(Boolean);
  const roleWanted = new Set<string>();
  const content: string[] = [];
  for (const w of words) {
    if (ROLE_WORDS[w]) ROLE_WORDS[w]!.forEach((r) => roleWanted.add(r));
    else if (!STOP_WORDS.has(w)) content.push(w);
  }
  const name = normalizeForSearch(item.name ?? '');
  const nameWords = name.split(' ').filter(Boolean);
  const extra = normalizeForSearch([item.value ?? '', item.href ?? '', item.h ?? ''].join(' '));
  const roleMatch = roleWanted.size > 0 && roleWanted.has(item.role);
  if (!content.length) {
    // query names only a kind of element ("search box", "buttons")
    if (!roleMatch) return 0;
    return 2 + (item.i ? 0.5 : 0) + (item.v ? 0.25 : 0);
  }
  let score = 0;
  let matched = 0;
  for (const w of content) {
    let s = 0;
    if (nameWords.includes(w)) s = 3;
    else if (nameWords.some((nw) => nw.startsWith(w) || (w.length >= 4 && w.startsWith(nw) && nw.length >= 3))) s = 2;
    else if (name.includes(w)) s = 1;
    else if (extra.split(' ').some((x) => x === w || x.startsWith(w))) s = 1;
    if (s) matched++;
    score += s;
  }
  if (!matched) return 0;
  if (matched === content.length) score += 2;
  const phrase = content.join(' ');
  if (content.length > 1 && name.includes(phrase)) score += 3;
  if (name.startsWith(content[0]!)) score += 1;
  if (name === phrase) score += 2;
  if (roleMatch) score += 2;
  else if (roleWanted.size > 0) score -= 1;
  if (item.i) score += 0.5;
  if (item.v) score += 0.25;
  if (item.role === 'text') score -= 0.5;
  return Math.max(score, 0.01);
}

/** Rank items for find(): best first, document order between equals; at most `limit`. */
export function rankFind(query: string, items: TreeItem[], limit = FIND_LIMIT): { matches: TreeItem[]; total: number } {
  const scored = items
    .map((item, index) => ({ item, index, score: item.ref ? scoreFindItem(query, item) : 0 }))
    .filter((s) => s.score > 0);
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  // drop weak partial matches when there are good ones ("name" inside "tournaments")
  const best = scored[0]?.score ?? 0;
  const strong = scored.filter((s) => s.score >= best * 0.35);
  scored.length = 0;
  scored.push(...strong);
  // one line per element: text runs can share their container's ref
  const seen = new Set<string>();
  const matches: TreeItem[] = [];
  for (const s of scored) {
    if (seen.has(s.item.ref!)) continue;
    seen.add(s.item.ref!);
    matches.push(s.item);
    if (matches.length >= limit) break;
  }
  return { matches, total: new Set(scored.map((s) => s.item.ref)).size };
}
