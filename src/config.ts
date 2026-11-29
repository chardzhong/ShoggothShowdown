/** URLs of the official Pokémon Showdown sites. */
export const SITE = {
  /** The web client humans play on. */
  client: 'https://play.pokemonshowdown.com/',
  /** Ladder / user pages (JSON endpoints: /ladder/<format>.json, /users/<id>.json). */
  main: 'https://pokemonshowdown.com',
  /** Replays (JSON endpoints: /search.json?user=..&format=.., /<id>.json, /<id>.log). */
  replays: 'https://replay.pokemonshowdown.com',
  /** Pokédex. */
  dex: 'https://dex.pokemonshowdown.com',
} as const;

export const DEFAULT_FORMAT = 'gen9randombattle';

/**
 * The client's own popups: Popup.show appends them to <body> (modal ones inside a .ps-overlay).
 * A ".ps-popup" anywhere else is someone's room HTML (anyone who may post HTML can style a box
 * that way), so it is never read, closed, filled in or clicked as a popup.
 */
export const CLIENT_POPUPS = 'body > .ps-popup, body > .ps-overlay > .ps-popup';
/** CLIENT_POPUPS as one compound selector, to prefix descendant selectors (`${POPUP} button[name=close]`). */
export const POPUP = `:is(${CLIENT_POPUPS})`;

export const DEFAULT_MODEL = 'claude-opus-5-5';

/** Analytics / ad hosts aborted by default (they are noise for an agent and often blocked by proxies). */
export const BLOCKED_REQUEST_PATTERN = /(google-analytics\.com|googletagmanager\.com|doubleclick\.net|intergient\.com|vntsm\.com|adnxs\.com|amazon-adsystem\.com|quantserve\.com|cloudflareinsights\.com)/;

/** Proxy from the environment, if any (HTTPS_PROXY / https_proxy). */
export function proxyFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.HTTPS_PROXY || env.https_proxy || undefined;
}

export function toID(text: unknown): string {
  return String(text ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Human-facing URL for a room on a given client URL. */
export function roomUrl(clientUrl: string, roomId: string): string {
  return `${clientUrl.replace(/\/+$/, '')}/${roomId}`;
}
