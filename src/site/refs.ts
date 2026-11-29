/**
 * Element references: every interactive element we show to the LLM gets a short,
 * stable handle ("e12") stored on the element as `data-shoggoth-ref`. Actions
 * then address elements by that handle, the way a human points at a button.
 */
import type { Locator, Page } from 'playwright';
import type { InteractiveElement } from '../types.js';

export const REF_ATTR = 'data-shoggoth-ref';

export function refSelector(ref: string): string {
  if (!/^e\d+$/.test(ref)) throw new Error(`Invalid element ref "${ref}" (expected something like "e12")`);
  return `[${REF_ATTR}="${ref}"]`;
}

export function refLocator(page: Page, ref: string): Locator {
  return page.locator(refSelector(ref));
}

export interface CollectOptions {
  /** CSS selector limiting the search (default: whole document). */
  root?: string;
  /** Max number of elements returned (default 150). */
  limit?: number;
  /** Also include hoverable tooltip anchors (team icons, active Pokémon) as role "other". Default true. */
  includeTooltipAnchors?: boolean;
}

/**
 * Collect visible interactive elements (assigning refs as needed). Elements in
 * hidden rooms / display:none containers are skipped.
 */
export async function collectElements(page: Page, opts: CollectOptions = {}): Promise<InteractiveElement[]> {
  return page.evaluate(
    ({ root, limit, includeTooltipAnchors, attr }) => {
      const w = window as unknown as { __shoggothRefCounter?: number };
      w.__shoggothRefCounter ??= 0;
      const scope: ParentNode = (root ? document.querySelector(root) : document) ?? document;
      const sel = [
        'button',
        'a[href]',
        'input:not([type=hidden])',
        'select',
        'textarea',
        '[role=button]',
        '[role=tab]',
        ...(includeTooltipAnchors ? ['.has-tooltip'] : []),
      ].join(',');
      const collapse = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
      const visible = (el: Element) => {
        const he = el as HTMLElement;
        if (!he.getClientRects().length) return false;
        const style = getComputedStyle(he);
        if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) {
          // tooltip anchors in the battle scene are transparent boxes but still hoverable
          if (!he.classList.contains('has-tooltip')) return false;
        }
        if (he.closest('[aria-hidden=true]')) return false;
        const r = he.getBoundingClientRect();
        // Showdown's autoresize keeps an off-screen clone of every chat box at left:-9999px
        if (r.right < 0 || r.bottom < 0) return false;
        return r.width > 0 && r.height > 0;
      };
      const regionOf = (el: Element): string => {
        if (el.closest('body > .ps-popup, body > .ps-overlay > .ps-popup')) return 'popup';
        if (el.closest('.battle-controls')) return 'battle-controls';
        if (el.closest('.battle')) return 'battle-field';
        if (el.closest('.battle-log')) return 'battle-log';
        if (el.closest('.pm-window')) return 'pm';
        if (el.closest('.tabbar, #header, .header, .userbar')) return 'topbar';
        if (el.closest('.mainmenu, .menugroup, .leftmenu, .mainmenuwrapper')) return 'mainmenu';
        if (el.closest('.teambuilder, .teamwrapper, .teamedit')) return 'teambuilder';
        if (el.closest('.ladder')) return 'ladder';
        if (el.closest('.chat-log, .chatbox, .chat-log-add')) return 'chat';
        return 'room';
      };
      const roleOf = (el: Element): string => {
        const tag = el.tagName.toLowerCase();
        const type = (el as HTMLInputElement).type;
        if (el.classList.contains('roomtab')) return 'tab';
        if (tag === 'button' || el.getAttribute('role') === 'button') return 'button';
        if (tag === 'a') return 'link';
        if (tag === 'select') return 'select';
        if (tag === 'textarea') return 'textbox';
        if (tag === 'input') {
          if (type === 'checkbox') return 'checkbox';
          if (type === 'radio') return 'radio';
          if (type === 'submit' || type === 'button') return 'button';
          return 'textbox';
        }
        if (el.getAttribute('role') === 'tab') return 'tab';
        return 'other';
      };
      const labelOf = (el: Element): string => {
        const he = el as HTMLElement;
        const aria = el.getAttribute('aria-label');
        const title = el.getAttribute('title');
        const placeholder = el.getAttribute('placeholder');
        const text = collapse(he.innerText || he.textContent);
        if (el.tagName === 'INPUT') {
          const lab = el.closest('label');
          const labText = collapse(lab?.innerText);
          if (labText) return labText;
          return collapse(placeholder || aria || title || (el as HTMLInputElement).name);
        }
        if (el.classList.contains('has-tooltip') && !text) {
          return collapse(aria || title || el.getAttribute('data-tooltip'));
        }
        return collapse(text || aria || title || placeholder);
      };
      const out: Array<Record<string, unknown>> = [];
      for (const el of Array.from(scope.querySelectorAll(sel))) {
        if (out.length >= limit) break;
        if (!visible(el)) continue;
        // skip elements inside hidden rooms
        const room = el.closest('.ps-room') as HTMLElement | null;
        if (room && getComputedStyle(room).display === 'none') continue;
        let ref = el.getAttribute(attr);
        if (!ref) {
          ref = `e${++w.__shoggothRefCounter}`;
          el.setAttribute(attr, ref);
        }
        const input = el as HTMLInputElement;
        const role = roleOf(el);
        const item: Record<string, unknown> = {
          ref,
          role,
          label: labelOf(el).slice(0, 160),
          region: regionOf(el),
        };
        const name = el.getAttribute('name');
        if (name) item.name = name;
        if (role === 'textbox' || role === 'select') item.value = collapse(input.value).slice(0, 200);
        else if (el.getAttribute('value')) item.value = collapse(el.getAttribute('value')).slice(0, 100);
        if (role === 'checkbox' || role === 'radio') item.checked = input.checked;
        if (input.disabled || el.classList.contains('disabled') || el.getAttribute('aria-disabled') === 'true') item.disabled = true;
        const roomId = room?.id?.startsWith('room-') ? room.id.slice(5) : undefined;
        if (roomId) item.roomId = roomId;
        out.push(item);
      }
      return out;
    },
    { root: opts.root ?? null, limit: opts.limit ?? 150, includeTooltipAnchors: opts.includeTooltipAnchors ?? true, attr: REF_ATTR },
  ) as unknown as Promise<InteractiveElement[]>;
}

/** One line per element, e.g. `[e12] button "Thunderbolt Electric 15/15" (chooseMove)`. */
export function formatElements(elements: InteractiveElement[]): string {
  return elements
    .map((e) => {
      const bits = [`[${e.ref}]`, e.role, JSON.stringify(e.label || '')];
      if (e.name) bits.push(`name=${e.name}`);
      if (e.value) bits.push(`value=${JSON.stringify(e.value)}`);
      if (e.checked !== undefined) bits.push(e.checked ? 'checked' : 'unchecked');
      if (e.disabled) bits.push('disabled');
      return bits.join(' ');
    })
    .join('\n');
}
