/**
 * Shared contracts for ShoggothShowdown.
 *
 * ShoggothShowdown lets an LLM play Pokémon Showdown through the real web client at
 * https://play.pokemonshowdown.com, the way a human does: it *reads the page*
 * (DOM text, hover tooltips, screenshots, the site's own data) and *acts* by
 * clicking, typing, hovering and pressing keys in the browser.
 *
 * Keep this file free of runtime imports from other src/ modules.
 */

export interface Logger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

// ---------------------------------------------------------------------------
// Opening the site
// ---------------------------------------------------------------------------

/** Points the real web client at a different game server (e.g. a local test server). */
export interface ServerOverride {
  /** Use 'localhost' for local servers: the client then opens a direct WebSocket. */
  host: string;
  port: number;
  https?: boolean;
  id?: string;
}

export interface SiteOptions {
  /** Web client URL. Default: https://play.pokemonshowdown.com/ */
  clientUrl?: string;
  /** Rewrite the client's config.js so it connects to this server instead of the official one. */
  serverOverride?: ServerOverride;
  /** Default true. Set false to watch the browser. */
  headless?: boolean;
  /** HTTP(S) proxy for the browser. Default: $HTTPS_PROXY / $https_proxy if set; null disables. */
  proxy?: string | null;
  /** Slow every browser action down by this many ms (debugging / "human-like" pacing). */
  slowMo?: number;
  viewport?: { width: number; height: number };
  /** Abort analytics/ad requests (default true). */
  blockAds?: boolean;
  /** Turn off battle animations through the client's own options (default true). */
  disableAnimations?: boolean;
  /** Path to a Chromium binary (default: Playwright's; env SHOGGOTH_CHROMIUM). */
  executablePath?: string;
  /** Max ms to wait for the client to connect to the game server (default 45s). */
  connectTimeoutMs?: number;
  logger?: Logger;
}

// ---------------------------------------------------------------------------
// Observations – what a human sees on the page
// ---------------------------------------------------------------------------

/** An element on the page a human could interact with, addressable by `ref`. */
export interface InteractiveElement {
  /** Stable handle like "e12" (stored in the DOM as data-shoggoth-ref). */
  ref: string;
  role: 'button' | 'link' | 'textbox' | 'checkbox' | 'radio' | 'select' | 'tab' | 'other';
  /** Visible label / text / placeholder / aria-label, whitespace-collapsed. */
  label: string;
  /** Showdown's `name` attribute (e.g. chooseMove, chooseSwitch, login) when present. */
  name?: string;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  /** Coarse page region: topbar, mainmenu, popup, battle-controls, battle-field, chat, pm, teambuilder, ladder, room. */
  region: string;
  /** Room the element belongs to, when it is inside a room. */
  roomId?: string;
}

export interface RoomTab {
  id: string;
  title: string;
  type: 'home' | 'battle' | 'chat' | 'pm' | 'other';
  active: boolean;
  notifying: boolean;
}

export interface PopupObservation {
  text: string;
  elements: InteractiveElement[];
}

export interface ChallengeObservation {
  /** Incoming: who challenged us. Outgoing: who we challenged. */
  user: string;
  format: string;
  direction: 'incoming' | 'outgoing';
  acceptRef?: string;
  rejectRef?: string;
  cancelRef?: string;
}

export interface SiteObservation {
  url: string;
  connected: boolean;
  user: { name: string; named: boolean };
  rooms: RoomTab[];
  currentRoomId: string;
  popups: PopupObservation[];
  challenges: ChallengeObservation[];
  /** Ladder search state shown on the main menu. */
  search: { searching: boolean; formats: string[] };
  /** Interactive elements on the visible part of the page (capped; most relevant first). */
  elements: InteractiveElement[];
  /** A compact plain-text rendering of what is visible in the current room. */
  visibleText: string;
}

export interface ActivePokemonView {
  /** Name as displayed (nickname or species). */
  name: string;
  level?: number;
  gender?: 'M' | 'F';
  hpPercent?: number;
  /** Exact HP "231/231" when visible (own Pokémon). */
  hpText?: string;
  status?: string;
  /** Boosts and volatile badges shown under the HP bar, e.g. ["+1 Atk", "Confused", "Slow Start"]. */
  effects: string[];
}

export interface TeamIconView {
  /** Species, or "Not revealed". */
  name: string;
  state: 'active' | 'fainted' | 'healthy' | 'unrevealed' | 'unknown';
  hpPercent?: number;
  status?: string;
}

export interface SideView {
  player: string;
  active: Array<ActivePokemonView | null>;
  team: TeamIconView[];
  /** Hazards, screens, etc. (from the field tooltip / log). */
  sideConditions: string[];
}

export interface MoveButtonView {
  ref: string;
  name: string;
  type?: string;
  /** "PP 15/16" */
  pp?: string;
  disabled: boolean;
  /** Extra info pulled from the button tooltip when requested. */
  details?: string;
}

export interface SwitchButtonView {
  ref: string;
  name: string;
  hpPercent?: number;
  status?: string;
  disabled: boolean;
  fainted: boolean;
  active: boolean;
  details?: string;
}

export interface GimmickToggleView {
  ref: string;
  kind: 'terastallize' | 'mega' | 'dynamax' | 'zmove' | 'ultraburst' | 'other';
  label: string;
  checked: boolean;
}

export type ControlsState =
  | 'move' // choose a move (and maybe switch)
  | 'switch' // must choose a switch (forced)
  | 'team-preview'
  | 'waiting' // choice sent, waiting for opponent
  | 'animating' // turn is still playing back
  | 'ended'
  | 'spectating'
  | 'unknown';

export interface BattleControlsView {
  state: ControlsState;
  /** e.g. "What will Bellibolt do?" */
  prompt?: string;
  moves: MoveButtonView[];
  switches: SwitchButtonView[];
  gimmicks: GimmickToggleView[];
  /** Doubles target buttons, when shown. */
  targets: Array<{ ref: string; label: string; disabled: boolean }>;
  /** Everything else clickable in the controls (Cancel, Timer, Skip turn, Instant replay, ...). */
  other: InteractiveElement[];
  /** Text such as "Bellibolt will use Slack Off. Waiting for opponent..." */
  statusText?: string;
}

export interface BattleObservation {
  roomId: string;
  /** Human URL, e.g. https://play.pokemonshowdown.com/battle-gen9randombattle-123 */
  url: string;
  title: string;
  format: string;
  turn: number;
  you: SideView;
  opponent: SideView;
  field: { weather?: string; terrain?: string; conditions: string[] };
  controls: BattleControlsView;
  timer: { on: boolean; text?: string; secondsLeft?: number };
  /** Battle-log lines (plain text) after `logCursor` of the previous observation. */
  newLog: string[];
  /** Pass back to get only newer lines next time. */
  logCursor: number;
  ended: { winner?: string; youWon: boolean; tie: boolean } | null;
}

// ---------------------------------------------------------------------------
// Tools – the action/observation surface given to LLMs (Claude agent & MCP)
// ---------------------------------------------------------------------------

export interface ToolImage {
  mediaType: 'image/png' | 'image/jpeg';
  /** base64 without data: prefix */
  data: string;
}

export interface ToolResult {
  text: string;
  image?: ToolImage;
  isError?: boolean;
}
