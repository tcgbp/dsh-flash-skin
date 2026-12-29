import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ChangeEvent as ReactChangeEvent } from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-model-selection/client";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import {
  IconChevronDownOutlineRegular,
} from "@deepseek-ai/dsh-client-ui-primitives";
import styles from "./skin.css";
import { createPortraitLoader } from "./portrait-loader";
import type { PortraitMedia, PortraitMediaKind, PortraitSource } from "./portrait-loader";
import {
  COMPACTION_DROP_RATIO,
  COMPACTION_SCORE_BONUS,
  DEFAULT_COMPOSITE_WEIGHTS,
  DEFAULT_SPEED_TUNING,
  MAX_LEVEL,
  clampLevel,
  clampLevelContinuous,
  compositeLevel,
  contextCompactionFactor,
  contextPressureFactor,
  contextSkillFactor,
  dividerStepFor,
  dividerAxisMax,
  frameIndexForLevel,
  frameIndexForContinuousLevel,
  frameIndexForScore,
  freshnessDecay,
  levelForEffort,
  nextDividerLevel,
  normalizeWeights,
  paletteForLevel,
  PORTRAIT_IMPORT_MIN_IMAGES,
  reasoningEffortFactor,
  remapSideLevel,
  selectedEffortIndex,
  SKILL_SCORE_BONUS,
  stagedFrames,
  tokenSpeedFactor,
  usageFactor,
  type CompositeWeights,
  type EffortLike,
  type Palette,
  type PortraitImportMeta,
  type PortraitGroupManifestSource,
  type SpeedTuning,
  buildPortraitManifest,
  buildShareText,
  parseShareText,
  mergeLikeCount,
  type CommunityEntry,
  parseImportMetaText,
} from "./logic";
import { zipSync, strToU8, unzipSync, gunzipSync } from "./vendor/fflate";

const PACKAGE_ID = "dsh-flash-skin";
const LOCALE_NAMESPACE = "flash.skin";
const CONFIG_NAMESPACE = "flash-skin";
const LEVEL_KEY = "dsh-flash-skin.level";
const SET_KEY = "dsh-flash-skin.set";
// Secondary (left) portrait set id for dual mode; only consumed while dual is ON.
const LEFT_SET_KEY = "dsh-flash-skin.left-set";
// Dual left+right portrait mode on/off ("1"/"0").
const DUAL_KEY = "dsh-flash-skin.dual";
// Portrait horizontal flip mode: "right" (mirror the main image), "left"
// (mirror the secondary image), "both" (mirror both sides) or "off" (none).
const FLIP_KEY = "dsh-flash-skin.flip";
// Automatic full-bleed: when the PRIMARY (right) frame's rendered media is
// landscape (width/height ratio >= this floor) it stretches to cover the whole
// viewport instead of the compact 42vw chip; portrait/vertical media stays at
// the normal 42vw size. Decided in JS from the loaded media's intrinsic size
// (img.naturalWidth/videoWidth) and surfaced on the backdrop root as
// `data-full-bleed="on"/"off"`; skin.css applies the cover layout under the
// single-main-image layout gate (data-flash-layout="left").
const FULL_BLEED_MIN_RATIO = 1.2;
const DRIVER_KEY = "dsh-flash-skin.driver";
// Blend strength (%) of the translucent background chip behind chat text.
// Persisted so the readability scrim keeps a user-tuned opacity across reloads,
// consumed by skin.css via `--flash-text-bg-strength` on <body>.
const TEXT_BG_KEY = "dsh-flash-skin.text-bg-strength";
const WEIGHTS_KEY = "dsh-flash-skin.weights";

// Slideshow driver persistence: JSON `{ ms: number, playing: boolean }` in a
// single key. `ms` is the per-frame dwell time in milliseconds, `playing` the
// play/pause state, so a user's dwell and pause carry across reloads. Guards
// against corrupt / unknown persisted values.
const SLIDESHOW_KEY = "dsh-flash-skin.slideshow";
const SLIDESHOW_MIN_MS = 500;
const SLIDESHOW_MAX_MS = 8000;
const SLIDESHOW_STEP_MS = 500;
const DEFAULT_SLIDESHOW_MS = 2000;
interface SlideshowPrefs {
  ms: number;
  playing: boolean;
  /** Randomize the swap order — each switch jumps to a different random frame
   *  instead of stepping through the sequence in order. */
  shuffle?: boolean;
}
const DEFAULT_SLIDESHOW_PREFS: SlideshowPrefs = { ms: DEFAULT_SLIDESHOW_MS, playing: true };
function clampMs(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SLIDESHOW_MS;
  return Math.min(SLIDESHOW_MAX_MS, Math.max(SLIDESHOW_MIN_MS, Math.round(value / SLIDESHOW_STEP_MS) * SLIDESHOW_STEP_MS));
}
function restoreSlideshowPrefs(): SlideshowPrefs {
  try {
    const raw = localStorage.getItem(SLIDESHOW_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SlideshowPrefs>;
      return {
        ms: clampMs(typeof parsed.ms === "number" ? parsed.ms : NaN),
        playing: parsed.playing === true,
        shuffle: parsed.shuffle === true,
      };
    }
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_SLIDESHOW_PREFS;
}

// Slideshow shuffle helper: return a random axis position in 0..max that is
// different from `current`, so consecutive frames never repeat. `max` is the
// group's dynamic axis max (shared by every consumer). Degenerate inputs fall
// back to 0, and a single-position axis (max <= 1) has nothing to switch to.
function randomOtherLevel(current: number, max: number): number {
  if (!Number.isFinite(max) || max <= 1) return 0;
  const slot = Math.floor(Math.random() * max); // 0..max-1
  return slot >= current ? slot + 1 : slot;
}

// Weight-formula display mode for the composite input-row gauge ("full" = the
// per-dimension term breakdown 用量×因子, "compact" = weighted sum + frame only,
// "hidden" = no formula chip at all — just the gauge). Persisted alongside the
// weights in WEIGHTS_KEY so the detail config card and the input row stay in
// step. `normalizeFormulaMode` guards against corrupt / unknown persisted values.
type FormulaMode = "full" | "compact" | "hidden";
const DEFAULT_FORMULA_MODE: FormulaMode = "full";
function normalizeFormulaMode(value: unknown): FormulaMode {
  return value === "compact" || value === "hidden" ? value : DEFAULT_FORMULA_MODE;
}

// Default and allowed range for the text-background blend strength (%).
// MIN is 0 so the chip opacity can be fully removed; MAX 100 is fully opaque.
const DEFAULT_TEXT_BG_STRENGTH = 80;
const TEXT_BG_MIN = 0;
const TEXT_BG_MAX = 100;

// Displayed size (%) of the backdrop portrait, alongside the blend-strength
// control. Persisted across reloads, consumed by skin.css via
// `--flash-portrait-size` on <body> (factor form: 100% = 1.0).
const PORTRAIT_SIZE_KEY = "dsh-flash-skin.portrait-size";
const DEFAULT_PORTRAIT_SIZE = 100;
const PORTRAIT_SIZE_MIN = 60;
const PORTRAIT_SIZE_MAX = 150;

// Readability scrim (中央对话区压暗层) strength (%). Persisted and consumed by
// skin.css via the `--flash-scrim-strength` custom property (see applyScrim);
// strength 0 is fully transparent — i.e. off — so there is no separate toggle.
const SCRIM_STRENGTH_KEY = "dsh-flash-skin.scrim-strength";
const DEFAULT_SCRIM_STRENGTH = 100;
const SCRIM_STRENGTH_MIN = 0;
const SCRIM_STRENGTH_MAX = 100;

// Community "like" thumbs-up icon. Uses an SVG so it inherits currentColor
// (the amber liked / tertiary unliked styling from skin.css), unlike emoji
// which render in their own palette. Filled for the liked state, outlined
// otherwise, mirroring the former heart glyph pair.
function ThumbsUp({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
      style={{ verticalAlign: "-2px", marginRight: 4 }}
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
    </svg>
  );
}

// Community "dislike" thumbs-down icon, mirroring ThumbsUp for the 点踩 action.
// Inverted (filled/outlined) state marks the local disliked state; its count
// comes from the community feedback table (per-peer "unlike" rows), merged with
// the local disliked flag — fully separate from the like count.
function ThumbsDown({ filled }: { filled: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      aria-hidden="true"
      style={{ verticalAlign: "-2px", marginRight: 4, transform: "scaleY(-1)" }}
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M14 9V5a3 3 0 0 0-3-3l-4 9v11h11.28a2 2 0 0 0 2-1.7l1.38-9a2 2 0 0 0-2-2.3zM7 22H4a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h3" />
    </svg>
  );
}

// Desktop-host detection. The desktop version is a real Electron app (its
// resources ship as app.asar + Electron PE/runtime DLLs), while the web GUI
// runs in a normal browser. Signals, most reliable first:
//   1) a host-owned desktop stamp on <body>/<html> if that build provides one
//      (data-dsh-desktop-mode = "compatibility" | "extended");
//   2) navigator.userAgent claiming Electron — universal, needs no host
//      internals and nothing from dsh-flash.
// Read at call time so late-stamped bodies (host sets it during startup) are
// still caught.
const desktopMode = () => {
  try {
    if (typeof document !== "undefined") {
      const stamp =
        document.body?.getAttribute("data-dsh-desktop-mode") ||
        document.documentElement?.getAttribute("data-dsh-desktop-mode") ||
        "";
      if (stamp) return stamp;
    }
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return /Electron/i.test(ua) ? "electron" : "";
  } catch {
    return "";
  }
};

// Host attachments route (exact path for POST upload, prefix for GET serve).
const ATTACHMENT_PATH = `/plugins/${PACKAGE_ID}/attachment`;
// Ambient-video route: local videos are persisted through the host's
// verbatim-file channel (saveFileStream) and served back as Range-able video.
const VIDEO_PATH = `/plugins/${PACKAGE_ID}/video`;
// Network-import route: a server-side proxy for pasting any http(s) archive URL.
const REMOTE_ARCHIVE_PATH = `/plugins/${PACKAGE_ID}/archive`;
// Social channels (C1 text share + C2 community directory/likes). These exact
// routes mirror src/likes.js and src/community.js path exports.
const LIKE_PATH = `/plugins/${PACKAGE_ID}/like`;
const LIKES_PATH = `/plugins/${PACKAGE_ID}/likes`;
const DISLIKE_PATH = `/plugins/${PACKAGE_ID}/dislike`;
const DISLIKES_PATH = `/plugins/${PACKAGE_ID}/dislikes`;
const COMMUNITY_PATH = `/plugins/${PACKAGE_ID}/community`;
const COMMUNITY_SUBMIT_PATH = `/plugins/${PACKAGE_ID}/community/submit`;
const COMMUNITY_IMPORT_PATH = `/plugins/${PACKAGE_ID}/community/import`;
const COMMUNITY_FEEDBACK_PATH = `/plugins/${PACKAGE_ID}/community/feedback`;
// Max length of the optional self-declared author (mirrors server-side cap).
const COMMUNITY_AUTHOR_MAX = 40;
// Max length of the optional community Set ID field (mirrors the server-side
// COMMUNITY_SET_ID_MAX in community.js). The manual field is optional; when
// blank the community group name is auto-derived from the archive URL hostname.
const COMMUNITY_SET_ID_MAX = 64;

/**
 * Normalize a freely-entered community Set ID into a safe `[a-z0-9-]` token,
 * mirroring the server's normalizeCommunitySetId. Returns "" when the input
 * collapses to nothing; the caller keeps the auto-generated slug in that case.
 */
function normalizeCommunitySetIdClient(raw: string): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}
// Per-device like bookkeeping, keyed by group id ({ [groupId]: boolean }). Not
// part of the persisted config document, so liking never dirties the patch.
const FLASH_SKIN_LIKED_KEY = "flash-skin:liked-by-id";
const FLASH_SKIN_DISLIKED_KEY = "flash-skin:disliked-by-id";
// Image extensions an archive URL/name may end with to be accepted as importable.
const ARCHIVE_EXT_RE = /\.(zip|tar|tgz|gz|gzip)$/i;
// How many extracted images the client sends per upload POST. Must stay within
// the host attachment store's per-message limit; the rest go in extra requests.
const MAX_UPLOAD_IMAGES_PER_BATCH = 16;
// Archive entries carry no decoded type, so the media type is derived from the
// file extension and must match the actual bytes (the host store verifies).
const MEDIA_TYPE_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  // Ambient background videos: mp4/webm only (widely decodable). Other video
  // containers (mov/ogg) are intentionally unsupported.
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

// Like bookkeeping: persisted per device under FLASH_SKIN_LIKED_KEY (group id →
// boolean). Pure/localStorage guarded so a missing or full store degrades to a
// session-only in-memory ledger instead of throwing.
function readLikedStore(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(FLASH_SKIN_LIKED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeLikedStore(next: Record<string, boolean>): Record<string, boolean> {
  try {
    localStorage.setItem(FLASH_SKIN_LIKED_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可用时仅本次会话生效。
  }
  return next;
}

// Dislike bookkeeping: the mirror of the like store, persisted per device under
// FLASH_SKIN_DISLIKED_KEY (group id → boolean) with the same guarded semantics.
function readDislikedStore(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(FLASH_SKIN_DISLIKED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "boolean") out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeDislikedStore(next: Record<string, boolean>): Record<string, boolean> {
  try {
    localStorage.setItem(FLASH_SKIN_DISLIKED_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可用时仅本次会话生效。
  }
  return next;
}

// Per-session composite-score hold: remember the last *real* weighted score a
// session produced so switching back to a stopped/idle session restores that
// session's own actual score instead of collapsing to 0 (frame 0, the first
// image). Keyed by session id → 0..1 score; negative/zero/NaN entries are
// dropped so only meaningful scores are retained.
const COMPOSITE_SCORE_KEY = "flash-skin:composite-score-by-session";

function readCompositeScoreStore(): Record<string, number> {
  try {
    const raw = localStorage.getItem(COMPOSITE_SCORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

function writeCompositeScoreStore(next: Record<string, number>): Record<string, number> {
  try {
    localStorage.setItem(COMPOSITE_SCORE_KEY, JSON.stringify(next));
  } catch {
    // localStorage 不可用时仅本次会话生效。
  }
  return next;
}

// Clipboard copy with a legacy textarea fallback for browsers that gate
// navigator.clipboard behind a secure-context / permission requirement.
async function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through to the textarea trick */
    }
  }
  return fallbackCopyText(text);
}

function fallbackCopyText(text: string): boolean {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-9999px";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

// The three original built-in sets (storm/blaze/frost, later renamed to
// liangsheng/liangshen/liangzu) were archived out of the plugin: their art now
// ships as importable example zip archives, so there are no on-disk anchors.
// Old persisted values (localStorage SET_KEY and saved portraitGroups group
// ids) still carry those ids, so keep a mapping and fold them into the single
// default set whenever one is read back.
const LEGACY_SET_IDS: Record<string, string> = {
  storm: "default",
  blaze: "default",
  frost: "default",
  liangsheng: "default",
  liangshen: "default",
  liangzu: "default",
};

function normalizeSetId(id: string | null | undefined): string | undefined {
  if (!id) return undefined;
  const mapped = LEGACY_SET_IDS[id];
  return mapped !== undefined ? mapped : id;
}

/**
 * Derive a unique, safe community-set id from a freely-entered archive URL.
 * The community directory keys each share by `setId`; because a share is any
 * URL the user hosts (unconnected to a local group), we build the key from the
 * URL's hostname plus a short random suffix so it is readable yet collision-free
 * (the server also runs its own normalizeCommunitySetId on top of this).
 */
function buildCommunitySetId(url: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    host = "";
  }
  const base = host.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "").toLowerCase() || "share";
  const rand = Math.random().toString(36).slice(2, 7);
  return `${base.slice(0, 24)}-${rand}`;
}

// Resolve a portrait set's display name against the active locale at render
// time. The zh/en values are user-editable CONFIG values (group.zh / group.en,
// with `name` kept as the pre-bilingual fallback), NOT dynamic locale-registry
// keys: the host requires bilingual, balanced dictionaries at registration
// time, so editable names must be looked up here instead of through the locale
// binding. The settings-row selector shows the Chinese name in the Chinese UI
// and the English name in the English UI; any locale that is not English
// (including custom language packs) reads the Chinese name first. Built-in ids
// resolve to the single default-set identity when the persisted config predates
// the bilingual names (older configs only stored `name`), so a display name
// never disappears merely because a stale config lacks it.
function defaultSetIdentity(id: string | undefined): DefaultPortraitSet | undefined {
  return id === DEFAULT_PORTRAIT_SET.id ? DEFAULT_PORTRAIT_SET : undefined;
}

function setDisplayName(set: { id?: string; name?: string; zh?: string; en?: string }, active: string): string {
  const def = defaultSetIdentity(set.id);
  const english = active.slice(0, 2).toLowerCase() === "en";
  const zh = (set.zh ?? def?.zh ?? "").trim();
  const en = (set.en ?? def?.en ?? "").trim();
  if (english) return en || zh || set.name || "";
  return zh || en || set.name || "";
}

// Resolve the full ordered frame list for a portrait set, for the general
// settings preview strip. Configured groups expose their whole image list,
// staged across the shared dynamic level axis by the count-driven
// stagedFrames() helper. Returns [] when the set has nothing to show yet (e.g.
// a brand-new image-less group, or the untouched default set).
function setFrames(set: PortraitGroupConfig | DefaultPortraitSet): string[] {
  const configuredImages = (set as PortraitGroupConfig).images;
  return Array.isArray(configuredImages) ? configuredImages.slice() : [];
}

interface PortraitSet {
  id: string;
}

// The previous three built-in portrait sets (梁圣/梁神/梁祖) were archived into
// the example import archives and their on-disk art removed. Only a single
// fallback identity remains, shown while no portraitGroups config has been
// written yet; it carries no images, so the untouched state shows the flat
// shell placeholder instead of built-in art.
interface DefaultPortraitSet extends PortraitSet {
  zh: string;
  en: string;
}

const DEFAULT_PORTRAIT_SET: DefaultPortraitSet = {
  id: "default",
  zh: "默认",
  en: "Default",
};

// The portrait-set dropdown in the quick panel offers an empty option so a
// user with configured groups can switch back to "no portrait at all" (flat
// shell) without clearing the config. The empty option's value is the empty
// string; the presenter keeps it as a distinct `{ id: "" }` set whose group
// lookup finds no images, so the right-side backdrop just renders nothing.
const EMPTY_PORTRAIT_SET_ID = "";

// How the level slider is driven:
// - "manual"  → user drags the slider; the value persists across sessions.
// - "composite" → a read-only weighted gauge computed from live conversation
// Driver mode for the strength gauge:
// - "manual"    → user drags the slider; the level is persisted and applied.
// - "composite" → read-only gauge recomputed from weighted live signals (token
//                 usage, context pressure, reasoning effort, decode speed);
//                 never persisted as the manual level.
// - "slideshow" → auto-play: a timer advances the level through the current
//                 group's frames in a loop (speed + pause/play controls), with
//                 no dependency on live inference signals.
type DriverMode = "manual" | "composite" | "slideshow";

// Portrait horizontal-flip mode. Independent of the dual gate: it mirrors the
// already-rendered portrait frame(s) via a `scaleX(-1)` transform.
// - "right" → mirror the primary (right) image only.
// - "left"  → mirror the secondary (left) image only.
// - "both"  → mirror both sides.
// - "off"   → no mirroring (the default, unchanged from today).
type FlipMode = "right" | "left" | "both" | "off";

interface SkinSettings {
  enabled: boolean;
  // Primary portrait set, rendered on the RIGHT side by default (preserves the
  // pre-dual single-set behavior verbatim). Persisted via localStorage SET_KEY.
  set: string;
  // Secondary (left-side) portrait set id; only rendered while dual is ON.
  leftSet?: string;
  // Dual left+right side mode. OFF keeps the classic single (right) portrait.
  dual: boolean;
  // Horizontal flip mode (mirror the active portrait side(s)).
  flip: FlipMode;
  driver: DriverMode;
}

interface PreferenceStore {
  getSnapshot(): SkinSettings;
  subscribe(listener: () => void): () => void;
  set(enabled: boolean): Promise<void>;
  setSet(setId: string): Promise<void>;
  setLeftSet(setId: string): Promise<void>;
  setDual(dual: boolean): Promise<void>;
  setFlip(flip: FlipMode): Promise<void>;
  setDriver(driver: DriverMode): Promise<void>;
  dispose(): void;
}

type NativeThemeId = "light" | "dark";

interface ThemeService {
  getTheme(): { preference: string };
  setTheme(id: string): void;
}

interface ModelSelection {
  provider: string;
  model: string;
  reasoningEffort?: string;
}

interface CatalogModel {
  id: string;
  reasoning?: {
    efforts: EffortLike[];
    defaultEffort?: string;
  };
}

interface ModelDirectoryState {
  current: ModelSelection | null;
  groups: readonly { id: string; models: CatalogModel[] }[];
  status: "idle" | "loading" | "ready" | "selecting" | "error";
  error: string | null;
}

interface ModelDirectory {
  store: SnapshotStore<ModelDirectoryState>;
  load(): Promise<unknown>;
  select(selection: ModelSelection): Promise<{ ok: boolean }>;
}

interface RecorderProps {
  directory: SnapshotStore<ModelDirectoryState>;
  load: () => void;
  presenter: SkinPresenter;
  scope: PreferenceStore;
  settings: { level: number };
  /** The conversation/session id this control is mounted in; used to persist
   *  the per-session composite score so switched-to stopped sessions keep
   *  showing their own actual score. */
  sessionId?: string;
  /** Persisted, user-editable composite weights (shared with the config card). */
  weights: WeightsStore;
  /**
   * Standard-injected conversation projection hook from the host's
   * `conversation.input.left` binding. Always present on supported hosts;
   * guarded so a host without it degrades to a frozen composite gauge instead
   * of crashing.
   */
  useProjection?: (key: string) => unknown;
  /** Host locale face — 渲染期读取活动语言以本地化公式短标与得分/帧文案。 */
  locale?: LocaleFaceLike | null;
  /** Bound translator for LOCALE_NAMESPACE; locale switch triggers re-render. */
  t?: (key: string) => string;
}

type ProjectionApi = (key: string) => unknown;

interface SessionStatsProjection {
  turns?: number;
  decodeMs?: number;
  decodeTokens?: number;
}

interface TokenUsageProjection {
  outputTokens?: number;
}

interface ContextPressureProjection {
  pressureTokens?: number;
  projectedTokens?: number;
  contextWindow?: number;
}

/**
 * Real-event compaction clock from the host's `sessionProjections` seam
 * (key `flash-skin-compaction`, registered by this skin's server side).
 * `seq`/`atWallMs` move once per completed `compaction/summary` event;
 * absent on hosts without the seam.
 */
interface FlashSkinCompactionProjection {
  seq?: number;
  atWallMs?: number;
  model?: string;
}

/**
 * Real-event skill-usage clock from the host's `sessionProjections` seam
 * (key `flash-skin-skill`, registered by this skin's server side). DSH has no
 * dedicated `skill/used` session event, so the server derives "a skill was
 * used" from the `<skill_content name="X">` block in a user/tool message's
 * content (the same signal ctx-mon uses). `seq`/`atWallMs` move once per skill
 * use; `skill` names the skill for display. Absent on hosts without the seam.
 */
interface FlashSkinSkillProjection {
  seq?: number;
  atWallMs?: number;
  skill?: string;
}

interface DriverRowProps {
  scope: PreferenceStore;
  t: (key: string) => string;
}

interface WeightsStore {
  getSnapshot(): CompositeWeights;
  getTuning(): SpeedTuning;
  /** Weight-formula display mode for the composite input-row gauge. */
  getFormulaMode(): FormulaMode;
  subscribe(listener: () => void): () => void;
  /** Replace the composite weights (renormalized to sum 1 on write). */
  setWeights(weights: CompositeWeights): void;
  /** Replace the speed-decay timing parameters (clamped on write). */
  setTuning(tuning: Partial<SpeedTuning>): void;
  /** Change how the composite formula is shown in the input-row gauge. */
  setFormulaMode(mode: FormulaMode): void;
  reset(): void;
  dispose(): void;
}

function modelReasoning(state: ModelDirectoryState) {
  const current = state.current;
  if (current === null) return null;
  const group = state.groups.find((item) => item.id === current.provider);
  const model = group?.models.find((item) => item.id === current.model);
  if (model?.reasoning === undefined) return null;
  return {
    selection: current,
    efforts: model.reasoning.efforts,
    defaultEffort: model.reasoning.defaultEffort,
  };
}

const cssVariables = [
  "--flash-page",
  "--flash-surface",
  "--flash-ink",
  "--flash-secondary",
  "--flash-accent",
  "--flash-accent-hover",
  "--flash-portrait-opacity",
  "--flash-mask-base",
  "--flash-mask-strong",
  "--flash-mask-soft",
  "--flash-text-bg-strength",
  "--flash-portrait-size",
] as const;

class SkinPresenter {
  private readonly scope: PreferenceStore;
  private readonly theme: ThemeService;
  private readonly root: HTMLDivElement;
  private readonly onChange: (state: { media: PortraitMedia | null }) => void;
  private readonly leftOnChange: (state: { media: PortraitMedia | null }) => void;
  private portraits: ReturnType<typeof createPortraitLoader>;
  private enabled = true;
  private level = 0;
  private set: PortraitSet = DEFAULT_PORTRAIT_SET;
  // Text-background blend strength (%) (persisted). Drives the
  // `--flash-text-bg-strength` custom property on <body>; skin.css feeds it
  // into the `color-mix` fill of the chat-text readability chip.
  private textBgStrength = restoreTextBg();
  private portraitSize = restorePortraitSize();
  // Readability-scrim strength (%) (persisted). Drives `--flash-scrim-strength`
  // on <body>; skin.css feeds it into the central-column readability dim (see
  // applyScrim). A strength of 0 makes the dim fully transparent — i.e. off —
  // so there is no separate on/off switch.
  private scrimStrength = restoreScrimStrength();
  // Per-group config mirrored from the persisted config card. images drive the
  // portrait sequence; darkLevel (absent → the top stop, axisMax - 1) drives
  // the flip to the dark shell, on the same dynamic axis as the slider.
  private groupConfigs: Record<string, { images: string[]; darkLevel?: number }> = {};
  private portraitsSources: readonly PortraitSource[] = [];
  // Dual left+right mode: a second loader renders a mirrored character on the
  // left while `portraits` keeps the primary (right) set. Both advance in step
  // on the ONE shared level axis (master axis = the primary set's frame count).
  private dual = false;
  private leftSet: PortraitSet = DEFAULT_PORTRAIT_SET;
  // Horizontal flip mode for the rendered portrait frame(s). Independent of the
  // dual gate: it just mirrors whichever side(s) match, via `data-flip` on the
  // backdrop root (consumed by skin.css). Default OFF keeps today's look.
  private flipMode: FlipMode = "off";
  private leftPortraits: ReturnType<typeof createPortraitLoader> | null = null;
  private leftPortraitsSources: readonly PortraitSource[] = [];
  private disposed = false;
  private unsubscribe: () => void;
  // Appearance-field subscribers (text-bg / portrait-size / scrim strength):
  // keeps the general-settings rows and the dsh-flash quick-panel switches in
  // step when either surface changes the persisted strength. Same lightweight
  // snapshot-store shape the other rows use via useSyncExternalStore.
  private changeListeners = new Set<() => void>();

  /** Subscribe to appearance-field changes; returns an unsubscribe function. */
  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  private emitChange() {
    if (this.disposed) return;
    for (const listener of this.changeListeners) listener();
  }

  private darkLevelForCurrentSet(): number {
    const value = this.groupConfigs[this.set.id]?.darkLevel;
    const max = dividerAxisMax(this.portraitsSources.length);
    if (value === undefined) return Math.max(0, max - 1);
    return Math.min(max, Math.max(0, Math.round(value)));
  }

  // Push an updated persisted config into the presenter: swap the current set's
  // portrait sources and re-derive its dark threshold. Image edits rebuild the
  // sequence loader; dark-level-only edits just re-apply the palette.
  setPortraitGroups(groups: PortraitGroupConfig[]) {
    if (this.disposed) return;
    const configs: Record<string, { images: string[]; darkLevel?: number }> = {};
    for (const group of groups) {
      configs[normalizeSetId(group.id)] = { images: group.images ?? [], darkLevel: group.darkLevel };
    }
    const nextSources = this.sourcesForSet(this.set, configs);
    const sourcesChanged = nextSources.length !== this.portraitsSources.length
      || nextSources.some((source, index) => source.url !== this.portraitsSources[index]?.url);
    this.groupConfigs = configs;
    this.portraitsSources = nextSources;
    if (this.enabled) {
      if (sourcesChanged) {
        this.portraits.dispose();
        this.portraits = createPortraitLoader({ sources: nextSources, onChange: this.onChange });
        this.portraits.start();
        this.updatePortrait();
      }
      // Group edits can change the left set's frame count too; rebuild the
      // mirrored left loader so both sides stay in step (no-op when dual is off).
      if (this.dual) this.rebuildLeftPortraits();
      this.applyPalette();
    }
  }

  private sourcesForSet(set: PortraitSet, configs = this.groupConfigs): readonly PortraitSource[] {
    // Prefer the user-configured images for this set, staged by the pure
    // count-driven stagedFrames() helper so added/removed frames re-spread
    // automatically across the active set's dynamic axis (0..dividerAxisMax).
    // The axis must match the one the consumers (slider, palette switch and
    // portrait selection) already share — otherwise a group with more frames
    // than MAX_LEVEL stages its frames on the tiny 0..MAX_LEVEL grid while the
    // portrait selector targets the wider 0..dividerAxisMax scale, and every
    // target above MAX_LEVEL snaps to the top frame: the background locks on
    // the last frame while the light/dark shell keeps switching.
    const group = configs[set.id];
    if (group && group.images.length > 0) {
      const count = group.images.length;
      const axis = dividerAxisMax(count);
      const frames = stagedFrames(count, axis);
      return group.images.map((url, index) => ({
        level: frames[index] ?? 0,
        url,
        kind: mediaKindForUrl(url),
      }));
    }
    return [];
  }

  // Resolve a persisted/selected set id to a PortraitSet. Configured (custom)
  // ids must survive anyway: they carry their own configured group images, so
  // any unknown id resolves to `{ id }` and simply has nothing to show until a
  // group with that id exists. Only the default set is pre-registered. The
  // empty option id (`""`) is kept verbatim as an explicit "no portrait" state
  // so the right-side backdrop renders nothing instead of falling back to the
  // default identity; other falsy values (unset) still mean the default set.
  private resolveSet(setId: string | undefined | null): PortraitSet {
    if (setId === EMPTY_PORTRAIT_SET_ID) return { id: EMPTY_PORTRAIT_SET_ID };
    return { id: setId || DEFAULT_PORTRAIT_SET.id };
  }

  constructor(scope: PreferenceStore, theme: ThemeService) {
    this.scope = scope;
    this.theme = theme;
    const initialSetId = scope.getSnapshot().set;
    this.set = this.resolveSet(initialSetId);
    this.root = document.createElement("div");
    this.root.className = "flash-skin-backdrop";
    this.root.dataset.plugin = PACKAGE_ID;
    this.root.dataset.media = "color";
    this.root.dataset.mask = "on";
    this.root.setAttribute("aria-hidden", "true");
    // A dedicated, full-viewport scrim layer (see skin.css .flash-skin-scrim).
    // It must float ABOVE the app content to be reachable/visible, and it
    // spans the whole width so left and right portraits are dimmed too. Own
    // element, own CSS, pointer-events:none — no host coupling.
    this.scrim = document.createElement("div");
    this.scrim.className = "flash-skin-scrim";
    this.scrim.dataset.plugin = PACKAGE_ID;
    this.scrim.setAttribute("aria-hidden", "true");
    this.onChange = ({ media }) => this.renderFrame("right", media);
    this.leftOnChange = ({ media }) => this.renderFrame("left", media);
    this.portraits = this.buildPortraits(this.set, this.onChange);
    this.portraitsSources = this.sourcesForSet(this.set);
    this.unsubscribe = scope.subscribe(() => this.syncSettings());
    this.syncSettings();
  }

  private buildPortraits(set: PortraitSet, onChange: (state: { media: PortraitMedia | null }) => void) {
    return createPortraitLoader({
      sources: this.sourcesForSet(set),
      onChange,
    });
  }

  private syncSettings() {
    const snapshot = this.scope.getSnapshot();
    this.setEnabled(snapshot.enabled);
    this.setPortraitSet(this.resolveSet(snapshot.set));
    this.setDual(Boolean(snapshot.dual));
    this.setFlip(snapshot.flip);
    this.setLeftSet(snapshot.leftSet || DEFAULT_PORTRAIT_SET.id);
  }

  // Upsert (or remove) one side's decoded media <img>/<video> in the shared
  // backdrop root. Built on up-to-three coexisting child nodes now (primary
  // right frame plus an optional mirrored left frame), so swapping one side
  // never wipes the other — hence no replaceChildren() here.
  private upsertFrame(side: "right" | "left", media: PortraitMedia | null) {
    const node = media?.node ?? null;
    const existing = this.root.querySelector<HTMLElement>(`[data-side="${side}"]`);
    if (node === null) {
      existing?.remove();
    } else {
      node.className = side === "left"
        ? "flash-skin-sequence-frame flash-skin-sequence-frame--left"
        : "flash-skin-sequence-frame";
      node.setAttribute("data-side", side);
      node.setAttribute("aria-hidden", "true");
      if (node instanceof HTMLImageElement) {
        node.alt = "";
        node.draggable = false;
      } else if (node instanceof HTMLVideoElement) {
        // Resume playback each time the frame is (re)attached — a video that
        // was stopped/released must start playing again to read as a backdrop.
        void node.play().catch(() => {});
      }
      if (existing && existing !== node) existing.remove();
      if (this.root.querySelector(`[data-side="${side}"]`) !== node) this.root.appendChild(node);
    }
    this.applyMediaState();
    this.applyFullBleed();
  }

  // Decide the automatic full-bleed flag from the PRIMARY (right) frame's
  // actual media size and surface it on the backdrop root. The frame node IS
  // the <img>/<video> element and the loader only emits it after its ready()
  // promise resolves (img.decode / video canplay), so the intrinsic dimensions
  // are trustworthy here. Full-bleed is ONLY allowed in single-main-image mode
  // (enabled && !dual — the exact same gate as data-flash-layout="left"); while
  // dual is on we force "off" so the mirrored pair always keeps the compact
  // 42vw chip. Landscape media (w/h >= FULL_BLEED_MIN_RATIO) gets
  // `data-full-bleed="on"`; everything else is explicitly "off" (kept set so
  // stale "on" never lingers after a swap). skin.css also re-checks the layout
  // gate so the cover layout can only ever kick in for a single main image.
  private applyFullBleed() {
    if (this.disposed) return;
    const single = this.enabled && !this.dual;
    const frame = this.root.querySelector<HTMLElement>('[data-side="right"]');
    let width = 0;
    let height = 0;
    if (frame instanceof HTMLImageElement) {
      width = frame.naturalWidth;
      height = frame.naturalHeight;
    } else if (frame instanceof HTMLVideoElement) {
      width = frame.videoWidth;
      height = frame.videoHeight;
    }
    const landscape = single && width > 0 && height > 0 && width / height >= FULL_BLEED_MIN_RATIO;
    this.root.dataset.fullBleed = landscape ? "on" : "off";
  }

  private renderFrame(side: "right" | "left", media: PortraitMedia | null) {
    if (this.disposed || !this.enabled) return;
    if (side === "left" && !this.dual) return;
    this.upsertFrame(side, media);
  }

  private applyMediaState() {
    if (this.disposed) return;
    const hasFrame = this.root.querySelector<HTMLElement>(".flash-skin-sequence-frame") !== null;
    this.root.dataset.media = hasFrame ? "sequence" : "color";
  }

  isEnabled() {
    return this.enabled;
  }

  getLevel() {
    return this.level;
  }

  getSet() {
    return this.set;
  }

  // Body layout gate, now derived from dual mode: dual OFF keeps the requested
  // left-aligned layout (the historical default), dual ON switches the content
  // back to the native centered layout so the mirrored pair sits symmetric.
  // `data-flash-layout="left"` activates the gated left-align rules in skin.css
  // (timeline gutter, width handles, composer card, hero workspace, todo/queue
  // docks); removing it returns to native. These rules target this attribute
  // directly and apply in every host, including desktop (Electron) — only ever
  // our own CSS gate, no host coupling. A desktop top frame is offset
  // separately via `data-dsh-desktop-mode` in skin.css and is unaffected.
  private applyLayout() {
    if (this.disposed) return;
    if (this.enabled && !this.dual)
      document.body.dataset.flashLayout = "left";
    else document.body.removeAttribute("data-flash-layout");
  }

  getTextBg(): number {
    return this.textBgStrength;
  }

  setTextBg(strength: number) {
    if (this.disposed) return;
    this.textBgStrength = Math.min(TEXT_BG_MAX, Math.max(TEXT_BG_MIN, Math.round(strength)));
    try {
      localStorage.setItem(TEXT_BG_KEY, String(this.textBgStrength));
    } catch {
      // storage may be unavailable
    }
    this.applyTextBg();
    this.emitChange();
  }

  // Mirror the palette body-variable pattern: `--flash-text-bg-strength`
  // carries the current chip strength to skin.css; removing it restores the
  // CSS default (80%). Only ever this skin's own CSS variable — no host coupling.
  private applyTextBg() {
    if (this.disposed) return;
    if (this.enabled)
      document.body.style.setProperty("--flash-text-bg-strength", `${this.textBgStrength}%`);
    else document.body.style.removeProperty("--flash-text-bg-strength");
  }

  getPortraitSize(): number {
    return this.portraitSize;
  }

  setPortraitSize(size: number) {
    if (this.disposed) return;
    this.portraitSize = Math.min(PORTRAIT_SIZE_MAX, Math.max(PORTRAIT_SIZE_MIN, Math.round(size)));
    try {
      localStorage.setItem(PORTRAIT_SIZE_KEY, String(this.portraitSize));
    } catch {
      // storage may be unavailable
    }
    this.applyPortraitSize();
    this.emitChange();
  }

  // Mirror the palette body-variable pattern: `--flash-portrait-size` carries the
  // current display scale (factor form, e.g. 115% → 1.15) to skin.css; removing it
  // restores the CSS default (100%). Only ever this skin's own CSS variable — no host
  // coupling.
  private applyPortraitSize() {
    if (this.disposed) return;
    const factor = (this.portraitSize / 100).toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
    if (this.enabled)
      document.body.style.setProperty("--flash-portrait-size", factor === "1" ? "1" : factor);
    else document.body.style.removeProperty("--flash-portrait-size");
  }

  getScrimStrength(): number {
    return this.scrimStrength;
  }

  setScrimStrength(strength: number) {
    if (this.disposed) return;
    this.scrimStrength = Math.min(SCRIM_STRENGTH_MAX, Math.max(SCRIM_STRENGTH_MIN, Math.round(strength)));
    try {
      localStorage.setItem(SCRIM_STRENGTH_KEY, String(this.scrimStrength));
    } catch {
      // storage may be unavailable
    }
    this.applyScrim();
    this.emitChange();
  }

  // Mirror the palette body-variable pattern: `--flash-scrim-strength`
  // (percentage form, e.g. "80%") scales the central readability dim's alpha;
  // at 0% it is fully transparent (off). Only ever this skin's own CSS — no
  // host coupling. Written as a percentage because skin.css consumes it as the
  // interpolation amount inside color-mix(), which requires a valid <percentage>.
  private applyScrim() {
    if (this.disposed) return;
    if (this.enabled) {
      document.body.setAttribute("data-scrim", "on");
      document.body.style.setProperty("--flash-scrim-strength", `${this.scrimStrength}%`);
    } else {
      document.body.removeAttribute("data-scrim");
      document.body.style.removeProperty("--flash-scrim-strength");
    }
  }

  setPortraitSet(set: PortraitSet) {
    if (this.disposed || set.id === this.set.id) return;
    this.set = set;
    this.portraits.dispose();
    this.portraits = this.buildPortraits(set, this.onChange);
    this.portraitsSources = this.sourcesForSet(set);
    if (this.enabled) {
      this.portraits.start();
      this.updatePortrait();
      // The dark threshold is per set; re-apply the palette so the shell
      // reflects the newly selected set's configuration.
      this.applyPalette();
    }
  }

  getLeftSet() {
    return this.leftSet;
  }

  getDual() {
    return this.dual;
  }

  getFlipMode() {
    return this.flipMode;
  }

  // Set the horizontal flip mode. The stored mode is applied straight onto the
  // backdrop root as `data-flip`; skin.css mirrors the matching frame side(s)
  // with a `scaleX(-1)` transform. Mirroring is purely cosmetic and never
  // touches the dual/layout gate, so flipping keeps this skin standalone.
  setFlip(flip: FlipMode) {
    if (this.disposed || this.flipMode === flip) return;
    this.flipMode = flip;
    this.applyFlip();
  }

  private applyFlip() {
    if (this.disposed) return;
    if (this.enabled) this.root.dataset.flip = this.flipMode;
    else delete this.root.dataset.flip;
  }

  // Rebuild the left-side loader from the persisted left set. No-op unless
  // that set is configured with at least one image and the skin is enabled.
  private rebuildLeftPortraits(nextSources = this.sourcesForSet(this.leftSet)) {
    this.leftPortraitsSources = nextSources;
    this.leftPortraits?.dispose();
    this.leftPortraits = null;
    this.root.querySelector<HTMLElement>('[data-side="left"]')?.remove();
    if (this.enabled && this.dual && this.leftPortraitsSources.length > 0) {
      this.leftPortraits = this.buildPortraits(this.leftSet, this.leftOnChange);
      this.leftPortraits.start();
    }
    this.applyMediaState();
  }

  setLeftSet(setId: string) {
    const set = this.resolveSet(setId);
    if (this.disposed || set.id === this.leftSet.id) return;
    this.leftSet = set;
    if (this.dual) this.rebuildLeftPortraits();
  }

  setDual(dual: boolean) {
    if (this.disposed || this.dual === dual) return;
    this.dual = dual;
    if (!this.enabled) return;
    // Layout gate is derived from dual: toggling dual flips left-align↔center.
    this.applyLayout();
    if (dual) {
      this.rebuildLeftPortraits();
    } else {
      this.leftPortraits?.dispose();
      this.leftPortraits = null;
      this.leftPortraitsSources = [];
      this.root.querySelector<HTMLElement>('[data-side="left"]')?.remove();
      this.applyMediaState();
      this.updatePortrait();
    }
  }

  setEnabled(enabled: boolean) {
    if (this.disposed) return;
    this.enabled = enabled;
    if (enabled) {
      if (!this.root.isConnected) document.body.prepend(this.root);
      if (!this.scrim.isConnected) document.body.prepend(this.scrim);
      document.body.dataset.flashSkin = "on";
      this.applyLayout();
      this.applyTextBg();
      this.applyPortraitSize();
      this.applyScrim();
      this.applyFlip();
      this.applyPalette();
      this.portraits.start();
      if (this.dual) this.rebuildLeftPortraits();
    } else {
      this.root.remove();
      this.scrim.remove();
      this.portraits.stop();
      this.leftPortraits?.stop();
      this.leftPortraits?.dispose();
      this.leftPortraits = null;
      this.leftPortraitsSources = [];
      this.root.replaceChildren();
      this.root.dataset.media = "color";
      document.body.removeAttribute("data-flash-skin");
      this.applyLayout();
      this.applyTextBg();
      this.applyPortraitSize();
      this.applyScrim();
      for (const name of cssVariables) document.body.style.removeProperty(name);
    }
  }

  setLevel(level: number) {
    if (this.disposed) return;
    // Accept continuous values so a fine-grained slider can land on every
    // staged frame; the palette clamps internally and existing integer callers
    // (composer rail, effort binding) are unchanged. The clamp eiis onto the
    // active group's dynamic axis max, so a >MAX_LEVEL group holds values up
    // to its own frame count.
    this.level = clampLevelContinuous(level, dividerAxisMax(this.portraitsSources.length));
    if (this.enabled) this.applyPalette();
  }

  // The colour scheme follows the reasoning level the way dsh-liang-skin does:
  // low levels keep the native light shell, and only levels at/above the
  // per-group dark threshold switch to the dark shell.
  private applyPalette() {
    if (this.disposed || !this.enabled) return;
    const max = dividerAxisMax(this.portraitsSources.length);
    const palette = paletteForLevel(this.level, this.darkLevelForCurrentSet(), max);
    const body = document.body;
    this.syncNativeTheme(palette.stage === 1 ? "dark" : "light");
    body.dataset.flashStage = String(palette.stage);
    body.style.setProperty("--flash-page", palette.page);
    body.style.setProperty("--flash-surface", palette.surface);
    body.style.setProperty("--flash-ink", palette.ink);
    body.style.setProperty("--flash-secondary", palette.secondary);
    body.style.setProperty("--flash-accent", palette.accent);
    body.style.setProperty("--flash-accent-hover", palette.accentHover);
    body.style.setProperty("--flash-portrait-opacity", palette.portraitOpacity);
    body.style.setProperty("--flash-mask-base", palette.maskBase);
    body.style.setProperty("--flash-mask-strong", palette.maskStrong);
    body.style.setProperty("--flash-mask-soft", palette.maskSoft);
    this.updatePortrait();
  }

  private updatePortrait() {
    // The loader nearest-selects continuous staged frame levels, so a
    // fine-grained slider level can settle on every frame of the group; the
    // composer's integer grip spreads across the group's staged frame count
    // (N+1 stops), unchanged. In dual mode the primary (right) set defines the
    // master axis; the mirrored left set slices the SAME normalized level over
    // its own frame count so both sides advance in lockstep.
    const masterMax = dividerAxisMax(this.portraitsSources.length);
    const level = clampLevelContinuous(this.level, masterMax);
    this.portraits.select(level);
    if (this.dual && this.leftPortraits && this.leftPortraitsSources.length > 0) {
      const leftMax = dividerAxisMax(this.leftPortraitsSources.length);
      this.leftPortraits.select(remapSideLevel(level, masterMax, leftMax));
    }
  }

  /**
   * Composite mode: drive the portrait frame by a continuous normalized score
   * (0..1) mapped directly onto the group's N frames. The palette level rides
   * the same normalized score scaled to the group's frame-axis max, so all N
   * frames are reachable, not just the integer stops of a fixed 0..MAX_LEVEL.
   */
  setPortraitScore(score: number) {
    if (this.disposed) return;
    if (!Number.isFinite(score)) return;
    const t = Math.min(1, Math.max(0, score));
    const masterMax = dividerAxisMax(this.portraitsSources.length);
    this.portraits.select(t * masterMax);
    if (this.dual && this.leftPortraits && this.leftPortraitsSources.length > 0) {
      const leftMax = dividerAxisMax(this.leftPortraitsSources.length);
      this.leftPortraits.select(remapSideLevel(t * masterMax, masterMax, leftMax));
    }
  }

  /** Number of portrait frames currently staged for the active set (0 when none). */
  getPortraitCount(): number {
    return this.portraitsSources.length;
  }

  /** Number of secondary (left) portrait frames currently staged (0 when no
   *  dual left set is active). */
  getLeftPortraitCount(): number {
    return this.leftPortraitsSources.length;
  }

  /** True while a secondary (left) portrait loader is live (dual on and the left
   *  set has at least one frame). The slideshow uses this to run an independent
   *  left track. */
  hasLeftPortrait(): boolean {
    return this.dual && !!this.leftPortraits && this.leftPortraitsSources.length > 0;
  }

  /**
   * Slideshow, dual mode: drive the LEFT portrait straight from the caller's own
   * left-track level — NOT remapped off the shared palette level. This lets the
   * left and right portraits swap on independent paces instead of in lockstep:
   * the right side keeps driving setLevel (palette + primary frame) while this
   * method only ever moves the mirrored left loader. No-op while dual is off.
   */
  setSlideshowLeftFrame(level: number) {
    if (this.disposed || !this.hasLeftPortrait()) return;
    const leftMax = dividerAxisMax(this.leftPortraitsSources.length);
    this.leftPortraits!.select(clampLevelContinuous(level, leftMax));
  }

  /** The primary (right) frame's currently-attached media node, or null when the
   *  backdrop has no sequence frame. The returned node IS the live <img>/<video>
   *  element, so a consumer (slideshow driver) can time frame switches — e.g.
   *  waiting for a <video>'s `ended` before advancing. Rebuilt synchronously by
   *  every `select`, so reading it straight after setLevel() reflects the new
   *  frame. */
  getPrimaryFrameNode(): HTMLVideoElement | HTMLImageElement | null {
    if (this.disposed) return null;
    const node = this.root.querySelector<HTMLElement>('[data-side="right"]');
    return node instanceof HTMLVideoElement || node instanceof HTMLImageElement ? node : null;
  }

  /** The secondary (left) frame's currently-attached media node, or null when
   *  there is no live left portrait. Mirrors getPrimaryFrameNode, so the
   *  slideshow can time the LEFT track's video `ended` independently. */
  getLeftFrameNode(): HTMLVideoElement | HTMLImageElement | null {
    if (this.disposed) return null;
    const node = this.root.querySelector<HTMLElement>('[data-side="left"]');
    return node instanceof HTMLVideoElement || node instanceof HTMLImageElement ? node : null;
  }

  syncNativeTheme(theme: NativeThemeId = paletteForLevel(this.level, this.darkLevelForCurrentSet(), dividerAxisMax(this.portraitsSources.length)).stage === 1 ? "dark" : "light") {
    if (!this.enabled) return;
    const preference = this.theme.getTheme().preference;
    if (preference === theme) return;
    // Flash no longer registers palettes into the host theme service, so the
    // preference slot only ever holds a base scheme (light/dark/system).
    // Pushing the matching base scheme keeps brightness in sync without ever
    // writing anything flash-specific into the host's durable settings.
    this.theme.setTheme(theme);
  }

  async choose(setId: string) {
    const set = this.resolveSet(setId);
    this.setEnabled(true);
    this.setPortraitSet(set);
    // Decoupled from the host theme preference: we never write our palette ids
    // back into the host (see apply → theme preference bridge). The host only
    // publishes a preference change; acting on it is the bridge's job, and we
    // stay out of the durable settings scope so no write/adopt loop can form.
    try {
      await this.scope.set(true);
      await this.scope.setSet(set.id);
    } catch (error) {
      this.syncSettings();
      throw error;
    }
  }

  async disable() {
    this.setEnabled(false);
    try {
      await this.scope.set(false);
    } catch (error) {
      this.syncSettings();
      throw error;
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribe();
    this.changeListeners.clear();
    this.portraits.dispose();
    this.leftPortraits?.dispose();
    this.leftPortraits = null;
    this.root.remove();
    this.scrim.remove();
    document.body.removeAttribute("data-flash-skin");
    document.body.removeAttribute("data-flash-layout");
    delete document.body.dataset.flashStage;
    for (const name of cssVariables) document.body.style.removeProperty(name);
  }
}

function FlashLevelControl({
  directory,
  load,
  presenter,
  scope,
  settings,
  weights,
  useProjection,
  locale,
  t,
  sessionId,
}: RecorderProps) {
  const state = useSyncExternalStore(
    (listener) => directory.subscribe(listener),
    () => directory.getSnapshot(),
  );
  const skin = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const reasoning = useMemo(() => modelReasoning(state), [state]);
  const efforts = reasoning?.efforts ?? [];
  const committedIndex = selectedEffortIndex(
    efforts,
    reasoning?.selection.reasoningEffort,
    reasoning?.defaultEffort,
  );
  // An unknown committed effort defaults to the max level so a fresh
  // conversation paints the strongest flash immediately instead of waiting
  // for the directory load to resolve the real effort.
  const committedLevel = committedIndex < 0
    ? MAX_LEVEL
    : levelForEffort(committedIndex, efforts.length);
  const driver = skin.driver;
  // The level axis is dynamic: the slider spans the active group's staged
  // frame count plus one (N+1 stops), and a set with no frames keeps the fixed
  // 0..MAX_LEVEL baseline instead of collapsing the slider. Every consumer
  // (slider value, palette light/dark switch, divider) shares this axis max so
  // the datum is the same scale end to end.
  const axisMax = Math.max(MAX_LEVEL, presenter.getPortraitCount());
  const [level, setLevel] = useState(() => {
    if (driver !== "manual") return 0;
    return clampLevel(settings.level, axisMax);
  });
  const [interacting, setInteracting] = useState(false);
  const dragging = useRef(false);
  const dragStartLevel = useRef(level);
  const enabled = skin.enabled;

  useEffect(() => {
    if (enabled) load();
  }, [enabled, load]);

  useEffect(() => {
    // Composite/slideshow drivers own the palette and portrait through their
    // dedicated controls (CompositeLevelControl / SlideshowLevelControl); they
    // map their own signal (weighted score / timer) straight onto the portrait
    // frames. Calling setLevel() here would run AFTER that component's mount
    // effect (parent effects run last on mount) and fight the driven frame — so
    // the non-manual drivers skip the level push and never persist a durable
    // level (neither has one).
    if (driver !== "manual") return;
    if (enabled) presenter.setLevel(level);
    try {
      localStorage.setItem(LEVEL_KEY, String(level));
    } catch {
      // storage may be unavailable
    }
  }, [level, enabled, presenter, driver]);

  if (!enabled) return null;

  const progressRatio = Math.min(1, level / axisMax);
  const readOnly = driver !== "manual";
  // The grip spans the active group's staged frame count plus one (N+1 stops)
  // so every frame stays reachable; a set with no frames keeps the fixed
  // 0..MAX_LEVEL baseline instead of collapsing the slider.
  const sliderMax = axisMax;

  // Slideshow driver: an independent component owns a timer that auto-advances
  // the level through the active group's frames in a loop, with speed +
  // pause/play controls. It needs no projection hooks, so it renders before the
  // composite branch.
  if (driver === "slideshow") {
    return (
      <SlideshowLevelControl
        presenter={presenter}
        axisMax={axisMax}
        enabled={enabled}
        t={t}
      />
    );
  }

  // Composite driver: hand the render off to a dedicated component that owns
  // the projection hooks — a separate component means the useProjection calls
  // there are unconditional. A host without the standard hook renders a frozen
  // zero gauge instead of crashing.
  if (driver === "composite" && readOnly && typeof useProjection === "function") {
    return (
      <CompositeLevelControl
        useProjection={useProjection}
        weights={weights}
        committedLevel={committedLevel}
        presenter={presenter}
        load={load}
        enabled={enabled}
        locale={locale}
        t={t}
        sessionId={sessionId}
      />
    );
  }
  if (readOnly) {
    return (
      <div className="flash-level-control flash-level-control--composite" data-plugin={PACKAGE_ID} data-state="ready">
        <input
          className="flash-level-control__range"
          type="range"
          min={0}
          max={sliderMax}
          step={1}
          value={0}
          disabled
          tabIndex={-1}
          aria-label={t ? t("driver.composite") : "综合加权"}
        />
      </div>
    );
  }

  const commit = (rawLevel: number) => {
    dragging.current = false;
    const next = clampLevel(rawLevel, axisMax);
    setLevel(next);
    presenter.setLevel(next);
  };

  return (
    <div
      className="flash-level-control"
      data-plugin={PACKAGE_ID}
      data-state="ready"
    >
      {interacting && (
        <output
          className="flash-level-control__tooltip"
          style={{ "--flash-slider-ratio": progressRatio } as React.CSSProperties}
        >
          {`${Math.round(progressRatio * 100)}%`}
        </output>
      )}
      <input
        className="flash-level-control__range"
        type="range"
        min={0}
        max={sliderMax}
        step={1}
        value={level}
        disabled={state.status === "selecting"}
        aria-label="皮肤强度"
        aria-valuetext={`${Math.round(progressRatio * 100)}%`}
        onPointerDown={() => {
          dragging.current = true;
          dragStartLevel.current = level;
          setInteracting(true);
        }}
        onInput={(event) => {
          dragging.current = true;
          const next = Number(event.currentTarget.value);
          setLevel(next);
          presenter.setLevel(next);
        }}
        onPointerUp={(event) => {
          setInteracting(false);
          void commit(Number(event.currentTarget.value));
        }}
        onPointerCancel={() => {
          setInteracting(false);
          dragging.current = false;
          setLevel(dragStartLevel.current);
          presenter.setLevel(dragStartLevel.current);
        }}
        onKeyUp={(event) => {
          setInteracting(false);
          if (event.key !== "Escape") void commit(Number(event.currentTarget.value));
        }}
        onBlur={(event) => {
          setInteracting(false);
          if (dragging.current) void commit(Number(event.currentTarget.value));
        }}
        onKeyDown={(event) => {
          setInteracting(true);
          if (event.key === "Escape") {
            setInteracting(false);
            dragging.current = false;
            setLevel(dragStartLevel.current);
            presenter.setLevel(dragStartLevel.current);
          }
        }}
      />
    </div>
  );
}

function DriverRow({ scope, t }: DriverRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const [pending, setPending] = useState(false);
  if (!snapshot.enabled) return null;

  const options: { value: DriverMode; label: string }[] = [
    { value: "manual", label: t("driver.manual") },
    { value: "composite", label: t("driver.composite") },
    { value: "slideshow", label: t("driver.slideshow") },
  ];

  return (
    <div className="flash-appearance-binding flash-appearance-binding--driver" data-plugin={PACKAGE_ID}>
      <span className="flash-appearance-binding__label">{t("driver.title")}</span>
      {/* Native dropdown so the two driver modes are picked from a menu instead
          of side-by-side segment buttons. The value is kept in step with the
          quick-control DRIVER_SWITCH (same store), and reads of
          `snapshot.driver` above re-render us whenever it changes there. */}
      <select
        className="flash-driver-select"
        id="flash-skin-driver"
        aria-label={t("driver.title")}
        disabled={pending}
        value={snapshot.driver}
        onChange={(event) => {
          const driver = event.currentTarget.value as DriverMode;
          if (pending || snapshot.driver === driver) return;
          setPending(true);
          void scope.setDriver(driver).catch(() => undefined).finally(() => setPending(false));
        }}
      >
        {options.map(({ value, label }) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
    </div>
  );
}

// Slideshow driver view: an auto-play control that advances the level through
// the active group's frames in a loop on a timer. The user can pause/resume and
// tune the per-frame dwell time (速度滑块). It drives the portrait directly
// through the presenter — with no dependence on live inference signals — and,
// like composite, never persists a durable manual level; only the dwell time
// and play state are remembered.
function SlideshowLevelControl({
  presenter,
  axisMax,
  enabled,
  t,
}: {
  presenter: SkinPresenter;
  axisMax: number;
  enabled: boolean;
  t?: (key: string) => string;
}) {
  const [prefs, setPrefs] = useState<SlideshowPrefs>(() => restoreSlideshowPrefs());
  const effectiveMs = clampMs(prefs.ms);
  const [level, setLevel] = useState(0);
  const [leftLevel, setLeftLevel] = useState(0);

  // Apply the current level to the portrait whenever it changes (or on mount,
  // when the slideshow starts from frame one).
  useEffect(() => {
    if (enabled) presenter.setLevel(level);
  }, [level, enabled, presenter]);

  // Left frame application in dual mode: the left portrait rides its OWN
  // leftLevel, applied via setSlideshowLeftFrame (no remap off the shared
  // palette level), so left and right swap on their own paces instead of in
  // lockstep. No-op while dual is off or the left set has no frames.
  const hasLeft = presenter.hasLeftPortrait();
  const leftCount = presenter.getLeftPortraitCount();
  useEffect(() => {
    if (enabled && hasLeft && leftCount > 0) presenter.setSlideshowLeftFrame(leftLevel);
  }, [leftLevel, enabled, hasLeft, leftCount, presenter]);

  // Auto-advance scheduler: re-run for every frame (depends on `level`). A
  // <video> frame is played through once — looping disabled — and advances only
  // on its `ended` event, so the whole clip is watched before moving on. Any
  // other frame (still image or looping GIF) dwells for the configured
  // `effectiveMs` then advances; a GIF loops on its own, so one dwell lets the
  // viewer watch the animation through. `presenter.setLevel()` (the effect
  // above) runs first and synchronously re-attaches the new frame, so
  // getPrimaryFrameNode() below already reflects the current level's media.
  useEffect(() => {
    if (!enabled || !prefs.playing) return;
    const nextLevel = (prev: number) =>
      prefs.shuffle ? randomOtherLevel(prev, axisMax) : (prev >= axisMax ? 0 : prev + 1);
    const node = presenter.getPrimaryFrameNode();
    if (node instanceof HTMLVideoElement) {
      node.loop = false;
      void node.play().catch(() => {});
      const onEnded = () => setLevel(nextLevel);
      node.addEventListener("ended", onEnded);
      return () => {
        node.removeEventListener("ended", onEnded);
        // Restore the pooled element's looping so later consumers are unaffected.
        node.loop = true;
        node.pause();
      };
    }
    const id = window.setTimeout(() => setLevel(nextLevel), effectiveMs);
    return () => window.clearTimeout(id);
  }, [enabled, prefs.playing, effectiveMs, axisMax, presenter, level, prefs.shuffle]);

  // Auto-advance scheduler (LEFT track, dual only): an independent timer that
  // advances leftLevel on its own pace. The left side is applied through
  // setSlideshowLeftFrame, so it never advances in lockstep with the right. A
  // <video> left frame plays through once and advances only on `ended`, exactly
  // like the right track, but on its own schedule.
  useEffect(() => {
    if (!enabled || !prefs.playing || !hasLeft || leftCount === 0) return;
    const leftAxisMax = dividerAxisMax(leftCount);
    const nextLevel = (prev: number) =>
      prefs.shuffle ? randomOtherLevel(prev, leftAxisMax) : (prev >= leftAxisMax ? 0 : prev + 1);
    const node = presenter.getLeftFrameNode();
    if (node instanceof HTMLVideoElement) {
      node.loop = false;
      void node.play().catch(() => {});
      const onEnded = () => setLeftLevel(nextLevel);
      node.addEventListener("ended", onEnded);
      return () => {
        node.removeEventListener("ended", onEnded);
        // Restore the pooled element's looping so later consumers are unaffected.
        node.loop = true;
        node.pause();
      };
    }
    const id = window.setTimeout(() => setLeftLevel(nextLevel), effectiveMs);
    return () => window.clearTimeout(id);
  }, [enabled, prefs.playing, effectiveMs, hasLeft, leftCount, presenter, leftLevel, prefs.shuffle]);

  // Persist dwell + play state across reloads.
  useEffect(() => {
    try {
      localStorage.setItem(SLIDESHOW_KEY, JSON.stringify({ ms: effectiveMs, playing: prefs.playing, shuffle: prefs.shuffle === true }));
    } catch {
      // storage may be unavailable
    }
  }, [effectiveMs, prefs.playing, prefs.shuffle]);

  const secondsLabel = `${(effectiveMs / 1000).toFixed(1)}s`;
  return (
    <div
      className="flash-level-control flash-level-control--slideshow"
      data-plugin={PACKAGE_ID}
      data-state="ready"
    >
      <div className="flash-slideshow">
        <button
          type="button"
          className="flash-slideshow__toggle"
          disabled={!enabled}
          aria-pressed={prefs.playing}
          onClick={() => setPrefs((prev) => ({ ...prev, playing: !prev.playing }))}
        >
          {prefs.playing ? (t ? t("slideshow.pause") : "暂停") : (t ? t("slideshow.play") : "继续")}
        </button>
        <label className="flash-slideshow__speed" title={t ? t("slideshow.speedHint") : "每张停留时长"}>
          <span>{t ? t("slideshow.speed") : "速度"}</span>
          <input
            type="range"
            min={SLIDESHOW_MIN_MS}
            max={SLIDESHOW_MAX_MS}
            step={SLIDESHOW_STEP_MS}
            value={effectiveMs}
            aria-label={t ? t("slideshow.speed") : "速度"}
            onChange={(event) => {
              const next = Number(event.currentTarget.value);
              setPrefs((prev) => ({ ...prev, ms: clampMs(Number.isFinite(next) ? next : NaN) }));
            }}
          />
          <b>{secondsLabel}</b>
        </label>
        <button
          type="button"
          className="flash-slideshow__toggle flash-slideshow__shuffle"
          disabled={!enabled}
          aria-pressed={prefs.shuffle === true}
          title={t ? t("slideshow.shuffleHint") : "每次切换到随机一帧（不按顺序）"}
          onClick={() => setPrefs((prev) => ({ ...prev, shuffle: prev.shuffle !== true }))}
        >
          {t ? t("slideshow.shuffle") : "随机"}
        </button>
      </div>
    </div>
  );
}

// Composite driver view: a read-only slider acting as a live gauge. The shown
// level is recomputed from the weighted projection signals whenever a signal or
// the user weights change, and applied through the presenter — never persisted.
// Because this is a separate component, the useProjection calls below are
// unconditional and safe even though the driver itself is chosen at runtime.
function CompositeLevelControl({
  useProjection,
  weights,
  committedLevel,
  presenter,
  load,
  enabled,
  locale,
  t,
  sessionId,
}: {
  useProjection: ProjectionApi;
  weights: WeightsStore;
  committedLevel: number;
  presenter: SkinPresenter;
  load: () => void;
  enabled: boolean;
  locale?: LocaleFaceLike | null;
  t?: (key: string) => string;
  sessionId?: string;
}) {
  const weightsSnapshot = useSyncExternalStore(
    (listener) => weights.subscribe(listener),
    () => weights.getSnapshot(),
  );
  // 订阅活动语言:切换语言时重渲染,让公式短标与得分/帧文案随之中英切换。
  useSyncExternalStore(
    (listener) => (locale?.subscribe ? locale.subscribe(listener) : () => undefined),
    () => (locale?.getSnapshot ? locale.getSnapshot() : { active: "" }),
  );
  const sessionStats = useProjection("sessionStats") as SessionStatsProjection | null | undefined;
  const tokenUsage = useProjection("tokenUsage") as TokenUsageProjection | null | undefined;
  const contextPressure = useProjection("contextPressure") as ContextPressureProjection | null | undefined;
  const compactionProj = useProjection("flash-skin-compaction") as FlashSkinCompactionProjection | null | undefined;
  const skillProj = useProjection("flash-skin-skill") as FlashSkinSkillProjection | null | undefined;

  const outputTokens = tokenUsage?.outputTokens;
  const pressureTokens = contextPressure?.projectedTokens ?? contextPressure?.pressureTokens;
  const contextWindow = contextPressure?.contextWindow;
  const turns = sessionStats?.turns;
  const decodeTokens = sessionStats?.decodeTokens;
  const decodeMs = sessionStats?.decodeMs;

  const normalized = normalizeWeights(weightsSnapshot);
  const tuning = weights.getTuning();
  const formulaMode = weights.getFormulaMode();
  const usageF = usageFactor(outputTokens ?? 0, tuning.usageFull);
  const pressureF = contextPressureFactor(pressureTokens, contextWindow, turns);
  const effortF = reasoningEffortFactor(committedLevel);
  const speedBase = tokenSpeedFactor(decodeTokens ?? 0, decodeMs ?? 0, tuning.tpsFull);
  const decodingActive = decodeTokens != null && Number.isFinite(decodeTokens) && decodeTokens > 0
    && decodeMs != null && Number.isFinite(decodeMs) && decodeMs > 0;

  // Staleness clock: the projection never resets its decode totals when
  // generation stops, so we track the last time decode data *grew* and tick
  // `now` while the composite gauge is mounted. Once no fresh decode has
  // arrived for the configured grace window, the speed factor decays toward 0
  // over the configured fade window and the composite level relaxes back down
  // instead of pinning at the last run's saturated speed. The clock is only
  // re-armed when the produced-token total actually increases — switching to a
  // different (idle) session re-feeds that session's already-known totals, and
  // re-arming then would falsely spike the speed gauge on an idle conversation.
  const [now, setNow] = useState(() => Date.now());
  const lastDecodeAt = useRef<number | null>(null);
  const lastDecodeTokens = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(id);
  }, [enabled]);
  useEffect(() => {
    // Only a genuine increase in produced tokens marks fresh decoding. The
    // projection's totals persist after generation stops (and across a session
    // switch), so comparing against the last-seen count keeps the clock from
    // being armed by stale/replayed history.
    const hasTokens = decodeTokens !== null && Number.isFinite(decodeTokens);
    const prev = lastDecodeTokens.current;
    lastDecodeTokens.current = hasTokens ? decodeTokens : null;
    if (!decodingActive || !hasTokens) return;
    // The first measurement (prev === null) is treated as history, not growth —
    // arming on it would falsely spike the gauge right after switching to an
    // idle session that merely has past produced tokens. Only a real increase
    // past an established baseline re-arms the clock.
    if (prev !== null && decodeTokens !== null && decodeTokens > prev) {
      lastDecodeAt.current = Date.now();
    }
  }, [decodingActive, decodeTokens, decodeMs]);
  const speedF = speedBase > 0 && lastDecodeAt.current != null
    ? speedBase * freshnessDecay(now - lastDecodeAt.current, tuning.graceMs, tuning.fadeMs)
    : 0;

  // Compaction (压缩) pulse: a compaction briefly lifts the composite level.
  // Two sources feed the same pulse stamp, never both at once:
  //   1. Real event clock (`compactionProj`, key `flash-skin-compaction`): the
  //      plugin's server side folds every completed `compaction/summary` event
  //      into the host projection, which re-renders us with a fresh `seq` and
  //      `atWallMs`. A new finite `seq` with a positive finite `atWallMs` is the
  //      authoritative, host-verified signal — each completed compaction stamps
  //      exactly one pulse.
  //   2. Heuristic fallback (projected pressure drop): used only when the host
  //      has no `sessionProjections` seam (`!compactionProj`), so the plugin
  //      still shows the pulse on standalone hosts — never both, never a crash.
  // The stamp is a wall-clock ms on the same render clock (`now`) — no extra
  // timer — and decays over a few seconds, adding a fixed COMPACTION_SCORE_BONUS
  // directly onto the weighted score (a separate 加分项).
  const lastPressureRef = useRef<number | null>(null);
  const compactionPulseAtRef = useRef<number | null>(null);
  const lastCompactionSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) {
      lastPressureRef.current = null;
      compactionPulseAtRef.current = null;
      lastCompactionSeqRef.current = null;
      return;
    }
    // Real-event clock takes priority whenever the projection reads as present.
    const hasProjection =
      compactionProj !== null && compactionProj !== undefined
      && typeof compactionProj === "object";
    if (hasProjection) {
      const seq = compactionProj.seq;
      const atWallMs = compactionProj.atWallMs;
      const fresh =
        seq !== null && seq !== undefined && Number.isInteger(seq) && seq >= 0
        && atWallMs !== null && atWallMs !== undefined
        && Number.isFinite(atWallMs) && atWallMs > 0
        && lastCompactionSeqRef.current !== seq;
      if (fresh) {
        lastCompactionSeqRef.current = seq;
        compactionPulseAtRef.current = Math.min(atWallMs, Date.now());
      }
      return;
    }
    // Heuristic fallback (no seam): a sharp relative drop in projected context
    // tokens marks a compaction. Stale/unmounted reads are ignored (finite
    // guards). This path is skipped entirely when the real clock is present.
    if (pressureTokens === undefined || pressureTokens === null || !Number.isFinite(pressureTokens)) {
      lastPressureRef.current = null;
      return;
    }
    const prev = lastPressureRef.current;
    lastPressureRef.current = pressureTokens;
    if (
      prev !== null && Number.isFinite(prev) && prev > 0
      && pressureTokens < prev * (1 - COMPACTION_DROP_RATIO)
    ) {
      compactionPulseAtRef.current = Date.now();
    }
  }, [enabled, pressureTokens, compactionProj]);
  const compactionF = contextCompactionFactor(compactionPulseAtRef.current, now);
  // Skill (技能) pulse: reuses the exact real-event clock shape as compaction,
  // but there is deliberately NO heuristic fallback — skill usage has no cheap
  // analogue in the standard projections, and fabricating one would violate the
  // "real signal OR nothing, never a crash" rule. When the host has no
  // `flash-skin-skill` projection (no seam) the stamp stays null and
  // SKILL_SCORE_BONUS contributes 0, so an untouched install reads the flat
  // level — graceful degradation. Each fresh seq from the server folds one
  // skill-usage pulse, stamped on the same `now` render clock it decays over.
  const skillPulseAtRef = useRef<number | null>(null);
  const lastSkillSeqRef = useRef<number | null>(null);
  useEffect(() => {
    if (!enabled) {
      skillPulseAtRef.current = null;
      lastSkillSeqRef.current = null;
      return;
    }
    const hasProjection =
      skillProj !== null && skillProj !== undefined && typeof skillProj === "object";
    if (!hasProjection) return;
    const seq = skillProj.seq;
    const atWallMs = skillProj.atWallMs;
    const fresh =
      seq !== null && seq !== undefined && Number.isInteger(seq) && seq >= 0
      && atWallMs !== null && atWallMs !== undefined
      && Number.isFinite(atWallMs) && atWallMs > 0
      && lastSkillSeqRef.current !== seq;
    if (fresh) {
      lastSkillSeqRef.current = seq;
      skillPulseAtRef.current = Math.min(atWallMs, Date.now());
    }
  }, [enabled, skillProj]);
  const skillF = contextSkillFactor(skillPulseAtRef.current, now);
  // Compaction bonus: 压缩 is NOT a configurable weight. It lands as a separate
  // direct add-on on top of the weighted score, and only while a fresh pulse is
  // live (compactionF > 0): contribution = COMPACTION_SCORE_BONUS × pulse.
  // The value that actually picks the level/frame is combined = weighted + bonus.
  const wBase =
    normalized.usage * usageF
    + normalized.pressure * pressureF
    + normalized.effort * effortF
    + normalized.speed * speedF;
  const compBonus = COMPACTION_SCORE_BONUS * compactionF;
  // Skill bonus: like compaction, 技能 is NOT a configurable weight — it is a
  // separate direct add-on (加分项) landing on top of the weighted score only
  // while a fresh pulse is live (skillF > 0): contribution = SKILL_SCORE_BONUS
  // × pulse. Both bonuses ride the same held `combined` value.
  const skillBonus = SKILL_SCORE_BONUS * skillF;
  const combined = wBase + compBonus + skillBonus;
  const compActive = compactionF > 0;
  const skillActive = skillF > 0;
  // Idle-score hold: the host only surfaces projections for the *active*
  // conversation, so switching to a stopped/idle session re-feeds no real
  // usage/pressure/speed data and the raw weighted score would collapse to 0
  // (frame 0, the first image). Each session's last real composite score is
  // persisted per-session (see COMPOSITE_SCORE_KEY); while any live source
  // contributes (combined > 0) we keep syncing it in real time and write it
  // through for this session; once every source drops away (combined == 0,
  // i.e. we are looking at a stopped session with no live data) the displayed
  // score is restored from that session's own persisted value instead of
  // jumping back to the first frame. The portrait/palette ride
  // `displayScore`; the true live `combined` still feeds fresh syncs the
  // moment a source comes back.
  const compositeScoresRef = useRef<Record<string, number> | null>(null);
  const compositeScores = () => {
    if (compositeScoresRef.current === null) {
      compositeScoresRef.current = readCompositeScoreStore();
    }
    return compositeScoresRef.current;
  };
  const hasLive = Number.isFinite(combined) && combined > 0;
  // Persist this session's last real composite score while live signals are
  // present, so a later switch back to this (now stopped) session restores its
  // own actual score instead of collapsing to frame 0. Writes are idempotent.
  useEffect(() => {
    if (!sessionId || !(Number.isFinite(combined) && combined > 0)) return;
    const scores = compositeScores();
    if (scores[sessionId] !== combined) {
      scores[sessionId] = combined;
      writeCompositeScoreStore(scores);
    }
  }, [sessionId, combined]);
  const displayScore = hasLive
    ? combined
    : sessionId
      ? compositeScores()[sessionId] ?? 0
      : 0;

  const lastLevelRef = useRef(-1);

  useEffect(() => {
    if (enabled) load();
  }, [enabled, load]);

  useEffect(() => {
    // The level rides the same held score as the portrait: while live signals
    // feed a real combined value we map that straight onto the group's dynamic
    // frame-axis stop (max(MAX_LEVEL, count)); once the sources drop away
    // (idle session) we stay pinned on the last known score instead of
    // collapsing to 0/first frame. Clamped so the 压缩-bonus can never push past
    // the axis max. The shell switch, portrait frame and slider all share this
    // one scale.
    const axisMax = dividerAxisMax(presenter.getPortraitCount());
    const next = Math.max(
      0,
      Math.min(Math.max(axisMax, 1), Math.round(displayScore * axisMax)),
    );
    // Palette rides the rounded frame-axis grip (light/dark shell decision);
    // only ever push it when the integer stop actually changes.
    if (lastLevelRef.current !== next) {
      lastLevelRef.current = next;
      presenter.setLevel(next);
    }
    if (presenter.isEnabled()) {
      // Portrait rides the held composite score, mapped straight onto the
      // group's N frames — so all N are reachable, not just the stops of a
      // fixed 0..MAX_LEVEL.
      presenter.setPortraitScore(displayScore);
    }
  }, [
    presenter,
    weightsSnapshot,
    usageF,
    pressureF,
    effortF,
    speedF,
    compactionF,
    compBonus,
    combined,
    displayScore,
  ]);

  const count = presenter.getPortraitCount();
  const w = normalized;
  // 综合加权拿去取帧的是「加权得分 + 压缩加分项」的合计(displayScore):0..1 连续
  // 得分线性落到组内 N 帧,没有 6 挡这一层。
  const frame = count > 0 ? frameIndexForScore(displayScore, count) : 0;
  // 数值格式:去掉小数末尾的多余 0(0.30 → 0.3、0.00 → 0),省空间又直观。
  const fmt = (n: number) => Number(n.toFixed(2)).toString();
  // 落帧刻度:直接取「帧数」——0..1 得分 × count 映射到组内帧,与 frameIndexForScore
  // 同一个量纲(见 logic.ts);没有肖像组(count≤1)时退回 MAX_LEVEL 作为兜底刻度。
  const displayScale = count > 1 ? count : MAX_LEVEL;
  // 每路「权重 × 因子」即该维度的加权贡献,四路求和得到 0..1 的加权得分 base,
  // 这正是取帧与推滑杆所依据的真实算式(见 weightedLevel/compositeLevel):
  //   base   = Σ 权重·因子(0..1)
  //   score  = base + 压缩加分(0..1)
  //   frame  = frameIndexForScore(score, count) → 组内第几帧
  // 因子已归一化到 0..1,贡献相加不回缩放,公式可直接与上面的得分/帧核对。
  // 每路只展示计算后的贡献值 权重×因子(0..1);「权重·因子=」的展开放在该路
  // tooltip 里,悬停可核对,正文保持精简。
  const part = (weight: number, factor: number) => fmt(weight * factor);
  // 公式行里给每路加名称短标,方便直接读懂每项是哪个维度。短标随活动语言
  // 中英切换(用量/压力/推理/速度 ↔ Usage/Pressure/Reasoning/Speed)。
  const terms: Array<[string, string, number, number]> = [
    [t ? t("weights.usageShort") : "用量", "usage", w.usage, usageF],
    [t ? t("weights.pressureShort") : "压力", "pressure", w.pressure, pressureF],
    [t ? t("weights.effortShort") : "推理", "effort", w.effort, effortF],
    [t ? t("weights.speedShort") : "速度", "speed", w.speed, speedF],
  ];

  const label = (key: string, fallback: string) => (t ? t(key) : fallback);

  // 公式展示方式(详情页配置里可选):full=每一路明细全展开;compact=只留加权
  // 和与加分、隐藏每路明细;hidden=连算式片段都隐藏,只保留落帧结果。
  const showTerms = formulaMode === "full";
  const showSummary = formulaMode !== "hidden";

  return (
    <div
      className="flash-level-control flash-level-control--composite"
      data-plugin={PACKAGE_ID}
      data-state="ready"
      title={label("driver.composite", "综合加权")}
    >
      <output className="flash-level-control__gauge" aria-hidden="true">
        <span className="flash-level-control__formula" title={`真实算式:得分 = Σ(权重×因子) + 技能加分 + 压缩加分,再映射到组内 ${count > 0 ? `${count} 帧` : "帧"}`}>
          {showTerms && terms.map(([label, id, weight, factor], index) => (
            <Fragment key={id}>
              <span className="flash-level-control__term" title={`${label}:权重 ${fmt(weight)} × 因子 ${fmt(factor)} = 贡献 ${fmt(weight * factor)}`}>
                <b>{label}</b>
                <span className="flash-level-control__part">{part(weight, factor)}</span>
              </span>
              {index < terms.length - 1 && <i className="flash-level-control__plus" title="各维度贡献相加">+</i>}
            </Fragment>
          ))}
          {/* 等号:完整模式保持「=」连接明细与结果;简要模式(compact)没有明细行,
              以「加权得分」标签开头,替换掉最前面的「=」。hidden 模式整体不渲染。 */}
          {showSummary && (formulaMode === "compact"
            ? <span className="flash-level-control__eq-label">{label("weights.weightedScore", "加权得分")}</span>
            : <i className="flash-level-control__eq">=</i>)}
          {showSummary && (
            <span className="flash-level-control__sum" title={`加权得分 = ${fmt(wBase)} (0..1)`}>{fmt(wBase)}</span>
          )}
          {/* 技能脉冲加分块:只有技能脉冲激活(skillF > 0)才出现,以脉冲时间戳
           * 为 key 重播弹入动效(与压缩块一致);平时整体隐藏,保持公式精简。 */}
          {showSummary && skillActive && (
            <Fragment>
              <i className="flash-level-control__plus">+</i>
              <span
                key={`skill-${skillPulseAtRef.current ?? 0}`}
                className="flash-level-control__pulse flash-level-control__pulse--skill"
                title={`技能脉冲激活:加权 ${fmt(wBase)} + 技能加分 ${fmt(skillBonus)} = 最终得分 ${fmt(displayScore)}`}
              >
                <span className="flash-level-control__pop">
                  <span className="flash-level-control__term flash-level-control__term--bonus" title={`技能加分 = 加分系数 ${fmt(SKILL_SCORE_BONUS)} × 技能脉冲 ${fmt(skillF)} = ${fmt(skillBonus)}`}>
                    <b>{t ? t("weights.skillShort") : "技能"}</b>
                    <span className="flash-level-control__bonus">{fmt(skillBonus)}</span>
                  </span>
                </span>
              </span>
            </Fragment>
          )}
          {/* 压缩脉冲加分块:脉冲激活时整段作为高亮「加分块」凸显,以脉冲时间戳为
           * key 重播弹入动效,让转瞬即逝的加分更容易被注意到;平时整体隐藏。 */}
          {showSummary && compActive && (
            <Fragment>
              <i className="flash-level-control__plus">+</i>
              <span
                key={`pulse-${compactionPulseAtRef.current ?? 0}`}
                className="flash-level-control__pulse"
                title={`压缩脉冲激活:加权 ${fmt(wBase)} + 压缩加分 ${fmt(compBonus)} = 最终得分 ${fmt(displayScore)}`}
              >
                <span className="flash-level-control__pop">
                  <span className="flash-level-control__term flash-level-control__term--bonus" title={`压缩加分 = 加分系数 ${fmt(COMPACTION_SCORE_BONUS)} × 压缩脉冲 ${fmt(compactionF)} = ${fmt(compBonus)}`}>
                    <b>{t ? t("weights.compactionShort") : "压缩"}</b>
                    <span className="flash-level-control__bonus">{fmt(compBonus)}</span>
                  </span>
                </span>
              </span>
            </Fragment>
          )}
          {/* 最终得分:任一脉冲激活时以「= 最终得分」收尾,展示含全部加分的
             * combined 值;无任何脉冲时保持原来的「加权得分」收尾。 */}
          {showSummary && (skillActive || compActive) && (
            <Fragment>
              <i className="flash-level-control__eq">=</i>
              <span className="flash-level-control__sum" title={`最终得分 = 加权 ${fmt(wBase)}${skillActive ? ` + 技能 ${fmt(skillBonus)}` : ""}${compActive ? ` + 压缩 ${fmt(compBonus)}` : ""} = ${fmt(displayScore)} (0..1)`}>{fmt(displayScore)}</span>
            </Fragment>
          )}
          {/* 落帧映射的最终结果:只显示当前帧位,不再展示「加权得分 × 帧数」的中间算式。
             * 该箭头衔接算式与落帧结果,在「隐藏算式」模式下不渲染。 */}
          {showSummary && <i className="flash-level-control__arrow">→</i>}
          <span className="flash-level-control__score" title={`得分 ${fmt(displayScore * displayScale)} · 帧 ${count > 0 ? `${frame + 1}/${count}` : "—"} (由 ${fmt(displayScore)} × ${displayScale} 帧映射)`}>
            {label("weights.score", "得分")} {fmt(displayScore * displayScale)}· {label("weights.frame", "帧")} {count > 0 ? `${frame + 1}/${count}` : "—"}
          </span>
        </span>
      </output>
    </div>
  );
}

interface LocaleFaceLike {
  subscribe(listener: () => void): () => void;
  getSnapshot(): { active: string };
}

interface PortraitSetRowProps {
  scope: PreferenceStore;
  presenter: SkinPresenter;
  /** flash-skin volatile 配置表单（可缺失/未就绪）。 */
  form?: FlashSkinConfigForm<PortraitGroupsConfig> | null;
  /** Host locale service — 渲染期读取活动语言以解析中英文名称。 */
  locale?: LocaleFaceLike | null;
  t: (key: string) => string;
}

// 人物肖像选择行：组的身份（set id + 中英文名称）完全来自可配置的
// portraitGroups，订阅配置表单以实时反映详情页的改名；名称按活动语言在渲染
// 期解析（中文界面中文名、英文界面英文名），语言切换通过 locale face 触发
// 重渲染。未写入过配置时回落单一默认身份（DEFAULT_PORTRAIT_SET）。
function PortraitSetRow({ scope, presenter, form, locale, t }: PortraitSetRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const groupsSnapshot = useSyncExternalStore(
    (listener) => (form?.subscribe ? form.subscribe(listener) : () => undefined),
    () => (form?.getSnapshot ? form.getSnapshot() : undefined),
  );
  const localeSnapshot = useSyncExternalStore(
    (listener) => (locale?.subscribe ? locale.subscribe(listener) : () => undefined),
    () => (locale?.getSnapshot ? locale.getSnapshot() : { active: "" }),
  );
  const [pending, setPending] = useState(false);
  if (!snapshot.enabled) return null;

  const configured =
    groupsSnapshot?.status === "ready"
      ? ((groupsSnapshot.value as { portraitGroups?: readonly PortraitGroupConfig[] } | undefined)?.portraitGroups ?? [])
      : [];
  // Same source-resolution as the quick-panel options: prefer the localStorage
  // mirror when it holds groups, so sets the Host write refused (kept only in
  // the local fallback) still surface here in general settings. Without this
  // the row would fall back to `default` and the portrait list would read empty.
  const source = resolvePortraitGroups(configured);
  const sets = (source.length > 0 ? source : [DEFAULT_PORTRAIT_SET]).map((set) => ({
    id: set.id,
    label: setDisplayName(set, localeSnapshot.active),
    darkLevel: (set as PortraitGroupConfig).darkLevel,
    frames: setFrames(set),
  }));

  return (
    <section className="flash-portrait-set" data-plugin={PACKAGE_ID}>
      <div className="flash-portrait-set__label">{t("appearance")}</div>
      <div className="flash-appearance-sets" role="radiogroup" aria-label={t("appearance")}>
        {sets.map((set) => {
          const selected = snapshot.set === set.id;
          const frames = set.frames;
          return (
            <button
              type="button"
              key={set.id}
              role="radio"
              aria-checked={selected}
              className={
                selected
                  ? "flash-appearance-choice flash-appearance-choice--on"
                  : "flash-appearance-choice"
              }
              disabled={pending}
              onClick={() => {
                if (pending) return;
                setPending(true);
                void presenter.choose(set.id).catch(() => undefined).finally(() => setPending(false));
              }}
            >
              <span className="flash-appearance-choice__identity">
                <span className="flash-appearance-choice__icon" aria-hidden="true">◈</span>
                <span className="flash-appearance-choice__label">{set.label}</span>
              </span>
              {frames.length > 0 && (
                <span className="flash-appearance-choice__filmstrip" aria-hidden="true">
                  {frames.map((url, index) => (
                    <Fragment key={index}>
                      {index === boundaryForDarkLevel(frames.length, set.darkLevel ?? MAX_LEVEL - 1) && (
                        <span className="flash-appearance-choice__divider" title={t("dividerHint")} />
                      )}
                      <img
                        className="flash-appearance-choice__frame"
                        src={url}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        onError={(event) => {
                          // Drop a broken frame from the strip.
                          event.currentTarget.style.display = "none";
                        }}
                      />
                    </Fragment>
                  ))}
                  {boundaryForDarkLevel(frames.length, set.darkLevel ?? MAX_LEVEL - 1) >= frames.length && (
                    <span className="flash-appearance-choice__divider" title={t("dividerHint")} />
                  )}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </section>
  );
}

interface DualModeRowProps {
  scope: PreferenceStore;
  presenter: SkinPresenter;
  t: (key: string) => string;
}

// 通用设置里的「左右双人物」开关行：与快捷面板的 DUAL_SWITCH 同源，读写都经
// scope（持久化到 localStorage DUAL_KEY）。皮肤未启用时不显示。渲染为宿主原生
// switch 语义按钮，样式沿用 .flash-appearance-binding 行布局。
function DualModeRow({ scope, presenter, t }: DualModeRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const [pending, setPending] = useState(false);
  if (!snapshot.enabled) return null;

  return (
    <div
      className="flash-appearance-binding flash-appearance-binding--dual"
      data-plugin={PACKAGE_ID}
    >
      <span className="flash-appearance-binding__label">{t("dual")}</span>
      <span
        className="flash-dual-switch"
        title={t("dualHint")}
        aria-hidden="true"
      >
        <button
          type="button"
          role="switch"
          aria-checked={snapshot.dual}
          className={
            snapshot.dual
              ? "flash-dual-switch__track flash-dual-switch__track--on"
              : "flash-dual-switch__track"
          }
          disabled={pending}
          aria-label={t("dualHint")}
          onClick={() => {
            if (pending) return;
            setPending(true);
            const next = !snapshot.dual;
            // 与快捷面板 DUAL_SWITCH 保持同一写路径：presenter 更新运行时（建/拆
            // 左侧帧），scope 落 localStorage 持久化，二者独立、需同时调用。
            presenter.setDual(next);
            void scope.setDual(next).catch(() => undefined).finally(() => setPending(false));
          }}
        >
          <span className="flash-dual-switch__thumb" />
        </button>
      </span>
    </div>
  );
}

interface FlipModeRowProps {
  scope: PreferenceStore;
  presenter: SkinPresenter;
  t: (key: string) => string;
}

// 通用设置里的「翻转显示」选择行：独立于左右双图（dual）开关，纯粹对已渲染的
// 帧施加水平镜像（scaleX(-1)）。副图判据看现有 dual 开关——dual 开启时提供四档
// （右侧/左侧/两侧/关闭），dual 关闭（无副图）则只有「开启/关闭」两档（开启=翻转
// 主图右侧）。读写经 presenter.setFlip + scope 持久化（FLIP_KEY），与快捷面板
// FLIP_SWITCH 同源。
function FlipModeRow({ scope, presenter, t }: FlipModeRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const [pending, setPending] = useState(false);
  if (!snapshot.enabled) return null;

  // 有副图（dual 开）→ 四档；无副图（dual 关）→ 两档（开启=right, 关闭=off）。
  const hasLeft = snapshot.dual;
  const flip = presenter.getFlipMode();
  const options: { value: FlipMode; label: string }[] = hasLeft
    ? [
        { value: "right", label: t("flip.right") },
        { value: "left", label: t("flip.left") },
        { value: "both", label: t("flip.both") },
        { value: "off", label: t("flip.off") },
      ]
    : [
        { value: "right", label: t("flip.on") },
        { value: "off", label: t("flip.off") },
      ];

  return (
    <div className="flash-appearance-binding flash-appearance-binding--flip" data-plugin={PACKAGE_ID}>
      <span className="flash-appearance-binding__label">{t("flip")}</span>
      <select
        className="flash-driver-select"
        id="flash-skin-flip"
        aria-label={t("flip")}
        title={t("flipHint")}
        disabled={pending}
        value={flip}
        onChange={(event) => {
          const next = event.currentTarget.value as FlipMode;
          if (pending || flip === next) return;
          setPending(true);
          // 与快捷面板 FLIP_SWITCH 同一写路径：presenter 更新运行时（data-flip 属性
          // 驱动 skin.css 镜像），scope 落 localStorage 持久化，二者独立、需同时调用。
          presenter.setFlip(next);
          void scope.setFlip(next).catch(() => undefined).finally(() => setPending(false));
        }}
      >
        {options.map(({ value, label }) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
    </div>
  );
}

interface LeftSetRowProps {
  scope: PreferenceStore;
  presenter: SkinPresenter;
  /** flash-skin volatile 配置表单（可缺失/未就绪）。 */
  form?: FlashSkinConfigForm<PortraitGroupsConfig> | null;
  /** Host locale service — 渲染期读取活动语言以解析中英文名称。 */
  locale?: LocaleFaceLike | null;
  t: (key: string) => string;
}

// 通用设置里的「次人物（左侧）」选择行：结构同 PortraitSetRow，但绑定到左侧
// 槽位。仅当皮肤启用且双人物开启时显示；选择经 presenter.setLeftSet + scope
// 持久化（localStorage LEFT_SET_KEY），与快捷面板的 LEFT_SET 开关同源。
function LeftSetRow({ scope, presenter, form, locale, t }: LeftSetRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  const groupsSnapshot = useSyncExternalStore(
    (listener) => (form?.subscribe ? form.subscribe(listener) : () => undefined),
    () => (form?.getSnapshot ? form.getSnapshot() : undefined),
  );
  const localeSnapshot = useSyncExternalStore(
    (listener) => (locale?.subscribe ? locale.subscribe(listener) : () => undefined),
    () => (locale?.getSnapshot ? locale.getSnapshot() : { active: "" }),
  );
  const [pending, setPending] = useState(false);
  if (!snapshot.enabled || !snapshot.dual) return null;

  const configured =
    groupsSnapshot?.status === "ready"
      ? ((groupsSnapshot.value as { portraitGroups?: readonly PortraitGroupConfig[] } | undefined)?.portraitGroups ?? [])
      : [];
  // Same source-resolution as the primary row / quick-panel options: honor the
  // localStorage mirror so sets kept only locally (refused Host writes) still
  // show up in the left-set list.
  const source = resolvePortraitGroups(configured);
  const sets = (source.length > 0 ? source : [DEFAULT_PORTRAIT_SET]).map((set) => ({
    id: set.id,
    label: setDisplayName(set, localeSnapshot.active),
  }));

  return (
    <section className="flash-portrait-set" data-plugin={PACKAGE_ID}>
      <div className="flash-portrait-set__label">{t("leftSet")}</div>
      <div className="flash-appearance-sets" role="radiogroup" aria-label={t("leftSet")}>
        {sets.map((set) => {
          const selected = snapshot.leftSet === set.id;
          return (
            <button
              type="button"
              key={set.id}
              role="radio"
              aria-checked={selected}
              className={
                selected
                  ? "flash-appearance-choice flash-appearance-choice--on"
                  : "flash-appearance-choice"
              }
              disabled={pending}
              onClick={() => {
                if (pending) return;
                setPending(true);
                // 与快捷面板 LEFT_SET 开关同源：presenter 更新运行时左侧人物组，
                // scope 落 localStorage 持久化，二者独立、需同时调用。
                presenter.setLeftSet(set.id);
                void scope.setLeftSet(set.id).catch(() => undefined)
                  .finally(() => setPending(false));
              }}
            >
              <span className="flash-appearance-choice__identity">
                <span className="flash-appearance-choice__icon" aria-hidden="true">◈</span>
                <span className="flash-appearance-choice__label">{set.label}</span>
              </span>
            </button>
          );
        })}
      </div>
    </section>
  );
}

interface AppearanceSliderRowProps {
  scope: PreferenceStore;
  presenter: SkinPresenter;
  t: (key: string) => string;
  titleKey: string;
  min: number;
  max: number;
  /** Live-read of the persisted strength from the presenter (single source). */
  get: () => number;
  /** Persist + apply a new strength through the presenter (same path as the
   *  dsh-flash quick-panel switches). */
  set: (value: number) => void;
  format: (value: number) => string;
}

// 通用设置里的浓度/大小滑杆行（文字背景浓度、人物显示大小、幕布强度）：与快捷面板
// 对应的 dsh-flash 开关同源——presenter 更新运行时（CSS 变量）并落 localStorage 持久
// 化。订阅 scope 以在皮肤关闭/重开时隐藏；另外订阅 presenter 的外观变更，确保在快捷
// 面板调整后本行也跟着刷新（外观字段不在 scope 内，故需单独监听）。
function AppearanceSliderRow({
  scope,
  presenter,
  t,
  titleKey,
  min,
  max,
  get,
  set,
  format,
}: AppearanceSliderRowProps) {
  const snapshot = useSyncExternalStore(
    (listener) => scope.subscribe(listener),
    () => scope.getSnapshot(),
  );
  // 用 state 计数驱动重渲染：presenter 的 localStorage 外观字段变化时无 scope 通知，
  // 通过 presenter.subscribe 收到后 bump 版本即可就地刷新取值。
  const [, setVersion] = useState(0);
  // presenter.subscribe 返回取消函数，交给 useEffect 清理即可。
  useEffect(() => presenter.subscribe(() => setVersion((version) => version + 1)), [presenter]);
  if (!snapshot.enabled) return null;

  const value = Math.min(max, Math.max(min, Math.round(get())));
  const title = t(titleKey);

  return (
    <div
      className="flash-appearance-binding flash-appearance-binding--slider"
      data-plugin={PACKAGE_ID}
    >
      <div className="flash-appearance-binding__row">
        <span className="flash-appearance-binding__label">{title}</span>
        <output className="flash-appearance-binding__value">{format(value)}</output>
      </div>
      <input
        className="flash-appearance-binding__range"
        type="range"
        min={min}
        max={max}
        step={1}
        value={value}
        aria-label={title}
        aria-valuetext={format(value)}
        onInput={(event) => {
          set(Number(event.currentTarget.value));
        }}
        onChange={(event) => {
          set(Number(event.currentTarget.value));
        }}
      />
    </div>
  );
}

// 通用设置里的「文字背景浓度」行：绑定 presenter.textBg 读写（TEXT_BG_KEY）。
function TextBgRow(props: Omit<AppearanceSliderRowProps, "titleKey" | "min" | "max" | "get" | "set" | "format">) {
  return (
    <AppearanceSliderRow
      {...props}
      titleKey="textBg.title"
      min={TEXT_BG_MIN}
      max={TEXT_BG_MAX}
      get={() => props.presenter.getTextBg()}
      set={(value) => props.presenter.setTextBg(value)}
      format={(value) => `${value}%`}
    />
  );
}

// 通用设置里的「人物显示大小」行：绑定 presenter.portraitSize 读写（PORTRAIT_SIZE_KEY）。
function PortraitSizeRow(props: Omit<AppearanceSliderRowProps, "titleKey" | "min" | "max" | "get" | "set" | "format">) {
  return (
    <AppearanceSliderRow
      {...props}
      titleKey="portraitSize.title"
      min={PORTRAIT_SIZE_MIN}
      max={PORTRAIT_SIZE_MAX}
      get={() => props.presenter.getPortraitSize()}
      set={(value) => props.presenter.setPortraitSize(value)}
      format={(value) => `${value}%`}
    />
  );
}

// 通用设置里的「幕布强度」行：绑定 presenter.scrimStrength 读写（SCRIM_STRENGTH_KEY）。
function ScrimStrengthRow(props: Omit<AppearanceSliderRowProps, "titleKey" | "min" | "max" | "get" | "set" | "format">) {
  return (
    <AppearanceSliderRow
      {...props}
      titleKey="scrimStrength.title"
      min={SCRIM_STRENGTH_MIN}
      max={SCRIM_STRENGTH_MAX}
      get={() => props.presenter.getScrimStrength()}
      set={(value) => props.presenter.setScrimStrength(value)}
      format={(value) => `${value}%`}
    />
  );
}

export const inject = [
  "slots",
  "sessions",
  "modelDirectories",
  "locale",
  "theme",
  "configForms",
  // Grant the Host Remote service (and its account namespace) so we can read
  // the signed-in DeepSeek account display name for the community share author.
  // `remote` is provided by the host, not by dsh-flash — declaring it here is
  // the same pattern dsh-client-ui-settings-account uses. Missing here is what
  // made `ctx.remote` throw "cannot get property ... without inject".
  "remote",
  "remote.account",
];

// The active portrait set must survive both a full client (re)boot and any
// store re-creation. The portrait set is scope-only (never written into the
// host theme preference), so localStorage SET_KEY is the persisted source of
// truth; fall back to the first set when it is absent or stale. Legacy ids
// (storm/blaze/frost) from before the rename are normalized on read.
function restoreInitialSet(): string {
  try {
    // Any persisted set id is honored — configured sets may carry arbitrary ids
    // (the detail page can rename them). Legacy ids (storm/blaze/frost) from
    // before the archive-out are normalized to the default set on read.
    const id = normalizeSetId(localStorage.getItem(SET_KEY));
    if (id) return id;
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_PORTRAIT_SET.id;
}

// Restore the driver mode. A leftover "effort" (the removed 跟随推理 mode)
// falls back to the default composite gauge. New installs default to the full
// composite mode.
function restoreDriver(): DriverMode {
  try {
    const raw = localStorage.getItem(DRIVER_KEY);
    if (raw === "manual" || raw === "composite" || raw === "slideshow") return raw;
  } catch {
    // storage may be unavailable
  }
  return "composite";
}

// Restore the secondary (left) portrait set id. Defaults to the fallback
// identity; a dual-mode panel only renders it when a configured group exists.
function restoreLeftSet(): string {
  try {
    const id = normalizeSetId(localStorage.getItem(LEFT_SET_KEY));
    if (id) return id;
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_PORTRAIT_SET.id;
}

// Restore the dual left+right mode gate. Default OFF so existing installs keep
// the classic single (right) portrait unless explicitly enabled.
function restoreDual(): boolean {
  try {
    return localStorage.getItem(DUAL_KEY) === "1";
  } catch {
    // storage may be unavailable
  }
  return false;
}

// Restore the horizontal flip mode. Only known values are accepted; a present
// but unrecognised value falls back to OFF (the standalone-unchanged default).
function restoreFlip(): FlipMode {
  try {
    const raw = localStorage.getItem(FLIP_KEY);
    if (raw === "right" || raw === "left" || raw === "both" || raw === "off") {
      return raw;
    }
  } catch {
    // storage may be unavailable
  }
  return "off";
}

// Restore the text-background blend strength (%). Defaults to DEFAULT_TEXT_BG_STRENGTH;
// a present but non-numeric / out-of-range value snaps back to the default.
function restoreTextBg(): number {
  try {
    const raw = Number(localStorage.getItem(TEXT_BG_KEY));
    if (Number.isFinite(raw)) {
      return Math.min(TEXT_BG_MAX, Math.max(TEXT_BG_MIN, Math.round(raw)));
    }
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_TEXT_BG_STRENGTH;
}

// Restore the backdrop portrait size (%). Defaults to DEFAULT_PORTRAIT_SIZE;
// a present but non-numeric / out-of-range value snaps back to the default.
function restorePortraitSize(): number {
  try {
    const raw = Number(localStorage.getItem(PORTRAIT_SIZE_KEY));
    if (Number.isFinite(raw)) {
      return Math.min(PORTRAIT_SIZE_MAX, Math.max(PORTRAIT_SIZE_MIN, Math.round(raw)));
    }
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_PORTRAIT_SIZE;
}

// Restore the readability-scrim strength (%). Defaults to DEFAULT_SCRIM_STRENGTH;
// a present but non-numeric / out-of-range value snaps back to the default.
function restoreScrimStrength(): number {
  try {
    const raw = Number(localStorage.getItem(SCRIM_STRENGTH_KEY));
    if (Number.isFinite(raw)) {
      return Math.min(SCRIM_STRENGTH_MAX, Math.max(SCRIM_STRENGTH_MIN, Math.round(raw)));
    }
  } catch {
    // storage may be unavailable
  }
  return DEFAULT_SCRIM_STRENGTH;
}

function readWeightsState(): { weights: CompositeWeights; tuning: SpeedTuning; formulaMode: FormulaMode } {
  const fallback: { weights: CompositeWeights; tuning: SpeedTuning; formulaMode: FormulaMode } = {
    weights: { ...DEFAULT_COMPOSITE_WEIGHTS },
    tuning: { ...DEFAULT_SPEED_TUNING },
    formulaMode: DEFAULT_FORMULA_MODE,
  };
  try {
    const raw = localStorage.getItem(WEIGHTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CompositeWeights> & Partial<SpeedTuning> & { formulaMode?: unknown };
      const tuning = normalizeTuning(parsed);
      return {
        weights: normalizeWeights(parsed),
        tuning,
        formulaMode: normalizeFormulaMode(parsed.formulaMode),
      };
    }
  } catch {
    // storage may be unavailable or the JSON may be corrupt
  }
  return fallback;
}

/**
 * Clamp the speed-decay timing parameters to a sane range. A present but
 * non-number / non-finite value falls back to that channel's default.
 */
function normalizeTuning(tuning: Partial<SpeedTuning> | null | undefined): SpeedTuning {
  const clamp = (value: number | undefined, fallback: number): number => (
    Number.isFinite(value) && (value as number) > 0
      ? Math.min(60_000, Math.max(0, value as number))
      : fallback
  );
  // Usage saturation is a token count, speed saturation a rate — different units
  // and ranges than the millisecond grace/fade windows, so clamp them separately.
  const clampPositive = (value: number | undefined, fallback: number, min: number, max: number): number => (
    Number.isFinite(value) && (value as number) > 0
      ? Math.min(max, Math.max(min, value as number))
      : fallback
  );
  return {
    graceMs: clamp(tuning?.graceMs, DEFAULT_SPEED_TUNING.graceMs),
    fadeMs: clamp(tuning?.fadeMs, DEFAULT_SPEED_TUNING.fadeMs),
    usageFull: clampPositive(tuning?.usageFull, DEFAULT_SPEED_TUNING.usageFull, 1, 10_000_000),
    tpsFull: clampPositive(tuning?.tpsFull, DEFAULT_SPEED_TUNING.tpsFull, 100, 1000),
  };
}

function createPreferenceStore(initialSet: string): PreferenceStore {
  let snapshot: SkinSettings = {
    enabled: true,
    set: initialSet ? initialSet : DEFAULT_PORTRAIT_SET.id,
    leftSet: restoreLeftSet(),
    dual: restoreDual(),
    flip: restoreFlip(),
    driver: restoreDriver(),
  };
  const listeners = new Set<() => void>();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== SET_KEY && event.key !== LEFT_SET_KEY && event.key !== DUAL_KEY && event.key !== FLIP_KEY && event.key !== DRIVER_KEY) return;
    const nextSetId = event.key === SET_KEY ? normalizeSetId(event.newValue) : undefined;
    const nextLeftSetId = event.key === LEFT_SET_KEY ? normalizeSetId(event.newValue) : undefined;
    const next = {
      enabled: snapshot.enabled,
      set: event.key === SET_KEY ? (nextSetId ?? snapshot.set) : snapshot.set,
      leftSet: event.key === LEFT_SET_KEY ? (nextLeftSetId ?? snapshot.leftSet) : snapshot.leftSet,
      dual: event.key === DUAL_KEY ? event.newValue === "1" : snapshot.dual,
      flip: event.key === FLIP_KEY
        ? (event.newValue === "right" || event.newValue === "left" || event.newValue === "both" || event.newValue === "off"
          ? event.newValue
          : snapshot.flip)
        : snapshot.flip,
      driver: event.key === DRIVER_KEY && (event.newValue === "manual" || event.newValue === "composite" || event.newValue === "slideshow")
        ? event.newValue
        : snapshot.driver,
    };
    if (next.enabled === snapshot.enabled && next.set === snapshot.set
      && next.leftSet === snapshot.leftSet && next.dual === snapshot.dual
      && next.flip === snapshot.flip
      && next.driver === snapshot.driver) return;
    snapshot = next;
    for (const listener of listeners) listener();
  };
  window.addEventListener("storage", onStorage);
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async set(enabled) {
      if (enabled === snapshot.enabled) return;
      snapshot = { ...snapshot, enabled };
      notify();
    },
    async setSet(setId) {
      if (!setId || setId === snapshot.set) return;
      try {
        localStorage.setItem(SET_KEY, setId);
      } catch {
        // storage may be unavailable
      }
      snapshot = { ...snapshot, set: setId };
      notify();
    },
    async setLeftSet(setId) {
      if (!setId || setId === snapshot.leftSet) return;
      try {
        localStorage.setItem(LEFT_SET_KEY, setId);
      } catch {
        // storage may be unavailable
      }
      snapshot = { ...snapshot, leftSet: setId };
      notify();
    },
    async setDual(dual) {
      if (dual === snapshot.dual) return;
      try {
        localStorage.setItem(DUAL_KEY, dual ? "1" : "0");
      } catch {
        // storage may be unavailable
      }
      snapshot = { ...snapshot, dual };
      notify();
    },
    async setFlip(flip) {
      if (flip === snapshot.flip) return;
      try {
        localStorage.setItem(FLIP_KEY, flip);
      } catch {
        // storage may be unavailable
      }
      snapshot = { ...snapshot, flip };
      notify();
    },
    async setDriver(driver) {
      if (driver === snapshot.driver) return;
      try {
        localStorage.setItem(DRIVER_KEY, driver);
      } catch {
        // storage may be unavailable
      }
      snapshot = { ...snapshot, driver };
      notify();
    },
    dispose() {
      window.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}

// LocalStorage-backed store for the four composite weights plus the
// speed-decay timing. Mirrors createPreferenceStore: getSnapshot returns a
// stable reference between changes, and cross-tab edits are honoured via the
// storage event. Writes renormalize weights to sum 1 and clamp the timing
// (invalid input falls back to the defaults).
function createWeightsStore(): WeightsStore {
  let state = readWeightsState();
  const listeners = new Set<() => void>();
  const onStorage = (event: StorageEvent) => {
    if (event.key !== WEIGHTS_KEY) return;
    state = readWeightsState();
    for (const listener of listeners) listener();
  };
  window.addEventListener("storage", onStorage);
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const persist = () => {
    try {
      localStorage.setItem(WEIGHTS_KEY, JSON.stringify({
        ...state.weights,
        ...state.tuning,
        formulaMode: state.formulaMode,
      }));
    } catch {
      // storage may be unavailable
    }
  };
  return {
    getSnapshot: () => state.weights,
    getTuning: () => state.tuning,
    getFormulaMode: () => state.formulaMode,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setWeights(weights) {
      const next = normalizeWeights(weights);
      const same = next.usage === state.weights.usage
        && next.pressure === state.weights.pressure
        && next.effort === state.weights.effort
        && next.speed === state.weights.speed;
      if (same) return;
      state = { ...state, weights: next };
      persist();
      notify();
    },
    setTuning(tuning) {
      const next = normalizeTuning({ ...state.tuning, ...tuning });
      const same = next.graceMs === state.tuning.graceMs
        && next.fadeMs === state.tuning.fadeMs
        && next.usageFull === state.tuning.usageFull
        && next.tpsFull === state.tuning.tpsFull;
      if (same) return;
      state = { ...state, tuning: next };
      persist();
      notify();
    },
    setFormulaMode(mode) {
      const next = normalizeFormulaMode(mode);
      if (next === state.formulaMode) return;
      state = { ...state, formulaMode: next };
      persist();
      notify();
    },
    reset() {
      const next = {
        weights: { ...DEFAULT_COMPOSITE_WEIGHTS },
        tuning: { ...DEFAULT_SPEED_TUNING },
        formulaMode: DEFAULT_FORMULA_MODE,
      };
      const same = next.weights.usage === state.weights.usage
        && next.weights.pressure === state.weights.pressure
        && next.weights.effort === state.weights.effort
        && next.weights.speed === state.weights.speed
        && next.tuning.graceMs === state.tuning.graceMs
        && next.tuning.fadeMs === state.tuning.fadeMs
        && next.formulaMode === state.formulaMode;
      if (same) return;
      state = next;
      persist();
      notify();
    },
    dispose() {
      window.removeEventListener("storage", onStorage);
      listeners.clear();
    },
  };
}

// Local-fallback persistence for the portrait groups. The Host-side config
// editor (configForms -> ConfigEditor.edit) refuses writes whose effective
// composed row differs from the proposed `next` under isDeepStrictEqual — the
// "overridden by a home patch" refusal — which is exactly what desktops hit when
// a higher composition layer already declares a config-less row for this plugin.
// To keep skin-group edits usable in that situation, every sanitized write is
// also mirrored into this localStorage slot. Reads prefer the local mirror when
// it holds data so the UI reflects the last user-visible group set even if the
// Host write could not land; when the mirror is empty they fall back to whatever
// the Host form reports. localStorage may be unavailable, so every access is
// guarded and degrades to the Host value.
const PORTRAIT_GROUPS_LOCAL_KEY = "dsh-flash-skin.portraitGroups";

function readLocalPortraitGroups(): PortraitGroupsConfig {
  try {
    const raw = localStorage.getItem(PORTRAIT_GROUPS_LOCAL_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (g): g is PortraitGroupConfig =>
        !!g && typeof g === "object" && Array.isArray(g.images) && typeof (g as PortraitGroupConfig).id === "string",
    );
  } catch {
    return [];
  }
}

function writeLocalPortraitGroups(groups: PortraitGroupsConfig): void {
  try {
    if (groups.length === 0) localStorage.removeItem(PORTRAIT_GROUPS_LOCAL_KEY);
    else localStorage.setItem(PORTRAIT_GROUPS_LOCAL_KEY, JSON.stringify(groups));
  } catch {
    // storage unavailable — Host fallback only
  }
}

// Read-source resolution: prefer the localStorage mirror when it holds groups,
// else fall back to whatever the Host form reports. This keeps the UI (both the
// portrait-groups mirror and the panel options) reflecting the last user-visible
// group set even when the Host-side config write could not land.
function resolvePortraitGroups(hostGroups: readonly PortraitGroupConfig[]): PortraitGroupConfig[] {
  const local = readLocalPortraitGroups();
  if (local.length > 0) return local;
  return (hostGroups as PortraitGroupConfig[]).slice();
}

// -----------------------------------------------------------------------------
// 自定义配置页：肖像皮肤组管理器
//
// 渲染在插件管理页的 plugins.bundle.config 槽位（视图为页面），读写 Host 的
// volatile 设置（entryId: flash-skin）。每次改动都是把整个 portraitGroups
// 数组原子覆写，并带上最近一次快照的修订号作为乐观围栏：若 Host 已推进修订号，
// mutate 会拒绝过期写入，订阅随之把镜像同步回来。写失败（例如 Host 拒绝该
// 命名空间写入）时降级写 localStorage，保证皮肤组改动仍然存活。
// -----------------------------------------------------------------------------

interface PortraitGroupConfig {
  id: string;
  /** 双语前的兜底显示名（默认在中英文栏留空时回退到这里）。 */
  name: string;
  /** 中文显示名（界面为中文时优先）。 */
  zh?: string;
  /** 英文显示名（界面为英文时优先）。 */
  en?: string;
  images: string[];
  // Per-group slider stop (0..dividerAxisMax(group frame count)) at which this
  // set flips to the dark shell. Absent means the default threshold
  // (MAX_LEVEL - 1 on the baseline scale). Never capped at MAX_LEVEL for a
  // group with more frames than that floor.
  darkLevel?: number;
}

type PortraitGroupsConfig = PortraitGroupConfig[];

interface FlashSkinConfigFormSnapshot<T> {
  status: "loading" | "ready" | "unavailable";
  value: T | undefined;
  revision: number | undefined;
  writable: boolean;
}

interface FlashSkinConfigForm<T> {
  getSnapshot(): FlashSkinConfigFormSnapshot<T>;
  subscribe(listener: () => void): () => void;
  mutate(
    ops: readonly { op: "set"; path: readonly string[]; value: unknown }[],
    expectedRevision?: number,
  ): Promise<boolean>;
}

type RemoteAccountMount = {
  account?: {
    getProfile?: (meta: {
      version: string;
      locale: string;
      timezoneOffsetSeconds: number;
    }) => Promise<{
      ok?: boolean;
      value?:
        | { status?: string; value?: { name?: string | null; contact?: string | null } | null }
        | null;
    } | null>;
  };
};

interface FlashSkinConfigCardProps {
  /** 由插件管理页传入的槽位视图。 */
  view?: string;
  /** Host 支持的 "flash-skin" 命名空间配置表单。 */
  form: FlashSkinConfigForm<PortraitGroupsConfig>;
  /** 综合加权模式的四路权重存储。 */
  weights: WeightsStore;
  /** 持久化偏好存储：其 `driver` 决定是否显示「综合加权」相关的公式展示开关。 */
  scope?: PreferenceStore;
  /** 由插件管理页提供、已绑定到本插件语言命名空间的读取器。 */
  t?: (key: string) => string;
  /**
   * Host Remote 服务（经上面的 `inject` 声明授予的 `ctx.remote`）。可选；用于读取
   * 当前登录 DeepSeek 账号的展示名，自动预填社区分享的「作者」。缺失/失败时静默降级，
   * 保持原有手填行为 —— 不依赖 dsh-flash。
   */
  remote?: RemoteAccountMount;
  /** Host locale 服务（`ctx.locale`），用于构造账号读取的平台语言。可选。 */
  locale?: unknown;
  /**
   * 当 Host 写入被拒绝、仅 localStorage 兜底镜象更新时，把清洗后的皮肤组直接推给
   * presenter，使对话界面立即生效（configForm 订阅在写失败时不会触发）。
   */
  onGroupsChange?: (groups: PortraitGroupConfig[]) => void;
}

const CONFIG_TEXTS: Record<string, Record<string, string>> = {
  zh: {
    "loading": "正在加载…",
    "cardTitle": "Flash 皮肤",
    "cardDesc": "为对话界面应用随推理等级切换的角色肖像皮肤：管理肖像组、等级绑定与综合权重，支持压缩包导入与分享。",
    "readOnly": "当前文档不允许写入，请先开启连接或权限。",
    "openDetails": "打开插件详情配置",
    "openDetailsHint": "在插件管理页打开本插件（dsh-flash-skin）的详情。",
    "empty": "还没有任何肖像皮肤组，从压缩包导入、或手动添加图片来创建一个。",
    "addGroup": "新建皮肤组",
    "renameGroup": "重命名皮肤组",
    "namePlaceholder": "皮肤组名称",
    "deleteGroup": "删除组",
    "moveGroupUp": "上移",
    "moveGroupDown": "下移",
    "moveImageLeft": "左移",
    "moveImageRight": "右移",
    "replaceImage": "替换",
    "removeImage": "移除",
    "confirmRemoveImage": "确认移除",
    "viewOriginal": "点击查看原图",
    "closePreview": "关闭预览",
    "addImage": "添加图片",
    "pickLocalImage": "本地选图",
    "pickLocalImageHint": "从本机选择一张图片，自动转为内嵌 base64 填入。",
    "imageUrlPlaceholder": "图片 URL（http/https）",
    "confirm": "确定",
    "cancel": "取消",
    "urlEmpty": "请输入图片 URL",
    "fileNotImage": "请选择图片文件",
    "fileTooLarge": "图片不能超过 2MB",
    "fileTooLargeVideo": "视频不能超过 48MB",
    "readFailed": "读取图片失败，请重试",
    "uploadFailed": "导入失败，请重试",
    "pickFolderImage": "从文件夹选图",
    "pickFolderImageHint": "选择一个含图片/视频的文件夹或散落的文件（支持多选），批量导入：可新建一个皮肤组，或追加到当前组。仅支持 mp4/webm 视频。",
    "fileNotMediaFolder": "选择的文件夹里没有可用的图片或视频",
    "folderImported": "已从文件夹导入 {n} 个素材，创建了新的皮肤组",
    "folderAppended": "已向本组追加 {n} 个素材",
    "defaultGroup": "新的皮肤组",
    "darkLevel": "深浅切换点",
    "darkLevelHint": "用左右箭头逐档移动深浅切换点：箭头左侧为浅色外壳，右侧为深色外壳。",
    "dividerHint": "点击分割线两侧的左右箭头，把深色外壳的起始档位逐档调低或调高。",
    "tooFewImagesHint": "该组仅 {n} 张图片，不足所需的 {min} 张；请继续添加图片，满 {min} 张后即可分享与导出（新建的空组不受此限制）。",
    "dividerLeft": "深色切换点左移一档",
    "dividerRight": "深色切换点右移一档",
    "setId": "标识（Set ID）",
    "setIdPlaceholder": "标识，如 liangsheng",
    "zhName": "中文名称",
    "enName": "英文名称",
    "identityHint": "标识（Set ID）写入 localStorage 持久化当前选择：改名后需重新点击选中该组才生效；设置行名称按界面语言显示（中文界面中文名，英文界面英文名）。内置组的默认中/英文名会在未修改时一直作为缺省显示。",
    "exportGroup": "导出压缩包",
    "exportGroupTitle": "把本组全部图片连同其元数据（标识、中英文名称、深浅切换点）打包下载为一个 .zip 压缩包，可直接再次导入",
    "exportNoImages": "该组没有图片，无可导出",
    "exportTooFew": "该组图片不足 {min} 张（当前 {n} 张），至少满 {min} 张才能导出",
    "exportDownloadFailed": "导出失败：本组有 {n} 张图片，部分图片无法下载，未生成压缩包",
    "exportDone": "已导出压缩包",
    "importGroup": "从压缩包导入新组",
    "importGroupTitle": "选择 .zip / .tar / .tar.gz，把其中所有图片批量导入为一个新组；若压缩包内含 portrait.yaml（或 meta.yaml / 同名 .json）元数据，会一并导入标识、中英文名称与深浅切换点",
    "fileNotZip": "请选择 .zip / .tar / .tar.gz / .gz 压缩包",
    "zipNoImages": "压缩包里没有可用的图片",
    "zipParseFailed": "无法解析压缩包，请确认它是有效的 .zip / .tar / .tar.gz 文件",
    "zipTooManyImages": "单次导入最多 64 张，已截取前 64 张",
    "zipSkippedOversize": "已跳过 {n} 张超过 2MB 的图片",
    "zipTooFewImages": "图片不足：一个皮肤组至少需要 {min} 张图片（当前 {n} 张）",
    "zipImported": "已导入 {n} 张图片，创建了新的皮肤组",
    "zipImportedMeta": "，并按压缩包内元数据设置了标识、中英文名称与深浅切换点",
    "zipSaveFailed": "皮肤组写入被拒绝：配置可能被本机补丁或命令行覆盖，无法保存，请先在通用设置中关闭覆盖或移除相关补丁",
    "zipManifestCountMismatch": "（清单声明 {manifest} 张，实际导入 {imported} 张，按实际导入为准）",
    "metaImported": "已按清单创建新组（{n} 张在线图片）",
    "importIdConflict": "标识（Set ID）「{id}」已被占用，请换一个唯一标识再导入",
    "importConfirm": "导入",
    "importCancel": "取消",
    "importNetTitle": "或从网络导入任意压缩包",
    "netUrlPlaceholder": "粘贴压缩包 URL，或朋友发来的本插件分享文本",
    "importNet": "从网络导入",
    "netEmpty": "请输入要导入的压缩包 URL 或分享文本",
    "zipBadLink": "无法导入：请输入指向 .zip / .tar / .tar.gz 的 http/https 链接",
    "like": "点赞",
    "likeTitle": "为这组肖像点赞",
    "likeCount": "本组获赞 {n} 次",
    "likeSyncFailed": "点赞未同步到社区，已在本机记录",
    "dislike": "点踩",
    "dislikeTitle": "给这组肖像点踩（写入反馈的 unlike 动作）",
    "shareGroup": "分享",
    "shareGroupTitle": "把本组图片连同标识、名称、深浅切换点打包成一段自包含文本，可粘贴给任何人直接导入",
    "shareNoImages": "该组没有图片，无可分享",
    "shareTooFew": "该组图片不足 {min} 张（当前 {n} 张），至少满 {min} 张才能分享",
    "sharePacking": "正在打包…",
    "sharePanelTitle": "分享「{name}」",
    "sharePanelHint": "下面这段文本已包含本组的全部图片与元数据，复制后发送给朋友，对方粘贴到导入框即可重建整组。文本较大，请完整复制。",
    "shareCopy": "复制",
    "shareCopied": "已复制，可粘贴给朋友",
    "shareClose": "关闭",
    "shareTooBig": "本组打包后过大，无法生成分享文本",
    "shareFailed": "分享失败：部分图片无法下载",
    "communityTitle": "社区分享",
    "communityBrowse": "社区目录",
    "communityBrowseTitle": "浏览社区分享的肖像组并直接导入（压缩包由分享者自行托管）",
    "communityRefresh": "刷新",
    "communityLoading": "正在获取社区目录…",
    "communityEmpty": "社区还没有分享。点「分享到社区」成为第一个分享者。",
    "communityError": "社区目录暂不可用",
    "communityNotConfigured": "社区目录尚未配置，浏览暂不可用；仍可直接把「分享」文本发给朋友。",
    "communityImport": "导入",
    "communityImportTitle": "从该链接导入为一个新组",
    "communityJoin": "分享到社区",
    "communityPublishTitle": "分享一个网络安装包到社区",
    "communitySubmitTitle": "把你托管在任意公开地址的网络安装包提交进社区目录，供所有人浏览导入",
    "communityFormUrlLabel": "压缩包 URL",
    "communityFormUrlHint": "该压缩包由你自己托管（任意公开 URL）；社区只存这一行文本指针。",
    "communityFormSetIdLabel": "组名（Set ID，可选）",
    "communityFormSetIdPlaceholder": "留空则由 URL 自动生成",
    "communityFormSetIdHint": "该名称会作为社区目录里的组名（标识）。留空则取压缩包 URL 的域名自动生成；仅支持字母、数字与连字符。",
    "communitySetIdInvalid": "组名无效：请输入字母、数字或连字符",
    "communitySetIdTooLong": "组名过长：最多 {max} 个字符",
    "communityFormUrlFormat": "支持格式：.zip / .tar / .tar.gz / .tgz / .gz / .gzip（也可带可选的 portrait.yaml｜meta.yaml 清单打包；不支持加密压缩包）。",
    "communityFormAuthorLabel": "作者 / 昵称（可选）",
    "communityFormAuthorHint": "默认填当前登录的 DeepSeek 账号名（可自行修改）；留空则以「匿名」展示，仅作展示用途，不影响分享文本与校验。",
    "communityFormAuthorPlaceholder": "匿名",
    "communityAnonymous": "匿名",
    "communityColIndex": "序号",
    "communityColSet": "组名",
    "communityColAuthor": "作者",
    "communityColUrl": "链接",
    "communityColActions": "操作",
    "communitySubmit": "提交分享",
    "communitySubmitting": "正在提交…",
    "communitySubmitDone": "已提交「{set}」到社区目录",
    "communitySubmitFailed": "提交失败：{message}",
    "communityUrlMissing": "请输入压缩包 URL",
    "communityPreview": "预览",
    "communityPreviewTitle": "预览该分享包的内容（下载后仅展示，不会导入）",
    "communityPreviewLoading": "正在下载并解析分享包…",
    "communityPreviewFailed": "预览失败：无法解析该分享包的内容。",
    "communityPreviewClose": "关闭",
    "communityPreviewCount": "共 {n} 张图片",
    "communityPreviewEmpty": "该分享包内没有可预览的图片。",
    "communityPreviewImport": "导入此组",
    "communityTampered": "导入已拒绝：该链接指向的压缩包内容与分享时不一致，可能已被改动。",
    "feedbackWriteFailed": "反馈记录未同步（追加被服务器拒绝）。本地操作已完成，不影响使用。",
    "feedbackWriteNotConfigured": "反馈记录未同步（反馈表未配置）。本地操作已完成，不影响使用。",
  },
  en: {
    "loading": "Loading…",
    "cardTitle": "Flash Skin",
    "cardDesc": "Portrait skin for the conversation UI that switches with the reasoning level: manage portrait groups, level bindings and composite weights; import archives and share.",
    "readOnly": "The current document does not accept writes; connect or grant permission first.",
    "openDetails": "Open plugin config",
    "openDetailsHint": "Open this plugin's (dsh-flash-skin) detail page in the plugin manager.",
    "empty": "No portrait groups yet — import an archive, or create one from scratch.",
    "addGroup": "New group",
    "renameGroup": "Rename group",
    "namePlaceholder": "Group name",
    "deleteGroup": "Delete group",
    "moveGroupUp": "Move up",
    "moveGroupDown": "Move down",
    "moveImageLeft": "Move left",
    "moveImageRight": "Move right",
    "replaceImage": "Replace",
    "removeImage": "Remove",
    "confirmRemoveImage": "Confirm remove",
    "viewOriginal": "Click to view original",
    "closePreview": "Close preview",
    "addImage": "Add image",
    "pickLocalImage": "Pick local image",
    "pickLocalImageHint": "Choose an image from this device; it is embedded as base64 automatically.",
    "imageUrlPlaceholder": "Image URL (http/https)",
    "confirm": "OK",
    "cancel": "Cancel",
    "urlEmpty": "Enter an image URL",
    "fileNotImage": "Please choose an image file",
    "fileTooLarge": "Image must be 2MB or smaller",
    "fileTooLargeVideo": "Video must be 48MB or smaller",
    "readFailed": "Failed to read the image, please retry",
    "uploadFailed": "Import failed, please retry",
    "pickFolderImage": "Pick from folder",
    "pickFolderImageHint": "Pick a folder of images/videos or loose files (multi-select supported) to batch-import: the picker can create a new group, or append to the current group. Only mp4/webm videos are supported.",
    "fileNotMediaFolder": "The chosen folder has no usable images or videos",
    "folderImported": "Imported {n} items from the folder and created a new group",
    "folderAppended": "Appended {n} items to this group",
    "defaultGroup": "New group",
    "darkLevel": "Light/dark threshold",
    "darkLevelHint": "Use the arrows to move the light/dark threshold one level at a time: images to their left keep the light shell, images to their right switch to dark.",
    "dividerHint": "Click the arrows beside the divider to raise or lower the slider level at which the dark shell begins.",
    "tooFewImagesHint": "This group has only {n} of the {min} images needed — keep adding frames to enable share/export (a brand-new empty group is exempt).",
    "dividerLeft": "Move threshold left",
    "dividerRight": "Move threshold right",
    "setId": "Set ID (identifier)",
    "setIdPlaceholder": "Identifier, e.g. liangsheng",
    "zhName": "Chinese name",
    "enName": "English name",
    "identityHint": "The Set ID is persisted in localStorage for the current selection — after renaming, click the group again to take effect. The settings row shows the Chinese name in the Chinese UI and the English name in the English UI. Built-in sets keep their default Chinese/English names as fallbacks until overridden.",
    "importGroup": "Import group from archive",
    "importGroupTitle": "Choose a .zip / .tar / .tar.gz; all images inside are batch-imported as a new group. A portrait.yaml (or meta.yaml / matching .json) inside the archive also seeds the group's id, Chinese/English names and light/dark threshold",
    "fileNotZip": "Please choose a .zip / .tar / .tar.gz / .gz archive",
    "zipNoImages": "The archive contains no usable images",
    "zipParseFailed": "Could not parse the archive — make sure it is a valid .zip / .tar / .tar.gz file",
    "zipTooManyImages": "At most 64 images per import; kept the first 64",
    "zipSkippedOversize": "Skipped {n} images over 2MB",
    "zipTooFewImages": "Too few images to import — a portrait group needs at least {min} (currently {n})",
    "zipImported": "Imported {n} images and created a new group",
    "zipImportedMeta": ", and set the id, Chinese/English names and light/dark threshold from the archive metadata",
    "zipSaveFailed": "Config write was rejected: this namespace appears to be overridden by a home patch or command-line overlay, so the import could not be saved. Remove/relax the override in General settings and retry.",
    "zipManifestCountMismatch": "(the manifest declared {manifest} images but {imported} were imported — using the actual import)",
    "metaImported": "Created a new group from the manifest metadata with {n} image URLs",
    "importIdConflict": "Set ID \"{id}\" is already in use — pick a unique one before importing",
    "importConfirm": "Import",
    "importCancel": "Cancel",
    "importNetTitle": "Or import any archive from the network",
    "netUrlPlaceholder": "Paste an archive URL, or a share text a friend sent you",
    "importNet": "Import from network",
    "netEmpty": "Enter the archive URL or share text to import",
    "zipBadLink": "Could not import: please paste an http(s) link to a .zip / .tar / .tar.gz archive",
    "like": "Like",
    "likeTitle": "Like this portrait group",
    "likeCount": "This group has {n} likes",
    "likeSyncFailed": "Like not synced to the community; recorded on this device",
    "dislike": "Dislike",
    "dislikeTitle": "Dislike this portrait group (writes the feedback table's unlike action)",
    "shareGroup": "Share",
    "shareGroupTitle": "Package this group's images plus id, names and dark level into a self-contained text anyone can import",
    "shareNoImages": "This group has no images to share",
    "shareTooFew": "This group needs at least {min} images to share (currently {n})",
    "sharePacking": "Packing…",
    "sharePanelTitle": "Share “{name}”",
    "sharePanelHint": "This text already contains every image and all metadata of the group. Copy it and send it to a friend — they paste it into the import field to rebuild the whole group. The text is large, so copy it completely.",
    "shareCopy": "Copy",
    "shareCopied": "Copied — paste it to a friend",
    "shareClose": "Close",
    "shareTooBig": "This group is too large to share as text",
    "shareFailed": "Share failed: some images could not be downloaded",
    "communityTitle": "Community shares",
    "communityBrowse": "Community directory",
    "communityBrowseTitle": "Browse portrait groups shared by the community and import directly (archives are hosted by the sharers themselves)",
    "communityRefresh": "Refresh",
    "communityLoading": "Loading community directory…",
    "communityEmpty": "No community shares yet — press “Share to community” to be the first.",
    "communityError": "Community directory is unavailable",
    "communityNotConfigured": "No community directory is configured; browsing is unavailable, but you can still share text to friends directly.",
    "communityImport": "Import",
    "communityImportTitle": "Import from this link as a new group",
    "communityJoin": "Share to community",
    "communityPublishTitle": "Share a hosted archive to the community",
    "communitySubmitTitle": "Submit a hosted archive's URL into the community directory for everyone to browse and import",
    "communityFormUrlLabel": "Archive URL",
    "communityFormUrlHint": "Host this zip yourself (any public URL); the community only stores this one-line text pointer.",
    "communityFormSetIdLabel": "Set ID (identifier, optional)",
    "communityFormSetIdPlaceholder": "Leave blank to auto-generate from URL",
    "communityFormSetIdHint": "This becomes the group name (identifier) shown in the community directory. Leave blank to derive it from the archive URL's hostname. Letters, digits and hyphens only.",
    "communitySetIdInvalid": "Invalid Set ID: use letters, digits or hyphens",
    "communitySetIdTooLong": "Set ID too long: at most {max} characters",
    "communityFormUrlFormat": "Supported formats: .zip / .tar / .tar.gz / .tgz / .gz / .gzip (optionally with a portrait.yaml | meta.yaml manifest; password-protected archives are not supported).",
    "communityFormAuthorLabel": "Author / nickname (optional)",
    "communityFormAuthorHint": "Defaults to the signed-in DeepSeek account name (editable); leave blank to show as “Anonymous”. Display-only, does not affect the share text or integrity checks.",
    "communityFormAuthorPlaceholder": "Anonymous",
    "communityAnonymous": "Anonymous",
    "communityColIndex": "#",
    "communityColSet": "Group",
    "communityColAuthor": "Author",
    "communityColUrl": "Link",
    "communityColActions": "Actions",
    "communitySubmit": "Submit share",
    "communitySubmitting": "Submitting…",
    "communitySubmitDone": "Submitted “{set}” to the community directory",
    "communitySubmitFailed": "Submit failed: {message}",
    "communityUrlMissing": "Please enter an archive URL",
    "communityTampered": "Import refused: the archive behind this link differs from what was shared and may have been altered.",
    "communityPreview": "Preview",
    "communityPreviewTitle": "Preview this share's contents (downloaded and shown only, never imported)",
    "communityPreviewLoading": "Downloading and parsing share…",
    "communityPreviewFailed": "Preview failed: could not parse this share's contents.",
    "communityPreviewClose": "Close",
    "communityPreviewCount": "{n} images",
    "communityPreviewEmpty": "This share contains no images to preview.",
    "communityPreviewImport": "Import this group",
    "feedbackWriteFailed": "Feedback record not synced (the server rejected the append). Your local action already completed and is unaffected.",
    "feedbackWriteNotConfigured": "Feedback record not synced (the feedback table is not configured). Your local action already completed and is unaffected.",
    "exportGroup": "Export archive",
    "exportGroupTitle": "Pack all frames plus this group's metadata (id, Chinese/English names, light/dark threshold) into a downloadable .zip that imports straight back",
    "exportNoImages": "This group has no images — nothing to export",
    "exportTooFew": "This group needs at least {min} images to export (currently {n})",
    "exportDownloadFailed": "Export failed: the group has {n} images and some could not be downloaded, so no archive was written",
    "exportDone": "Archive exported",
  },
};

function newGroupId(): string {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `group-${random}`;
}

// Local image picker: cap file size so the embedded base64 never blows up the
// persisted config (localStorage-backed settings).
const MAX_LOCAL_IMAGE_BYTES = 2 * 1024 * 1024;
// Ambient background videos get a much larger embedded-size budget (a single
// looping .mp4/.webm is typically tens of MB where a frame is ~1 MB).
const MAX_LOCAL_VIDEO_BYTES = 48 * 1024 * 1024;


// ── ZIP batch import ────────────────────────────────────────────────────────
// A single ordinal image entry extracted from a ZIP, preserving archive order.
interface ZipImageEntry {
  /** Base filename with its original extension, deduped with a numeric suffix. */
  name: string;
  bytes: Uint8Array;
}

// Guard the embedded base64 so an oversized archive never blows up the
// persisted config (localStorage-backed settings).
const MAX_IMAGES_PER_IMPORT = 64;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
// Ambient background videos that the backdrop can render as a looping layer.
// Only mp4/webm are supported — mov/ogg are deliberately excluded.
const VIDEO_EXTENSIONS = new Set([".mp4", ".webm"]);

// Classify a backdrop source URL by its file extension so the portrait loader
// can build the right media element (<img> vs <video>). Unknown/extensionless
// URLs fall back to `image` — the safe default for attachment/data/web images.
function mediaKindForUrl(url: string): PortraitMediaKind {
  // Locally-picked media are persisted as `data:` URLs. A video data URL has no
  // filename dotted extension, but its media-type marker is reliable — sniff it.
  if (url.startsWith("data:video/")) return "video";
  // Server-persisted ambient media come back on the plugin verbatim-file route
  // (`/video/<slug>/<hex>/<name>`). Trust the slug, never the stored filename:
  // a `gif`/`webp` slug holds animated raster bytes that `<img>` must render
  // (not `<video>`), while `mp4`/`webm` are true video layers.
  if (url.startsWith(VIDEO_PATH + "/")) {
    const rest = url.slice(VIDEO_PATH.length + 1);
    const slash = rest.indexOf("/");
    const slug = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
    return slug === "gif" || slug === "webp" ? "image" : "video";
  }
  let ext = "";
  try {
    const path = new URL(url, "http://dsh.local").pathname;
    const dot = path.lastIndexOf(".");
    ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
  } catch {
    // Not a parseable URL; fall through to a plain suffix check.
    const dot = url.lastIndexOf(".");
    ext = dot >= 0 ? url.slice(dot).toLowerCase() : "";
  }
  return VIDEO_EXTENSIONS.has(ext) ? "video" : "image";
}

// Detect the actual image format from magic bytes. The host attachment store
// refuses a declared media type that does not match the bytes, so prefer the
// sniffed format and only fall back to the filename extension map.
function mediaTypeForEntry(name: string, bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50
    && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 // RIFF
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp"; // WEBP
  }
  if (bytes.length >= 6 && (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
    && (bytes[3] === 0x38 && bytes[4] === 0x37 || bytes[3] === 0x38 && bytes[4] === 0x39) && bytes[5] === 0x61)) {
    return "image/gif"; // GIF87a / GIF89a
  }
  // Video magic bytes so imported archives get the right declared media type.
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "video/mp4"; // box header + `ftyp` at offset 4 (mp4/mov family)
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "video/webm"; // EBML (webm/mkv)
  }
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot).toLowerCase() : "";
  return MEDIA_TYPE_BY_EXT[ext] ?? "image/png";
}

// Strict magic-byte sniff: returns the media type only when the leading bytes
// are a signature we can actually decode, "" otherwise. Used to validate each
// frame on export/share so a remote HTTP-200 non-image (e.g. an HTML error page)
// is refused instead of packed as garbage.
function imageMediaTypeFromBytes(bytes: Uint8Array): string {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50
    && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return "image/png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 // RIFF
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return "image/webp"; // WEBP
  }
  if (bytes.length >= 6 && (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46
    && (bytes[3] === 0x38 && bytes[4] === 0x37 || bytes[3] === 0x38 && bytes[4] === 0x39)
    && bytes[5] === 0x61)) {
    return "image/gif"; // GIF87a / GIF89a
  }
  return "";
}

// Broader strict sniff used to validate a frame's bytes on export/share. Like
// imageMediaTypeFromBytes it refuses HTTP-200 non-media garbage, but it also
// accepts foreground/background videos so an ambient .mp4/.webm can round-trip.
// Returns the media type on a known signature, "" otherwise.
function mediaSniffFromBytes(bytes: Uint8Array): string {
  const image = imageMediaTypeFromBytes(bytes);
  if (image !== "") return image;
  if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    return "video/mp4"; // box header + `ftyp` at offset 4 (mp4/mov family)
  }
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "video/webm"; // EBML (webm/mkv)
  }
  return "";
}

function readLocalFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}

// ── ZIP batch export ────────────────────────────────────────────────────────
// The symmetric inverse of the import: the client re-packs a group's images
// (their attachment-served URLs, network URLs or embedded data URLs) plus a
// portrait.yaml manifest into a .zip that imports straight back into the app.

// File extension a frame gets inside the exported archive. Attachment-served
// URLs carry no extension (only a media-type slug), so sniff the actual bytes
// and fall back to .png.
const EXT_BY_MEDIA_TYPE: Record<string, string> = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  // Ambient background videos keep their real extension so a re-import works.
  // Only mp4/webm are supported (mov/ogg are not).
  "video/mp4": ".mp4",
  "video/webm": ".webm",
};

function extensionForMediaUrl(url: string, bytes: Uint8Array): string {
  try {
    const path = new URL(url, "http://dsh.local").pathname;
    const dot = path.lastIndexOf(".");
    const ext = dot >= 0 ? path.slice(dot).toLowerCase() : "";
    if (IMAGE_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext)) return ext;
  } catch {
    // Not a parseable URL; fall through to sniffing the bytes.
  }
  const type = mediaTypeForEntry(url, bytes);
  return EXT_BY_MEDIA_TYPE[type] ?? ".png";
}

// Decode a `data:` image/video URL into its raw bytes. Media picked from local
// disk are stored as base64 data URLs in the config, so export must handle them.
function dataUrlToBytes(dataUrl: string): Uint8Array | null {
  const comma = dataUrl.indexOf(",");
  if (comma === -1) return null;
  const meta = dataUrl.slice(0, comma);
  if (!/^data:(?:image|video)\/[a-z0-9.+-]+(?:;[^,]*)?$/i.test(meta)) return null;
  try {
    // atob tolerates whitespace; non-base64 data URLs are not expected here.
    const raw = atob(dataUrl.slice(comma + 1).replace(/\s+/g, ""));
    const bytes = new Uint8Array(raw.length);
    for (let index = 0; index < raw.length; index += 1) bytes[index] = raw.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

// Fetch one frame's raw bytes for packing. Relative/same-origin URLs (the
// attachment serve route lives on this origin, so it is CORS-free) are fetched
// directly; absolute http(s) URLs go through the server-side network proxy
// route so a remote host's CORS policy can never block the export.
async function fetchExportImageBytes(source: string): Promise<Uint8Array> {
  if (source.startsWith("data:")) {
    const bytes = dataUrlToBytes(source);
    if (bytes && bytes.length > 0) return bytes;
    throw new Error("invalid data URL");
  }
  const isHttp = source.startsWith("http://") || source.startsWith("https://");
  const banner = isHttp ? source : new URL(source, location.href).href;
  const effective = isHttp ? `${REMOTE_ARCHIVE_PATH}?url=${encodeURIComponent(banner)}` : banner;
  const response = await fetch(effective, { headers: { Accept: "image/*" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

// Normalize a group id / file base into a safe download filename.
function sanitizeExportBase(raw: string): string {
  const base = raw.trim().replace(/[^\w.-]+/g, "-").replace(/^-+|-+$/g, "");
  return (base || "portrait-group").slice(0, 80);
}

// Trigger a browser download for the built archive bytes.
function downloadBytes(bytes: Uint8Array, fileName: string, mediaType: string): void {
  const blob = new Blob([bytes as BlobPart], { type: mediaType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// Parse a ZIP into its ordered list of file entries (any member type).
// `unzipSync` returns an object whose insertion order mirrors the archive's
// entry order, so the resulting list preserves the user's intended left-to-
// right frame sequence; directory entries and empty members are dropped.
// Image selection/size gating happens afterwards in `collectImages`, and the
// optional metadata manifest is read from this same raw list.
function entriesFromZip(buffer: ArrayBuffer): ZipImageEntry[] {
  const files = unzipSync(new Uint8Array(buffer));
  const entries: ZipImageEntry[] = [];
  for (const raw of Object.keys(files)) {
    const bytes = files[raw];
    if (!bytes || bytes.length === 0) continue;
    entries.push({ name: raw, bytes });
  }
  return entries;
}

// An archive may carry an optional portrait-set manifest. These basenames are
// recognised (case-insensitively); the first entry in archive order that parses
// to usable fields wins.
const PORTRAIT_META_FILES = new Set([
  "portrait.yaml",
  "portrait.yml",
  "portrait.json",
  "meta.yaml",
  "meta.yml",
  "meta.json",
]);

// Scan the raw archive entries for a metadata manifest and normalize its
// portrait-group fields. Returns null when none was found or none could be
// parsed — the import then falls back to the default identity.
function findImportMeta(rawEntries: ZipImageEntry[]): PortraitImportMeta | null {
  for (const raw of rawEntries) {
    const base = raw.name.split("/").pop() ?? raw.name;
    if (!PORTRAIT_META_FILES.has(base.toLowerCase())) continue;
    let text: string;
    try {
      text = new TextDecoder().decode(raw.bytes);
    } catch {
      continue;
    }
    const meta = parseImportMetaText(text);
    if (meta) return meta;
  }
  return null;
}

// Minimal POSIX `tar` reader — fflate does not ship tar, so we parse the simple
// 512-byte-header format ourself. Each entry is `name(100) mode(8) uid(8) gid(8)
// size(12, octal) mtime(12) checksum(8) typeflag(1) ...`, followed by the file
// payload padded to a 512-byte multiple. We only care about regular files
// (`typeflag` "0" or NUL); the rest are skipped.
function parseTar(archive: Uint8Array): ZipImageEntry[] {
  const entries: ZipImageEntry[] = [];
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const header = archive.subarray(offset, offset + 512);
    // Two empty blocks mark the archive end.
    if (isAllZeroes(header)) break;
    const name = decodeTarString(header, 0, 100);
    const typeflag = String.fromCharCode(header[156] ?? 0);
    const sizeOct = decodeTarString(header, 124, 12).trim().split("\0")[0] || "0";
    const size = parseInt(sizeOct, 8) || 0;
    offset += 512;
    if (!name || name === "." || name === "..") {
      offset += Math.ceil(size / 512) * 512;
      continue;
    }
    if (typeflag === "0" || typeflag === "\0" || typeflag === "") {
      const payload = archive.subarray(offset, offset + size);
      if (payload.length === size) entries.push({ name, bytes: new Uint8Array(payload) });
    }
    offset += Math.ceil(size / 512) * 512;
  }
  return entries;
}

// `tar` pads the name field with NUL bytes; decode up to the first NUL, trimmed.
function decodeTarString(bytes: Uint8Array, start: number, length: number): string {
  let end = start;
  while (end < start + length && bytes[end] !== 0) end += 1;
  return new TextDecoder().decode(bytes.subarray(start, end)).trim();
}

function isAllZeroes(bytes: Uint8Array): boolean {
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

// Decompress a possibly-gzipped byte buffer. `.gz`/`.tar.gz` payloads are the
// SEC6 gzip format; anything else is passed through untouched.
function maybeGunzip(bytes: Uint8Array): Uint8Array {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return gunzipSync(bytes);
  }
  return bytes;
}

// Natural (numeric-aware) ordering of two archive basenames, so `10.webp` sorts
// after `9.webp` instead of being treated as a plain string (`10` < `2`). Used
// to give imported frames a stable, human-expected sequence.
function compareNaturalNames(a: string, b: string): number {
  const ai = a.match(/\d+|\D+/g) ?? [a];
  const bi = b.match(/\d+|\D+/g) ?? [b];
  const len = Math.max(ai.length, bi.length);
  for (let i = 0; i < len; i += 1) {
    const x = ai[i];
    const y = bi[i];
    if (x === undefined) return y === undefined ? 0 : -1;
    if (y === undefined) return 1;
    const xd = /^\d+$/.test(x);
    const yd = /^\d+$/.test(y);
    if (xd && yd) {
      const xn = Number(x);
      const yn = Number(y);
      if (xn !== yn) return xn < yn ? -1 : 1;
      // Equal numeric value — fall through to a character tie-break so stable
      // ordering (e.g. "01" vs "1") stays deterministic.
    } else if (xd !== yd) {
      return xd ? -1 : 1; // digits sort before letters
    }
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// Normalize an archive back into an ordered list of image candidates (shared by
// zip and tar) with a per-file size guard against oversized embedded images.
// Entries are sorted by natural name order so numbered frames (`1,2,…,10`)
// keep the sequence the author intended rather than the archive's raw order.
function collectImages(rawEntries: ZipImageEntry[]): { entries: ZipImageEntry[]; skippedOversize: number } {
  const entries: ZipImageEntry[] = [];
  const nameCounts = new Map<string, number>();
  let skippedOversize = 0;
  const ordered = [...rawEntries].sort((a, b) => {
    const baseA = (a.name.split("/").pop() ?? a.name).toLowerCase();
    const baseB = (b.name.split("/").pop() ?? b.name).toLowerCase();
    return compareNaturalNames(baseA, baseB);
  });
  for (const rawEntry of ordered) {
    if (entries.length >= MAX_IMAGES_PER_IMPORT) break;
    const base = rawEntry.name.split("/").pop() ?? rawEntry.name;
    if (!base || /^\./.test(base)) continue;
    const dot = base.lastIndexOf(".");
    if (dot < 0) continue;
    const ext = base.slice(dot).toLowerCase();
    const isVideo = VIDEO_EXTENSIONS.has(ext);
    if (!IMAGE_EXTENSIONS.has(ext) && !isVideo) continue;
    // Videos are legitimately much larger than frames; allow them a larger
    // embedded-size budget so a real .mp4/.webm is not refused outright.
    const cap = isVideo ? MAX_LOCAL_VIDEO_BYTES : MAX_LOCAL_IMAGE_BYTES;
    if (rawEntry.bytes.length > cap) {
      skippedOversize += 1;
      continue;
    }
    const stem = base.slice(0, dot);
    const used = nameCounts.get(base) ?? 0;
    nameCounts.set(base, used + 1);
    entries.push({ name: used === 0 ? base : `${stem}-${used + 1}${ext}`, bytes: rawEntry.bytes });
  }
  return { entries, skippedOversize };
}

// Dispatch an imported archive file by extension to the right decompressor.
// Returns the ordered valid-image list (plus how many images were skipped for
// being too large — the only parts the caller turns into UI messages) together
// with any portrait-set metadata the archive carries.
function extractArchive(fileName: string, buffer: ArrayBuffer): {
  entries: ZipImageEntry[];
  skippedOversize: number;
  meta: PortraitImportMeta | null;
} {
  const lower = fileName.toLowerCase();
  let rawEntries: ZipImageEntry[];
  if (lower.endsWith(".zip")) {
    rawEntries = entriesFromZip(buffer);
  } else if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    const bytes = maybeGunzip(new Uint8Array(buffer));
    rawEntries = parseTar(bytes);
  } else if (lower.endsWith(".tar")) {
    rawEntries = parseTar(new Uint8Array(buffer));
  } else if (lower.endsWith(".gz") || lower.endsWith(".gzip")) {
    const bytes = maybeGunzip(new Uint8Array(buffer));
    rawEntries = [{ name: fileName.replace(/\.(gz|gzip)$/i, ""), bytes }];
  } else {
    rawEntries = [];
  }
  const collected = collectImages(rawEntries);
  return {
    entries: collected.entries,
    skippedOversize: collected.skippedOversize,
    meta: findImportMeta(rawEntries),
  };
}


// Chunked bytes→base64. A single String.fromCharCode(...bytes) spreads into the
// call stack and overflows for multi-megabyte frames, so encode in 0x8000-byte
// pieces like Uint8Array.prototype.toBase64 implementations do.
function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

// Upload one media file to the host verbatim-file channel and return its serve
// URL. The bytes ride as base64 inside the POST (never stored in config), and
// the server answers with a content-addressed serve URL. `mediaType` must be in
// VERBATIM_MEDIA_TYPES (video/* or image/gif|image/webp) — these formats may
// carry multi-frame animation that the image-store normalization would strip,
// so they persist raw through `saveFileStream`. Throws on any transport/HTTP
// failure so the caller can show the usual import-failure notice (a host
// without the attachments store answers 503).
async function postVerbatimFile(name: string, mediaType: string, bytes: Uint8Array): Promise<string> {
  const response = await fetch(VIDEO_PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      videos: [{
        name,
        mediaType,
        data: bytesToBase64(bytes),
      }],
    }),
  });
  if (!response.ok) throw new Error(`file upload ${response.status}`);
  const payload = (await response.json()) as { videos?: { name?: string; url: string }[] };
  const url = Array.isArray(payload.videos) ? payload.videos[0]?.url : undefined;
  if (typeof url !== "string" || url.length === 0) throw new Error("file upload truncated");
  return url;
}

// Push one ≤16-media batch to the host attachment store and return the
// content-addressed serve URLs in the same order as the input. Static rasters
// (png/jpeg) ride the image route (`/attachment` → `saveImages`); gif and webp
// may be animated, so they instead ride the verbatim-file channel raw to keep
// every frame — the image-store normalization would drop all but the first
// frame of a gif and turn it into a static webp. Each animated entry uploads
// individually, then all returned URLs are reassembled in the original order.
// Throws on any transport/HTTP failure so the caller can fall back to the
// import-failed notice (the host may expose no attachments store at all).
async function postImageBatch(batch: ZipImageEntry[]): Promise<string[]> {
  const urlsByEntry = new Map<ZipImageEntry, string>();
  const rasters: { entry: ZipImageEntry; mediaType: string }[] = [];
  for (const entry of batch) {
    const mediaType = mediaTypeForEntry(entry.name, entry.bytes);
    if (mediaType === "image/gif" || mediaType === "image/webp") {
      urlsByEntry.set(entry, await postVerbatimFile(entry.name, mediaType, entry.bytes));
    } else {
      rasters.push({ entry, mediaType });
    }
  }
  if (rasters.length > 0) {
    const images = rasters.map(({ entry, mediaType }) => ({
      name: entry.name,
      mediaType,
      data: bytesToBase64(entry.bytes),
    }));
    const response = await fetch(ATTACHMENT_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ images }),
    });
    if (!response.ok) throw new Error(`attachment upload ${response.status}`);
    const payload = (await response.json()) as { images?: { name?: string; url: string }[] };
    const urls = Array.isArray(payload.images)
      ? payload.images.map((entry) => entry.url).filter((url) => typeof url === "string" && url.length > 0)
      : [];
    if (urls.length !== rasters.length) throw new Error("attachment upload truncated");
    rasters.forEach(({ entry }, index) => urlsByEntry.set(entry, urls[index]));
  }
  return batch.map((entry) => urlsByEntry.get(entry) ?? "");
}

// Persist one locally-picked image. Any visited image may be animated, but the
// type sniff decides the channel: png/jpeg go through `/attachment`, gif/webp
// through the verbatim-file route (see postImageBatch). Config only ever holds a
// compact serve URL, never a base64 payload. Throws on any transport/HTTP
// failure (a host without the attachments store answers 503).
async function postSingleImage(file: File): Promise<string> {
  const bytes = new Uint8Array(await readLocalFileAsArrayBuffer(file));
  const urls = await postImageBatch([{ name: file.name, bytes }]);
  return urls[0];
}

// Persist one locally-picked ambient video through the host verbatim-file
// channel and return its serve URL (see postVerbatimFile). Same URL-only
// persistence model as any other media. Throws on transport/HTTP failure.
async function postSingleVideo(file: File): Promise<string> {
  const bytes = new Uint8Array(await readLocalFileAsArrayBuffer(file));
  return postVerbatimFile(file.name, file.type || mediaTypeForEntry(file.name, bytes), bytes);
}

// Upload all archive-extracted images in ordered batches, preserving entry
// order in the returned URL list (which becomes `portraitGroups.images[]`).
async function uploadArchiveImages(entries: ZipImageEntry[]): Promise<string[]> {
  const urls: string[] = [];
  for (let start = 0; start < entries.length; start += MAX_UPLOAD_IMAGES_PER_BATCH) {
    const urlsForBatch = await postImageBatch(entries.slice(start, start + MAX_UPLOAD_IMAGES_PER_BATCH));
    urls.push(...urlsForBatch);
  }
  return urls;
}

// The light/dark boundary for a group: with `count` images there are
// `count + 1` boundaries. darkLevel rides the same dynamic axis max as the
// slider (max(MAX_LEVEL, count)) and is the slider stop at which the set goes
// dark, so the boundary position maps the axis level linearly onto the group's
// frame slots. For a group with more frames than MAX_LEVEL this makes each stop
// land exactly on a frame; a smaller group keeps the classic proportional grid.
function boundaryForDarkLevel(count: number, level: number): number {
  if (count <= 0) return 0;
  const axis = dividerAxisMax(count);
  return Math.min(count, Math.max(0, Math.round((level / axis) * count)));
}

// When「Flash皮肤插件配置」opens the plugin-manager detail page, the host cannot
// pass a "jump to config" hint through pluginNavigation.openBundle (its only API).
// So the button sets this module-level flag right before navigating; the config
// card consults it on mount (the page builds the config section fresh on each
// entry) and auto-expands + scrolls into view exactly once, then clears it.
let expandConfigOnNextMount = false;

function FlashSkinConfigCard({ form, weights, scope, t: localeT, remote, locale, onGroupsChange }: FlashSkinConfigCardProps) {
  const snapshot = useSyncExternalStore(
    (listener) => form.subscribe(listener),
    () => form.getSnapshot(),
  );
  const weightSnapshot = useSyncExternalStore(
    (listener) => weights.subscribe(listener),
    () => weights.getSnapshot(),
  );
  const tuningSnapshot = useSyncExternalStore(
    (listener) => weights.subscribe(listener),
    () => weights.getTuning(),
  );
  // 当前驱动模式决定是否显示「综合加权」相关的公式展示开关（仅 composite 时）。
  const driverSnapshot = useSyncExternalStore(
    (listener) => (scope ? scope.subscribe(listener) : () => undefined),
    () => (scope ? scope.getSnapshot() : { driver: "composite" as DriverMode }),
  );
  const driver = driverSnapshot.driver;
  const [busy, setBusy] = useState(false);
  // Serializes form.mutate calls without falling back on the shared `busy`
  // state. `busy` doubles as the import/export spinner, and those flows set it
  // BEFORE committing, so gating `commit` on `busy` would make every import a
  // silent no-op (the success toast still shows, but the group never persists).
  const commitInFlight = useRef(false);
  const [editing, setEditing] = useState<{
    kind: "id" | "zh" | "en" | "add" | "replace";
    groupIndex: number;
    imageIndex?: number;
    value: string;
  } | null>(null);
  // Which image's delete action is awaiting a second click to confirm.
  const [confirmRemove, setConfirmRemove] = useState<{ groupIndex: number; imageIndex: number } | null>(null);
  // Hidden <input type=file> backing the "本地选图" buttons; pendingPick records
  // which slot the picked image should land in (add → append, replace → swap).
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pendingPick = useRef<{ kind: "add" | "replace"; groupIndex: number; imageIndex?: number } | null>(null);
  // A second hidden <input type=file webkitdirectory> backs the "从文件夹选图"
  // buttons so the user can multi-select a whole folder of images/videos in one
  // go. folderPickTarget records the destination: a fresh new group (optionally
  // named after the folder) or an append into an existing group.
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const folderPickTarget = useRef<{ kind: "newGroup"; name?: string } | { kind: "group"; groupIndex: number } | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  // Whether the config card body is collapsed. Defaults to collapsed so the
  // plugin detail page shows only a compact header until the user expands it
  // (collapsing the whole card, not just the weights grid). Not persisted:
  // each entry into the page starts collapsed — unless「Flash皮肤插件配置」was
  // the entry (openDetails sets expandConfigOnNextMount), in which case it
  // starts expanded and is scrolled into view, once.
  const [collapsed, setCollapsed] = useState(() => {
    const expand = expandConfigOnNextMount;
    expandConfigOnNextMount = false;
    return !expand;
  });
  const cardRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!collapsed) cardRef.current?.scrollIntoView({ block: "nearest" });
  }, [collapsed, cardRef]);
  // An imported archive whose manifest id collides with an existing group
  // pauses in `pendingImport` so the user can confirm a unique id before it
  // takes effect, instead of silently appending a `-2`/`-3` suffix.
  const [pendingImport, setPendingImport] = useState<{
    images: string[];
    meta: PortraitImportMeta;
    originalId: string;
    draftId: string;
    notice: string;
  } | null>(null);
  // URL of the image currently shown full-size in the preview lightbox (null
  // when the lightbox is closed). Clicking a portrait thumbnail opens it.
  const [preview, setPreview] = useState<string | null>(null);
  // Has the user seen the lightbox before? Drives a one-time "点击查看原图" hint
  // on the thumbnails (harmless, dismissible, not persisted).
  const [hintSeen, setHintSeen] = useState(() =>
    typeof localStorage !== "undefined" ? localStorage.getItem("flash-skin:preview-hint-seen") === "1" : false,
  );
  const markHintSeen = () => {
    if (hintSeen) return;
    setHintSeen(true);
    try {
      localStorage.setItem("flash-skin:preview-hint-seen", "1");
    } catch {
      // localStorage 不可用时仅本次会话不再重复提示。
    }
  };

  // ── Likes & dislikes ─────────────────────────────────────────────────────
  // Two separate per-device toggles (点赞 / 点踩) reconciled with the server's
  // community like totals as max(local, community) — a group we liked shows ≥1
  // even while offline or before the like round-trips. They are mutually
  // exclusive per group: clicking one clears the other. Both routes are
  // read-only w.r.t. the config document, so they are allowed even when the
  // document is not writable.
  const [likedById, setLikedById] = useState<Record<string, boolean>>(() => readLikedStore());
  const [dislikedById, setDislikedById] = useState<Record<string, boolean>>(() => readDislikedStore());
  const [communityLikes, setCommunityLikes] = useState<Record<string, number>>({});
  const [communityDislikes, setCommunityDislikes] = useState<Record<string, number>>({});
  const [likesError, setLikesError] = useState<string | null>(null);
  // Throttle against rapid-fire clicking of the like/dislike buttons: a second
  // toggle within this window (either direction, any group) is ignored, so a
  // spam of clicks can't flip the server ledger several times in a row or
  // hammer the vote routes / feedback table.
  const VOTE_COOLDOWN_MS = 600;
  const lastVoteAtRef = useRef<number>(0);
  const isThrottledVote = () => {
    const now = Date.now();
    if (now - lastVoteAtRef.current < VOTE_COOLDOWN_MS) return true;
    lastVoteAtRef.current = now;
    return false;
  };
  const isLikedById = (setId: string) => !!likedById[setId];
  const isDislikedById = (setId: string) => !!dislikedById[setId];
  const likeCountFor = (setId: string) => mergeLikeCount(isLikedById(setId), communityLikes[setId]);
  // Dislikes use their own community total (the shares table's `dislike_count`
  // column), kept separate from the like count per the "点赞 / 点踩 计数分离"
  // requirement.
  const dislikeCountFor = (setId: string) => mergeLikeCount(isDislikedById(setId), communityDislikes[setId]);

  // One-shot best-effort fetch of community like totals on mount.
  useEffect(() => {
    let cancelled = false;
    fetch(LIKES_PATH)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: unknown) => {
        if (cancelled || !payload || typeof payload !== "object") return;
        const counts = (payload as { counts?: unknown }).counts;
        if (counts && typeof counts === "object") {
          const normalized: Record<string, number> = {};
          for (const [key, value] of Object.entries(counts)) {
            if (typeof value === "number" && Number.isFinite(value) && value > 0) normalized[key] = value;
          }
          setCommunityLikes(normalized);
        }
      })
      .catch(() => {
        // Offline / first run: local bookkeeping stays authoritative, never throw.
      });
    return () => { cancelled = true; };
  }, []);

  // One-shot best-effort fetch of community dislike totals on mount.
  useEffect(() => {
    let cancelled = false;
    fetch(DISLIKES_PATH)
      .then((response) => (response.ok ? response.json() : null))
      .then((payload: unknown) => {
        if (cancelled || !payload || typeof payload !== "object") return;
        const counts = (payload as { counts?: unknown }).counts;
        if (counts && typeof counts === "object") {
          const normalized: Record<string, number> = {};
          for (const [key, value] of Object.entries(counts)) {
            if (typeof value === "number" && Number.isFinite(value) && value > 0) normalized[key] = value;
          }
          setCommunityDislikes(normalized);
        }
      })
      .catch(() => {
        // Offline / first run: local bookkeeping stays authoritative, never throw.
      });
    return () => { cancelled = true; };
  }, []);

  /**
   * Switch a dislike off locally (used when a group gets liked). If the user
   * actually had a dislike active we also drop this peer from the dislike
   * ledger on the server and re-sync the displayed dislike count from the
   * response, so cancelling it updates the tally immediately instead of
   * leaving the old number visible until a refresh.
   */
  const clearDislike = async (setId: string) => {
    const wasDisliked = !!dislikedById[setId];
    setDislikedById((prev) => writeDislikedStore({ ...prev, [setId]: false }));
    if (!wasDisliked) return;
    try {
      const response = await fetch(DISLIKE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId }),
      });
      const payload = (await response.json().catch(() => null)) as { count?: unknown } | null;
      if (payload && typeof payload === "object" && typeof payload.count === "number") {
        setCommunityDislikes((prev) => ({ ...prev, [setId]: payload.count as number }));
      }
    } catch {
      // Offline: the local removal stands; the tally re-syncs on the next refresh.
    }
  };

  /**
   * Switch a like off locally (used when a group gets disliked). Mirrors
   * clearDislike: drop this peer from the like ledger server-side and re-sync
   * the displayed like count from the response so cancelling updates at once.
   */
  const clearLike = async (setId: string) => {
    const wasLiked = !!likedById[setId];
    setLikedById((prev) => writeLikedStore({ ...prev, [setId]: false }));
    if (!wasLiked) return;
    try {
      const response = await fetch(LIKE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId }),
      });
      const payload = (await response.json().catch(() => null)) as { count?: unknown } | null;
      if (payload && typeof payload === "object" && typeof payload.count === "number") {
        setCommunityLikes((prev) => ({ ...prev, [setId]: payload.count as number }));
      }
    } catch {
      // Offline: the local removal stands; the tally re-syncs on the next refresh.
    }
  };

  const toggleLike = async (setId: string) => {
    if (!setId || busy || isThrottledVote()) return;
    const next = !likedById[setId];
    setLikedById((prev) => writeLikedStore({ ...prev, [setId]: next }));
    setLikesError(null);
    if (next) {
      // Liking takes precedence: clear any dislike on the group.
      clearDislike(setId);
    }
    try {
      const response = await fetch(LIKE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId }),
      });
      const payload = (await response.json().catch(() => null)) as { count?: unknown } | null;
      if (payload && typeof payload === "object" && typeof payload.count === "number") {
        setCommunityLikes((prev) => ({ ...prev, [setId]: payload.count as number }));
      }
      // Record the feedback action only for the "点赞" button's active state.
      if (next) void reportFeedbackSafe(setId, "like").catch(() => {});
    } catch {
      setLikesError(t("likeSyncFailed"));
    }
  };

  const toggleDislike = async (setId: string) => {
    if (!setId || busy || isThrottledVote()) return;
    const next = !dislikedById[setId];
    setDislikedById((prev) => writeDislikedStore({ ...prev, [setId]: next }));
    setLikesError(null);
    if (next) {
      // 点踩 takes precedence: clear any like on the group (and its ledger).
      if (isLikedById(setId)) clearLike(setId);
    }
    try {
      // Persist the dislike toggle to the server's dislike channel, which
      // stores the aggregate count on the shares row's `dislike_count` column.
      const response = await fetch(DISLIKE_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId }),
      });
      const payload = (await response.json().catch(() => null)) as { count?: unknown } | null;
      if (payload && typeof payload === "object" && typeof payload.count === "number") {
        setCommunityDislikes((prev) => ({ ...prev, [setId]: payload.count as number }));
      }
      // Record the feedback action only for the "点踩" button's active state.
      if (next) void reportFeedbackSafe(setId, "unlike").catch(() => {});
    } catch {
      setLikesError(t("likeSyncFailed"));
    }
  };

  // ── C1 share panel ────────────────────────────────────────────────────────
  // Packs one group (images + identity manifest) into a self-contained text the
  // user copies out; read-only, so it works even when the document is not
  // writable. The same packing also feeds the C2 community submit below.
  const [shareFor, setShareFor] = useState<{ index: number; name: string } | null>(null);
  const [shareText, setShareText] = useState("");
  const [sharePhase, setSharePhase] = useState<"idle" | "packing" | "ready">("idle");
  const [shareNotice, setShareNotice] = useState<string | null>(null);
  const [shareCopied, setShareCopied] = useState(false);

  const shareGroup = async (groupIndex: number) => {
    const group = groups[groupIndex];
    if (!group) return;
    if (group.images.length === 0) {
      setShareFor({ index: groupIndex, name: group.name || group.id });
      setSharePhase("ready");
      setShareText("");
      setShareNotice(t("shareNoImages"));
      setShareCopied(false);
      return;
    }
    if (group.images.length < PORTRAIT_IMPORT_MIN_IMAGES) {
      setShareFor({ index: groupIndex, name: group.name || group.id });
      setSharePhase("ready");
      setShareText("");
      setShareNotice(
        t("shareTooFew")
          .replace("{min}", String(PORTRAIT_IMPORT_MIN_IMAGES))
          .replace("{n}", String(group.images.length)),
      );
      setShareCopied(false);
      return;
    }
    setShareFor({ index: groupIndex, name: group.name || group.id });
    setSharePhase("packing");
    setShareText("");
    setShareNotice(null);
    setShareCopied(false);
    try {
      const frames: { bytes: Uint8Array; ext: string }[] = [];
      for (const source of group.images) {
        try {
          const bytes = await fetchExportImageBytes(source);
          if (mediaSniffFromBytes(bytes) === "") {
            throw new Error("frame is not decodable media");
          }
          frames.push({ bytes, ext: extensionForMediaUrl(source, bytes) });
        } catch {
          setSharePhase("ready");
          setShareNotice(t("shareFailed"));
          return;
        }
      }
      const entries: Record<string, Uint8Array | [Uint8Array, { level: number }]> = {
        "portrait.yaml": [strToU8(buildPortraitManifest(group)), { level: 6 }],
      };
      frames.forEach((frame, index) => {
        entries[`${index}${frame.ext}`] = frame.bytes;
      });
      // Immediately unpack the just-built archive in memory and confirm every
      // packed frame de-compresses back to decodable media. A packing bug or a
      // CRC failure is caught right here, before the share text is copied or the
      // zip is downloaded, instead of only surfacing as a failed re-import.
      const zipped = zipSync(entries, { level: 6 });
      const inflated = unzipSync(zipped);
      if (inflated["portrait.yaml"] === undefined) {
        throw new Error("archive round-trip self-check failed: manifest missing");
      }
      frames.forEach((frame, index) => {
        const bytes = inflated[`${index}${frame.ext}`];
        if (!(bytes instanceof Uint8Array) || bytes.length === 0 || mediaSniffFromBytes(bytes) === "") {
          throw new Error("archive round-trip self-check failed for " + index + frame.ext);
        }
      });
      const text = buildShareText(zipped, group);
      if (!text) {
        setSharePhase("ready");
        setShareNotice(t("shareTooBig"));
        return;
      }
      setShareText(text);
      setSharePhase("ready");
    } catch {
      setSharePhase("ready");
      setShareNotice(t("shareFailed"));
    }
  };

  const copyShare = async () => {
    if (!shareText) return;
    if (await copyTextToClipboard(shareText)) setShareCopied(true);
  };

  // ── C2 community directory + submit ───────────────────────────────────────
  const [communityOpen, setCommunityOpen] = useState(false);
  const [communityPhase, setCommunityPhase] = useState<"idle" | "loading" | "ready">("idle");
  const [communityEntries, setCommunityEntries] = useState<CommunityEntry[]>([]);
  const [communityError, setCommunityError] = useState<string | null>(null);
  const [communityNotConfigured, setCommunityNotConfigured] = useState(false);
  // ── C2c: community-entry preview (download-into-memory, show, never import) ──
  // Clicking「预览」on a directory row fetches that entry's remote archive bytes
  // through the same server-side proxy used by import, parses them with the
  // regular extractArchive pipeline, and renders the extracted frames as a
  // thumbnail grid in an overlay. Nothing is persisted or imported — the bytes
  // live only in memory for the lifetime of the opened preview.
  const [previewEntry, setPreviewEntry] = useState<CommunityEntry | null>(null);
  const [previewState, setPreviewState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [previewImages, setPreviewImages] = useState<{ list: { name: string; src: string; remote: boolean }[]; total: number }>({ list: [], total: 0 });
  const [previewMeta, setPreviewMeta] = useState<PortraitImportMeta | null>(null);

  const [submitUrl, setSubmitUrl] = useState("");
  const [submitSetId, setSubmitSetId] = useState("");
  const [submitAuthor, setSubmitAuthor] = useState("");
  const [submitPhase, setSubmitPhase] = useState<"idle" | "submitting" | "done" | "error">("idle");
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);
  // Publish-to-community is a separate, dedicated overlay from the text-share
  // panel: it takes an externally-hosted archive URL + author (the URL is a
  // free-form pointer to any zip the user hosts — it is NOT tied to a local
  // portrait group, so no group selection is required) and submits a row to the
  // community directory. The directory only needs a stable setId key, which we
  // generate automatically on submit. Kept independent so the two intents stay
  // clear and publishing never couples to the open config's groups.
  const [communityShareFor, setCommunityShareFor] = useState<boolean>(false);

  const openCommunityShare = () => {
    setCommunityShareFor(true);
    setSubmitPhase("idle");
    setSubmitMessage(null);
    // Deliberately NOT resetting submitAuthor / submitSetId: the author is
    // prefilled with the signed-in account name (or left blank →「匿名»), and the
    // setId is an optional manual field — reopening keeps the user's edits.
  };

  // ── C2b: current DeepSeek account display name ────────────────────────────
  // Reads the logged-in account's display name through the host Remote service
  // (`ctx.remote.account.getProfile`) so the community share author defaults to
  // the real login name instead of「匿名」. Everything is optional + best-effort:
  // if Remote is absent, the account isn't signed in, or the read fails, we
  // silently keep the legacy manual field (no dependency on dsh-flash).
  const [accountName, setAccountName] = useState<string | null>(null);
  const authorTouched = useRef(false);

  useEffect(() => {
    let alive = true;
    // The `remote` service and its `account` namespace are granted by the bundle's
    // declared `inject` list (see `export const inject`), the same pattern the
    // account settings screen uses. Still best-effort + fully guarded so the config
    // card can never crash: if the host doesn't expose the account, the user isn't
    // signed in, or the read fails, we silently keep the legacy manual field
    // (no dependency on dsh-flash).
    let remoteAccount: RemoteAccountMount["account"] | undefined;
    try {
      remoteAccount = remote?.account;
    } catch {
      remoteAccount = undefined;
    }
    const getProfile = remoteAccount?.getProfile;
    if (typeof getProfile !== "function") return;
    // Best-effort client metadata, mirroring the account screen: active locale +
    // UTC offset. Version is informational only (never a token/secret).
    const localeService = locale as
      | { getSnapshot?: () => { active?: string } }
      | undefined;
    const localeValue = localeService?.getSnapshot?.()?.active;
    const activeLocale = (typeof localeValue === "string" && localeValue) || "zh-CN";
    const meta = {
      version: "dsh-flash-skin",
      locale: activeLocale,
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
    Promise.resolve()
      .then(() => getProfile(meta))
      .then((result) => {
        const profile = result?.value;
        if (!alive) return;
        if (profile && profile.status === "ready" && profile.value) {
          const name = String(profile.value.name ?? profile.value.contact ?? "").trim();
          if (name) setAccountName(name);
        }
      })
      .catch(() => {
        // Account unavailable / not signed in / network — degrade silently.
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Prefill the share author with the login name unless the user has edited the
  // field (respect their explicit choice — including intentionally leaving the
  // author blank to stay「匿名」).
  useEffect(() => {
    if (accountName && !authorTouched.current) setSubmitAuthor(accountName);
  }, [accountName]);

  // Transient, sanitized notice for best-effort feedback-record failures. Kept
  // separate from communityError so it never hides the entry list; auto-clears
  // after a few seconds. Only a generic, status-derived reason is ever shown —
  // never the raw server body, tokens, ids, or the like.
  const [feedbackError, setFeedbackError] = useState<string | null>(null);
  const feedbackErrorTimer = useRef<number | null>(null);
  const showFeedbackError = (message: string | null) => {
    setFeedbackError(message);
    if (feedbackErrorTimer.current !== null) window.clearTimeout(feedbackErrorTimer.current);
    feedbackErrorTimer.current = null;
    if (message) {
      feedbackErrorTimer.current = window.setTimeout(() => setFeedbackError(null), 6000);
    }
  };

  // Reports a successful verified community import so the server can increment
  // the shared set's import_count on its shares row. Returns whether the report
  // landed; a network/4xx/5xx failure returns false (the client-side import
  // already succeeded, so this is only about keeping the counter truthful).
  const reportCommunityImport = async (setId: string): Promise<boolean> => {
    if (!setId) return false;
    try {
      const res = await fetch(COMMUNITY_IMPORT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId }),
      });
      return res.ok;
    } catch {
      return false;
    }
  };

  // Optimistically increments the on-screen import tally for a set after its
  // verified import was reported to the server, so the directory reflects the
  // bump immediately instead of only after a manual refresh.
  const bumpImportCount = (setId: string) => {
    setCommunityEntries((prev) =>
      prev.map((entry) =>
        entry.setId === setId ? { ...entry, importCount: (entry.importCount ?? 0) + 1 } : entry,
      ),
    );
  };

  // Appends one record to the community feedback table for a per-user action
  // (`like` | `unlike` | `import`). This is an append-only log — the server
  // stamps created_at and never merges rows. Network/4xx/5xx do not throw
  // here (feedback stays best-effort and never blocks the UI action), but they
  // ARE reported via `ok` so callers can surface a sanitized notice.
  const reportCommunityFeedback = async (setId: string, action: "like" | "unlike" | "import") => {
    if (!setId) return { ok: true };
    let response: Response;
    try {
      response = await fetch(COMMUNITY_FEEDBACK_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId, action }),
      });
    } catch {
      // Network-level failure: nothing sensitive, but the append did not happen.
      return { ok: false, reason: "flaky" };
    }
    if (!response.ok) {
      // The append was rejected. The reason is derived from the status alone;
      // the response body (which could reference internal ids/table tokens) is
      // intentionally never inspected or shown.
      return { ok: false, reason: response.status === 404 ? "not-configured" : "write-failed" };
    }
    return { ok: true };
  };

  // Best-effort feedback write that surfaces only a sanitized, i18n message on
  // failure — never any secret material — and auto-clears it after a few s.
  const reportFeedbackSafe = async (setId: string, action: "like" | "unlike" | "import") => {
    const res = await reportCommunityFeedback(setId, action);
    if (!res.ok) {
      showFeedbackError(t(res.reason === "not-configured" ? "feedbackWriteNotConfigured" : "feedbackWriteFailed"));
    }
  };

  const fetchCommunity = async () => {
    setCommunityPhase("loading");
    setCommunityError(null);
    setCommunityNotConfigured(false);
    try {
      const response = await fetch(COMMUNITY_PATH);
      const payload = (await response.json().catch(() => null)) as
        | { configured?: unknown; entries?: unknown; error?: { code?: string } | null }
        | null;
      if (!payload || typeof payload !== "object") {
        setCommunityError(t("communityError"));
        return;
      }
      setCommunityNotConfigured(payload.configured !== true && !payload.error);
      setCommunityEntries(
        Array.isArray(payload.entries)
          ? (payload.entries.filter(
              (entry): entry is CommunityEntry =>
                typeof entry === "object" && entry !== null &&
                typeof (entry as CommunityEntry).setId === "string" &&
                typeof (entry as CommunityEntry).url === "string" &&
                typeof (entry as CommunityEntry).entryId === "string",
            ))
          : [],
      );
      if (payload.error) setCommunityError(t("communityError"));
    } catch {
      setCommunityError(t("communityError"));
    } finally {
      setCommunityPhase("ready");
    }
  };

  useEffect(() => {
    if (communityOpen && communityPhase === "idle") void fetchCommunity();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [communityOpen, communityPhase]);

  const importCommunityEntry = async (entry: CommunityEntry) => {
    const md5 = (entry.md5 ?? "").trim();
    // Only community-panel imports report an import count, and only after a
    // successful *verified* import (an MD5 fingerprint was present and matched
    // against the archived bytes). Legacy entries without a fingerprint are never
    // verified, so they never bump the counter.
    const done = await importFromUrl(entry.url, md5 || undefined);
    if (done && md5) {
      // Await the server report and, only when it landed, bump the on-screen
      // tally immediately so the directory reflects the increment without a
      // manual refresh. (The counter is never incremented for unverified or
      // failed reports.)
      if (await reportCommunityImport(entry.setId)) {
        bumpImportCount(entry.setId);
      }
    }
    if (done) {
      // Append a feedback record for this successful import (verified or not).
      void reportFeedbackSafe(entry.setId, "import").catch(() => {});
    }
  };

  // Fetch a community entry's remote archive bytes and render its frames as a
  // read-only thumbnail preview. Unlike import, this path performs NO MD5
  // verification and NO persistence: the bytes are fetched through the shared
  // server-side proxy, parsed by the ordinary extractArchive pipeline, and the
  // extracted frames are turned into in-memory `data:` URLs purely for display.
  // A failure just leaves previewState = "error" — it never blocks the directory
  // and never mutates any configured group.
  const previewCommunityEntry = async (entry: CommunityEntry) => {
    setPreviewEntry(entry);
    setPreviewState("loading");
    setPreviewMeta(null);
    setPreviewImages({ list: [], total: 0 });
    try {
      const trimmed = entry.url.trim();
      const response = await fetch(`${REMOTE_ARCHIVE_PATH}?url=${encodeURIComponent(trimmed)}`);
      if (!response.ok) throw new Error(`archive fetch ${response.status}`);
      const buffer = await response.arrayBuffer();
      const name = decodeURIComponent(
        new URL(trimmed).pathname.split("/").filter(Boolean).pop() ?? "preview.zip",
      );
      const parsed = extractArchive(name, buffer);
      setPreviewMeta(parsed.meta);
      // Embedded frames (always preferred) turn into in-memory data URLs. When
      // the archive ships no frames but its manifest seeds a URL-only image list
      // (a tiny manifest-only share), preview those URLs directly.
      const cap = 64;
      const shown: { name: string; src: string; remote: boolean }[] = [];
      for (let i = 0; i < Math.min(parsed.entries.length, cap); i += 1) {
        const entryItem = parsed.entries[i];
        shown.push({
          name: entryItem.name,
          src: `data:${mediaTypeForEntry(entryItem.name, entryItem.bytes)};base64,${bytesToBase64(entryItem.bytes)}`,
          remote: false,
        });
      }
      if (parsed.entries.length === 0) {
        const manifestImages = parsed.meta?.images ?? [];
        for (let i = 0; i < Math.min(manifestImages.length, cap); i += 1) {
          shown.push({ name: manifestImages[i], src: manifestImages[i], remote: true });
        }
      }
      setPreviewImages({
        list: shown,
        total: Math.max(parsed.entries.length, parsed.meta?.images?.length ?? 0),
      });
      setPreviewState(shown.length === 0 ? "error" : "ready");
    } catch {
      setPreviewState("error");
    }
  };

  const closeCommunityPreview = () => {
    setPreviewEntry(null);
    setPreviewState("idle");
    setPreviewImages({ list: [], total: 0 });
    setPreviewMeta(null);
  };

  const submitCommunityShare = async () => {
    const url = submitUrl.trim();
    const author = submitAuthor.trim();
    if (!url) {
      setSubmitPhase("error");
      setSubmitMessage(t("communityUrlMissing"));
      return;
    }
    setSubmitPhase("submitting");
    setSubmitMessage(null);
    try {
      // The directory is keyed by setId. The user may type a preferred Set ID
      // (normalized by us and again server-side); when the optional field is
      // left blank we fall back to deriving a unique, stable-enough slug from
      // the URL's hostname + a short random suffix.
      const manualId = normalizeCommunitySetIdClient(submitSetId);
      let setId: string;
      if (submitSetId.trim() !== "") {
        if (!manualId) {
          setSubmitPhase("error");
          setSubmitMessage(t("communitySetIdInvalid"));
          return;
        }
        if (manualId.length > COMMUNITY_SET_ID_MAX) {
          setSubmitPhase("error");
          setSubmitMessage(t("communitySetIdTooLong").replace("{max}", String(COMMUNITY_SET_ID_MAX)));
          return;
        }
        setId = manualId;
      } else {
        setId = buildCommunitySetId(url);
      }
      const response = await fetch(COMMUNITY_SUBMIT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ setId, url, author }),
      });
      const payload = (await response.json().catch(() => null)) as
        | { ok?: unknown; entry?: { setId?: unknown }; error?: { code?: string; message?: string } }
        | null;
      if (payload && payload.ok) {
        const returnedId = payload.entry && typeof payload.entry.setId === "string" ? payload.entry.setId : setId;
        setSubmitPhase("done");
        setSubmitMessage(t("communitySubmitDone").replace("{set}", returnedId));
        // Refresh the directory right away so the newly-submitted entry (with
        // its author) shows up on the share page without a manual refresh.
        void fetchCommunity();
      } else {
        const code = payload?.error?.code;
        const message = payload?.error?.message;
        setSubmitPhase("error");
        // Prefer a server-provided detail message, else fall back to the code.
        setSubmitMessage(t("communitySubmitFailed").replace("{message}", message || (code && code !== "internal" ? code : t("communityError"))));
      }
    } catch {
      setSubmitPhase("error");
      setSubmitMessage(t("communitySubmitFailed").replace("{message}", t("communityError")));
    }
  };

  const t = (key: string): string => {
    if (typeof localeT === "function") return localeT(key);
    return CONFIG_TEXTS.en[key] ?? key;
  };

  // Prefer the localStorage fallback mirror when it holds groups: after a Host
  // write that was refused, `groups` here still re-renders (the finally block
  // below bumps busy/editing state) and must then show the locally-persisted set.
  const groups = resolvePortraitGroups(snapshot.value?.portraitGroups ?? []);
  const ready = snapshot.status === "ready";
  const writable = snapshot.writable;

  const commit = async (next: PortraitGroupsConfig, expectedRevision?: number): Promise<boolean> => {
    if (commitInFlight.current) return false;
    commitInFlight.current = true;
    setBusy(true);
    // Strip present-undefined properties from every group before persisting.
    // The desktop ConfigEditor re-parses the serialized patch (YAML) and then
    // requires `effective === next` under `isDeepStrictEqual`; a key left as
    // `undefined` in memory (e.g. an emptied bilingual name) is dropped by the
    // YAML round-trip while still present on `next`, so any such property would
    // fail that equality and surface as a generic "overridden by home patch"
    // refusal. Dropping the key (≡ absent) is schema-neutral and round-trips.
    let sanitized: PortraitGroupsConfig;
    try {
      sanitized = next.map((group) => {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(group)) {
          if (value !== undefined) out[key] = value;
        }
        return out as PortraitGroupConfig;
      });
      const ops = [{ op: "set" as const, path: ["portraitGroups"], value: sanitized }];
      // First attempt carries the snapshot revision so an externally-advanced
      // document is rejected cleanly instead of clobbered. On desktop the
      // on-disk Loader/HMR reconcile can advance the host revision between the
      // mirror snapshot and the write, so a stale revision surfaces as a
      // *conflict* (host returns false, never throws). Retry once with an
      // unconditional write (expectedRevision = undefined = "write no matter
      // what" per the host API) to recover from that fence exactly; a genuine
      // schema/validation refusal is returned again and stays a false.
      let accepted = await form.mutate(ops, expectedRevision ?? snapshot.revision);
      if (!accepted) {
        console.warn(
          "[dsh-flash-skin] portrait-groups write stale/refused; retrying as unconditional:",
          { rev: expectedRevision ?? snapshot.revision },
        );
        accepted = await form.mutate(ops, undefined);
      }
      if (!accepted) {
        // Host refused the write (e.g. the config editor's "overridden by a
        // home patch" guard). Keep the change alive by falling back to the
        // localStorage mirror — the read path prefers it when present, so the
        // UI below continues to reflect these groups even though the Host
        // patch could not be updated.
        console.warn("[dsh-flash-skin] portrait-groups write rejected by host; keeping change in localStorage fallback");
        writeLocalPortraitGroups(sanitized);
        // configForm won't emit for a refused write, so push straight into the
        // presenter to make the new group set apply live (no refresh needed).
        onGroupsChange?.(sanitized);
        return true;
      }
      // Host accepted the write; keep the local mirror coherent with it so a
      // later fallback read never surfaces stale groups.
      writeLocalPortraitGroups(sanitized);
      return true;
    } catch (error) {
      // 传输失败：此前靠订阅把 Host 镜像重新同步回来（即改动会被回滚），
      // 但这样新建/导入就"存不住"。改为只要拿到了可持久化的 sanitized 值
      // 就写进 localStorage 兜底仓库，让改动存活；同时把被吞掉的拒绝原因
      // 也一并可见，便于排障。
      if (sanitized) {
        writeLocalPortraitGroups(sanitized);
        // Same fallback push as the refused-write path: configForm won't fire.
        onGroupsChange?.(sanitized);
      }
      console.error("[dsh-flash-skin] portrait-groups commit rejected:", error);
      return true;
    } finally {
      commitInFlight.current = false;
      setBusy(false);
      setEditing(null);
    }
  };

  if (!ready) {
    return (
      <section className="flash-portrait-groups" data-plugin={PACKAGE_ID} data-state="loading">
        <p className="flash-portrait-groups__notice flash-portrait-groups__notice--root">{t("loading")}</p>
      </section>
    );
  }

  const withGroup = (groupIndex: number, update: (group: PortraitGroupConfig) => PortraitGroupConfig) => {
    const next = groups.slice();
    next[groupIndex] = update(next[groupIndex]);
    return next;
  };

  // Click-driven threshold: move the light/dark boundary with the left/right
  // arrows that flank the divider. No mouse drag. `darkLevel` is an integer
  // slider stop on the shared dynamic axis 0..dividerAxisMax(group frame count)
  // (persisted as-is); each press advances one integer stop via
  // `nextDividerLevel`, and its boundary is clamped on that same dynamic scale.
  const stepDivider = (groupIndex: number, delta: -1 | 1) => {
    if (!writable || busy) return;
    const group = groups[groupIndex];
    const current = group?.darkLevel ?? MAX_LEVEL - 1;
    const next = nextDividerLevel(current, delta, group?.images.length ?? 0);
    if (next !== current) {
      void commit(withGroup(groupIndex, (g) => ({ ...g, darkLevel: next })));
    }
  };

  // The light/dark divider for one group: two arrow buttons flanking the
  // handle, plus the handle itself. Render it wherever the threshold lands —
  // between images, after the last image at the far-right edge, or as a
  // still-usable placeholder on a brand-new (image-less) group so the
  // threshold control is always present and adjustable.
  const renderDivider = (dividerKey: string | number, groupIndex: number, effectiveDark: number, frameCount: number) => (
    <li
      key={dividerKey}
      className="flash-portrait-group__divider"
      aria-label={t("darkLevel")}
      title={t("darkLevelHint")}
    >
      <button
        type="button"
        className="flash-portrait-group__divider-arrow"
        aria-label={t("dividerLeft")}
        disabled={!writable || busy || effectiveDark <= 0}
        onClick={() => stepDivider(groupIndex, -1)}
      >
        ◀
      </button>
      <span className="flash-portrait-group__divider-handle" aria-hidden="true" />
      <button
        type="button"
        className="flash-portrait-group__divider-arrow"
        aria-label={t("dividerRight")}
        disabled={!writable || busy || effectiveDark >= dividerAxisMax(frameCount)}
        onClick={() => stepDivider(groupIndex, +1)}
      >
        ▶
      </button>
    </li>
  );

  const commitField = (groupIndex: number, kind: "id" | "zh" | "en", raw: string) => {
    const trimmed = raw.trim();
    const group = groups[groupIndex];
    if (!group) return;
    // The set id must stay non-empty: it drives persistence and the portrait
    // source lookup. Empty zh/en values just remove the override (fall back to
    // the built-in default names, then `name`).
    if (kind === "id" && trimmed === "") return;
    const def = defaultSetIdentity(group.id);
    if (
      (kind === "id" && trimmed === group.id) ||
      (kind === "zh" && trimmed === (group.zh?.trim() ?? def?.zh ?? group.name)) ||
      (kind === "en" && trimmed === (group.en?.trim() ?? def?.en ?? group.name))
    ) return;
    const next = withGroup(groupIndex, (g) => {
      if (kind === "id") return { ...g, id: trimmed };
      if (kind === "zh") return { ...g, zh: trimmed || undefined };
      return { ...g, en: trimmed || undefined };
    });
    void commit(next);
  };

  const deleteGroup = (groupIndex: number) => {
    void commit(groups.filter((_, index) => index !== groupIndex));
  };

  // Pack a group's images plus its identity/threshold manifest into a .zip and
  // download it. Read-only (no config mutation), so it works even when the
  // document is not writable. Fails as a whole rather than emitting a partial
  // archive that would silently drop frames on re-import.
  const exportGroup = async (groupIndex: number) => {
    const group = groups[groupIndex];
    if (!group) return;
    if (group.images.length === 0) {
      setFileError(t("exportNoImages"));
      return;
    }
    if (group.images.length < PORTRAIT_IMPORT_MIN_IMAGES) {
      setFileError(
        t("exportTooFew")
          .replace("{min}", String(PORTRAIT_IMPORT_MIN_IMAGES))
          .replace("{n}", String(group.images.length)),
      );
      return;
    }
    setBusy(true);
    try {
      const frames: { bytes: Uint8Array; ext: string }[] = [];
      for (const source of group.images) {
        try {
          const bytes = await fetchExportImageBytes(source);
          if (mediaSniffFromBytes(bytes) === "") {
            throw new Error("frame is not decodable media");
          }
          frames.push({ bytes, ext: extensionForMediaUrl(source, bytes) });
        } catch {
          setFileError(t("exportDownloadFailed").replace("{n}", String(group.images.length)));
          return;
        }
      }
      const entries: Record<string, Uint8Array | [Uint8Array, { level: number }]> = {
        "portrait.yaml": [strToU8(buildPortraitManifest(group)), { level: 6 }],
      };
      frames.forEach((frame, index) => {
        entries[`${index}${frame.ext}`] = frame.bytes;
      });
      // Synchronous zip build; with ≤64 sub-2MB frames this is comfortably fast.
      const zipped = zipSync(entries, { level: 6 });
      // Immediately unpack the fresh archive in memory and confirm every packed
      // frame de-compresses back to a decodable image. A packing bug or a CRC
      // failure surfaces here, before a broken .zip is handed to the browser,
      // instead of only appearing as a failed re-import later.
      const inflated = unzipSync(zipped);
      let failedFrame: string | null = null;
      frames.forEach((frame, index) => {
        const bytes = inflated[`${index}${frame.ext}`];
        if (!(bytes instanceof Uint8Array) || bytes.length === 0 || mediaSniffFromBytes(bytes) === "") {
          failedFrame = `${index}${frame.ext}`;
        }
      });
      if (failedFrame !== null || inflated["portrait.yaml"] === undefined) {
        setFileError(t("exportDownloadFailed").replace("{n}", String(group.images.length)));
        return;
      }
      downloadBytes(zipped, `${sanitizeExportBase(group.id)}.zip`, "application/zip");
      // Shown on the card's single status line, just like import success.
      setFileError(t("exportDone"));
    } finally {
      setBusy(false);
    }
  };

  const addGroup = () => {
    // 新建组的默认中英文名各自取固定文案，而不是界面当前语言的 t() 单值：
    // 否则英文界面新建时 zh 也会被记为 "New group"，切回中文界面后设置行就显示英文名。
    const next = [...groups, {
      id: newGroupId(),
      name: CONFIG_TEXTS.zh.defaultGroup,
      zh: CONFIG_TEXTS.zh.defaultGroup,
      en: CONFIG_TEXTS.en.defaultGroup,
      images: [],
    }];
    void (async () => {
      const ok = await commit(next);
      // A refused write (host returns false, no throw) must not look like a
      // successful create: surface the same rejection notice the import path
      // uses, otherwise a silent no-op is indistinguishable from success.
      if (!ok) setFileError(t("zipSaveFailed"));
    })();
  };

  const moveGroup = (groupIndex: number, delta: -1 | 1) => {
    const targetIndex = groupIndex + delta;
    const target = groups[targetIndex];
    if (target === undefined) return;
    const next = groups.slice();
    next[groupIndex] = target;
    next[targetIndex] = groups[groupIndex];
    void commit(next);
  };

  const addImage = (groupIndex: number, url: string) => {
    const trimmed = url.trim();
    if (trimmed === "") return;
    const next = withGroup(groupIndex, (group) => ({ ...group, images: [...group.images, trimmed] }));
    void commit(next);
  };

  const removeImage = (groupIndex: number, imageIndex: number) => {
    const next = withGroup(groupIndex, (group) => ({
      ...group,
      images: group.images.filter((_, index) => index !== imageIndex),
    }));
    void commit(next);
  };

  const moveImage = (groupIndex: number, imageIndex: number, delta: -1 | 1) => {
    const targetIndex = imageIndex + delta;
    const images = groups[groupIndex]?.images;
    const target = images?.[targetIndex];
    if (target === undefined) return;
    const next = withGroup(groupIndex, (group) => {
      const nextImages = group.images.slice();
      nextImages[imageIndex] = target;
      nextImages[targetIndex] = group.images[imageIndex];
      return { ...group, images: nextImages };
    });
    void commit(next);
  };

  const replaceImage = (groupIndex: number, imageIndex: number, url: string) => {
    const trimmed = url.trim();
    if (trimmed === "") return;
    const next = withGroup(groupIndex, (group) => ({
      ...group,
      images: group.images.map((src, index) => (index === imageIndex ? trimmed : src)),
    }));
    void commit(next);
  };

  const openLocalPicker = (kind: "add" | "replace", groupIndex: number, imageIndex?: number) => {
    if (!writable || busy) return;
    pendingPick.current = { kind, groupIndex, imageIndex };
    fileInputRef.current?.click();
  };

  const onFileInputChange = async (event: ReactChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // Reset so picking the same file again re-triggers change.
    input.value = "";
    if (file === undefined) return;
    const pick = pendingPick.current;
    pendingPick.current = null;
    if (!pick) return;
    const isVideo = file.type.startsWith("video/");
    if (!file.type.startsWith("image/") && !isVideo) {
      setFileError(t("fileNotImage"));
      return;
    }
    if (file.size > (isVideo ? MAX_LOCAL_VIDEO_BYTES : MAX_LOCAL_IMAGE_BYTES)) {
      setFileError(t(isVideo ? "fileTooLargeVideo" : "fileTooLarge"));
      return;
    }
    try {
      // Both persisted media kinds now ride the same URL-only model: images go
      // through the host attachments store (the /attachment route archive
      // imports use), videos through the verbatim-file channel — so `config`
      // only ever holds compact serve URLs, never multi-MB base64 data URLs
      // that would blow the settings quota.
      const src = isVideo ? await postSingleVideo(file) : await postSingleImage(file);
      setFileError(null);
      if (pick.kind === "replace" && pick.imageIndex !== undefined) {
        replaceImage(pick.groupIndex, pick.imageIndex, src);
      } else {
        addImage(pick.groupIndex, src);
      }
    } catch {
      setFileError(t("uploadFailed"));
    }
  };

  // ── Folder batch import ───────────────────────────────────────────────────
  // Append resolved media URL(s) to an existing group in one commit. Accepts a
  // single URL or a list (folder pick / URL add), and no-ops on an empty list
  // so callers can batch without an extra emptiness check.
  const addImages = (groupIndex: number, urls: string[]) => {
    if (urls.length === 0) return;
    const next = withGroup(groupIndex, (group) => ({ ...group, images: [...group.images, ...urls] }));
    void commit(next);
  };

  // Create a brand-new group seeded with the given resolved media URLs in a
  // single commit. The optional base names (defaulting to the fixed built-in
  // bilingual placeholders) avoid recording the live UI locale as a permanent
  // name, mirroring addGroup's reasoning. darkLevel rides the shared dynamic
  // axis for the new frame count.
  const addGroupWithImages = (urls: string[], baseZh?: string, baseEn?: string) => {
    if (urls.length === 0) return;
    const zh = (baseZh || "").trim() || CONFIG_TEXTS.zh.defaultGroup;
    const en = (baseEn || "").trim() || CONFIG_TEXTS.en.defaultGroup;
    const next: PortraitGroupsConfig = [...groups, {
      id: newGroupId(),
      name: zh,
      zh,
      en,
      darkLevel: clampLevel(MAX_LEVEL - 1, dividerAxisMax(urls.length)),
      images: urls,
    }];
    void commit(next);
  };

  // Open the folder picker for a destination. "newGroup" targets a fresh group
  // (the folder base name is used as the group name); "group" appends into an
  // existing group at groupIndex.
  const openFolderPicker = (target: { kind: "newGroup"; name?: string } | { kind: "group"; groupIndex: number }) => {
    if (!writable || busy) return;
    folderPickTarget.current = target;
    folderInputRef.current?.click();
  };

  // Resolve one local media File into its persistent reference, mirroring the
  // single-file picker: images are uploaded to the host attachments store so the
  // config only stores a serve URL, ambient videos go through the host
  // verbatim-file upload route (also URL-only). Throws on an
  // unsupported/oversized file or a failed upload.
  const resolveLocalMedia = async (file: File): Promise<string> => {
    const isVideo = file.type.startsWith("video/");
    if (!file.type.startsWith("image/") && !isVideo) {
      throw new Error("unsupported media type");
    }
    if (file.size > (isVideo ? MAX_LOCAL_VIDEO_BYTES : MAX_LOCAL_IMAGE_BYTES)) {
      throw new Error(isVideo ? "video too large" : "image too large");
    }
    return isVideo ? postSingleVideo(file) : postSingleImage(file);
  };

  const onFolderInputChange = async (event: ReactChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const target = folderPickTarget.current;
    folderPickTarget.current = null;
    const files = Array.from(input.files ?? []);
    // Reset so re-picking the same folder re-triggers change.
    input.value = "";
    if (!target || files.length === 0) return;
    setBusy(true);
    const urls: string[] = [];
    try {
      for (const file of files) {
        try {
          urls.push(await resolveLocalMedia(file));
        } catch {
          // Skip unsupported/oversized/unreadable files; keep the rest.
        }
      }
    } finally {
      setBusy(false);
    }
    if (urls.length === 0) {
      setFileError(t("fileNotMediaFolder"));
      return;
    }
    setFileError(null);
    let notice: string;
    if (target.kind === "newGroup") {
      // No single folder name exists for a loose multi-select, so name the new
      // group after an explicit target name when given, else the first file's
      // basename without its extension.
      const groupName = (target.name || "") || files[0]?.name.replace(/\.[^.]+$/, "") || "";
      addGroupWithImages(urls, groupName, groupName);
      notice = t("folderImported").replace("{n}", String(urls.length));
    } else {
      addImages(target.groupIndex, urls);
      notice = t("folderAppended").replace("{n}", String(urls.length));
    }
    setFileError(notice);
  };

  // ── Archive batch import ──────────────────────────────────────────────────
  // A second hidden <input type=file> accepts `.zip`, `.tar`, `.tar.gz` (and
  // bare `.gz`) archives. The archive is inflated client-side (vendored fflate
  // for zip/gzip, plus a tiny built-in tar reader); every valid image inside is
  // uploaded to the host attachments store, which persists the file and returns
  // a content-addressed serve URL. The config keeps only those URL refs, never
  // the raw bytes, so `portraitGroups.images[]` stays URL-only like the
  // built-in sets. Batch order mirrors the archive entry order.
  const archiveInputRef = useRef<HTMLInputElement | null>(null);

  const importArchive = () => {
    if (!writable || busy) return;
    archiveInputRef.current?.click();
  };

  // Seed a new group from an imported archive. The (optional) archive manifest
  // provides the set id, Chinese/English names and light/dark threshold; any
  // absent field falls back to the built-in defaults, and the id always stays
  // non-empty and unique among the existing groups. Import-time id conflicts
  // are surfaced for the user to resolve first (see onArchiveInputChange) —
  // this loop is a belt-and-braces dedupe for any id passed straight through,
  // and archives without a manifest id get an auto-generated one. Imported
  // values are just seeded defaults — the group remains fully editable
  // afterwards like any other.
  const insertImportedGroup = async (images: string[], meta?: PortraitImportMeta): Promise<boolean> => {
    const defaultZh = CONFIG_TEXTS.zh.defaultGroup;
    const defaultEn = CONFIG_TEXTS.en.defaultGroup;
    const baseId = meta?.id && meta.id.length > 0 ? meta.id : newGroupId();
    const existingIds = new Set(groups.map((group) => group.id));
    let id = baseId;
    for (let suffix = 2; existingIds.has(id); suffix += 1) {
      id = `${baseId}-${suffix}`;
    }
    const zh = meta?.zh || defaultZh;
    const en = meta?.en || defaultEn;
    const next: PortraitGroupsConfig = [...groups, {
      id,
      name: zh,
      zh,
      en,
      darkLevel: clampLevel(meta?.darkLevel ?? MAX_LEVEL - 1, dividerAxisMax(images.length)),
      images,
    }];
    return commit(next);
  };

  const onArchiveInputChange = async (event: ReactChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    // Reset so picking the same archive again re-triggers change.
    input.value = "";
    if (file === undefined) return;
    if (!ARCHIVE_EXT_RE.test(file.name)) {
      setFileError(t("fileNotZip"));
      return;
    }
    let buffer: ArrayBuffer;
    try {
      buffer = await readLocalFileAsArrayBuffer(file);
    } catch {
      setFileError(t("zipParseFailed"));
      return;
    }
    await runArchiveImport(file.name, buffer);
  };

  // Shared engine for every archive-import source in the card: local picker,
  // bundled examples and pasted network URLs all funnel into this so they
  // behave identically (same parse, same upload, same conflict handling).
  // Handles the parse → upload → insert pipeline and any error/conflict notice.
  const runArchiveImport = async (
    name: string,
    buffer: ArrayBuffer,
    shareMeta?: PortraitGroupManifestSource,
  ) => {
    if (!writable || busy) return;
    setBusy(true);
    try {
      let entries: ZipImageEntry[];
      let skippedOversize: number;
      let meta: PortraitImportMeta | null = null;
      try {
        const parsed = extractArchive(name, buffer);
        entries = parsed.entries;
        skippedOversize = parsed.skippedOversize;
        meta = parsed.meta;
      } catch {
        setFileError(t("zipParseFailed"));
        return;
      }
      // A pasted C1 share line carries the original group's settings verbatim in
      // its header manifest — including the raw (possibly non-integer, fine-grained)
      // light/dark threshold that the archive's rounded portrait.yaml would blur to
      // the nearest slider stop. Prefer the header so a share → import round-trip
      // restores the divider exactly where it was on the exporting device. Any
      // archive-side metadata (e.g. a URL-only `images:` seed list) still merges in.
      if (shareMeta) {
        meta = { ...shareMeta, ...(meta ?? {}) };
      }
      // The manifest may carry `images:` URLs to seed the group when the archive
      // itself ships no embedded frames (a tiny, URL-only manifest archive).
      // When the archive does carry frames those always win — the manifest list
      // is only a fallback for archives that contain no bytes at all.
      const manifestImages = meta?.images ?? [];
      if (entries.length === 0 && manifestImages.length === 0) {
        setFileError(
          skippedOversize > 0
            ? t("zipSkippedOversize").replace("{n}", String(skippedOversize))
            : t("zipNoImages"),
        );
        return;
      }
      try {
        let images: string[];
        let notice: string;
        if (entries.length > 0) {
          // Upload the extracted frames to the host attachments store; the server
          // persists each file and replies with content-addressed serve URLs that
          // we store as plain image refs (config never carries the raw bytes).
          images = await uploadArchiveImages(entries);
          notice = t("zipImported").replace("{n}", String(images.length));
        } else {
          // No embedded frames — seed the group straight from the manifest's
          // URL list (kept URL-only like every other group's images).
          images = manifestImages;
          notice = t("metaImported").replace("{n}", String(images.length));
        }
        if (meta) {
          notice += " " + t("zipImportedMeta");
        }
        // When the archive carries embedded frames (which always win) but its
        // manifest also declared an image list, surface a notice if the two
        // disagree — the manifest count then differs from what was imported.
        if (
          entries.length > 0
          && manifestImages.length > 0
          && manifestImages.length !== images.length
        ) {
          notice += " " + t("zipManifestCountMismatch")
            .replace("{manifest}", String(manifestImages.length))
            .replace("{imported}", String(images.length));
        }
        if (skippedOversize > 0) {
          notice += " " + t("zipSkippedOversize").replace("{n}", String(skippedOversize));
        }
        // Reject external imports that carry fewer frames than a meaningful
        // portrait group needs (>= PORTRAIT_IMPORT_MIN_IMAGES). The brand-new
        // empty placeholder group is exempt: it is grown locally frame by frame.
        if (images.length < PORTRAIT_IMPORT_MIN_IMAGES) {
          setFileError(
            t("zipTooFewImages")
              .replace("{min}", String(PORTRAIT_IMPORT_MIN_IMAGES))
              .replace("{n}", String(images.length)),
          );
          return;
        }
        if (meta?.id && groups.some((group) => group.id === meta.id)) {
          // The manifest's set id collides with an existing group: surface the
          // conflict and let the user confirm a unique id, rather than silently
          // renaming it. The uploaded images are kept until then.
          setPendingImport({
            images,
            meta,
            originalId: meta.id,
            draftId: suggestUniqueId(meta.id),
            notice,
          });
          return;
        }
        if (await insertImportedGroup(images, meta ?? undefined)) {
          setFileError(notice);
        } else {
          // The group data was parsed and uploaded, but the actual config write
          // was rejected (e.g. Host refuses volatile writes for this namespace),
          // so the list stays unchanged. Be explicit instead of implying success.
          setFileError(t("zipSaveFailed"));
        }
      } catch {
        setFileError(t("zipParseFailed"));
      } finally {
        setBusy(false);
      }
    } finally {
      setBusy(false);
    }
  };

  // Fetch and import an archive from a pasted http(s) URL, or decode a pasted
  // C1 share text. The URL fetch goes through the server-side proxy route so a
  // hosting site's CORS policy never blocks the request; both paths sink into
  // the same engine as a local pick. Read-only, so imports work even when the
  // document is not writable — the group is staged for a later save.
  const importFromUrl = async (rawUrl: string, expectedMd5?: string): Promise<boolean> => {
    if (!writable || busy) return false;
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      setFileError(t("netEmpty"));
      return false;
    }
    // A C1 share line carries the whole archive inline; rebuild from its bytes
    // instead of fetching anything. Guarded here (not in the UI) so both the
    // network input and the community panel accept a share paste.
    const share = parseShareText(trimmed);
    if (share) {
      const slug = (share.manifest.id || "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
      const name = `${slug || "share"}.zip`;
      setFileError(null);
      setBusy(true);
      try {
        const zipBytes = share.zip;
        const buffer = new ArrayBuffer(zipBytes.byteLength);
        new Uint8Array(buffer).set(zipBytes);
        await runArchiveImport(name, buffer, share.manifest);
        return true;
      } catch {
        setFileError(t("zipParseFailed"));
        return false;
      } finally {
        setBusy(false);
      }
    }
    let name: string;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        setFileError(t("zipBadLink"));
        return false;
      }
      name = decodeURIComponent(parsed.pathname.split("/").filter(Boolean).pop() ?? "");
    } catch {
      setFileError(t("zipBadLink"));
      return false;
    }
    if (!ARCHIVE_EXT_RE.test(name)) {
      setFileError(t("zipBadLink"));
      return false;
    }
    setFileError(null);
    setBusy(true);
    try {
      const response = await fetch(`${REMOTE_ARCHIVE_PATH}?url=${encodeURIComponent(trimmed)}`);
      if (!response.ok) throw new Error(`archive fetch ${response.status}`);
      // Integrity check (community-panel import only): the server fingerprints
      // the downloaded bytes; a mismatch means the url now points at different
      // content than when it was shared — refuse to import rather than ingest a
      // possibly-tampered archive. Raw pasted links (no expected fingerprint)
      // skip this guard.
      if (expectedMd5) {
        const actual = response.headers.get("X-Archive-Md5") ?? "";
        if (actual !== expectedMd5) {
          setFileError(t("communityTampered"));
          return false;
        }
      }
      const buffer = await response.arrayBuffer();
      await runArchiveImport(name, buffer);
      // Only a fully-imported, verified URL contributes a community import count.
      return !!expectedMd5;
    } catch {
      setFileError(t("zipParseFailed"));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const [netUrl, setNetUrl] = useState("");

  // Smallest unique variant of `baseId` against the current groups: the id itself
  // when free, else `-2`, `-3`, …
  const suggestUniqueId = (baseId: string): string => {
    if (!groups.some((group) => group.id === baseId)) return baseId;
    for (let suffix = 2; ; suffix += 1) {
      const candidate = `${baseId}-${suffix}`;
      if (!groups.some((group) => group.id === candidate)) return candidate;
    }
  };

  const confirmImport = async () => {
    if (!pendingImport) return;
    // Second gate: never import a group whose resolved frame list is below the
    // minimum, even when the pending import was seeded some other way.
    if (pendingImport.images.length < PORTRAIT_IMPORT_MIN_IMAGES) {
      setFileError(
        t("zipTooFewImages")
          .replace("{min}", String(PORTRAIT_IMPORT_MIN_IMAGES))
          .replace("{n}", String(pendingImport.images.length)),
      );
      setPendingImport(null);
      return;
    }
    const draftId = pendingImport.draftId.trim();
    if (!draftId) return;
    if (groups.some((group) => group.id === draftId)) {
      // Still colliding — nudge back to a free variant and let the user retry.
      setPendingImport({ ...pendingImport, draftId: suggestUniqueId(draftId) });
      return;
    }
    const meta: PortraitImportMeta = { ...pendingImport.meta, id: draftId };
    if (await insertImportedGroup(pendingImport.images, meta)) {
      setFileError(pendingImport.notice);
    } else {
      setFileError(t("zipSaveFailed"));
    }
    setPendingImport(null);
  };

  const cancelImport = () => {
    setPendingImport(null);
    setFileError(null);
  };

  // One inline input per identity field (set id / Chinese name / English name),
  // each wrapped in a <label> so the field shows a visible caption (Set ID /
  // 中文名称 / 英文名称) and clicking the caption focuses the input.
  // IME-friendly: edits buffer in `editing` and commit to the config on blur or
  // Enter; renaming the id only affects persistence once that group is selected
  // again, as the identityHint explains. Clearing zh/en removes the override
  // and re-falls back to the built-in default name (when the id is a built-in
  // one) or `name`.
  const identityInput = (groupIndex: number, kind: "id" | "zh" | "en") => {
    const group = groups[groupIndex];
    if (!group) return null;
    const editingField = editing?.kind === kind && editing.groupIndex === groupIndex;
    const def = defaultSetIdentity(group.id);
    const current =
      kind === "id" ? group.id
        : kind === "zh" ? (group.zh?.trim() ?? def?.zh ?? group.name)
        : (group.en?.trim() ?? def?.en ?? group.name);
    const caption = kind === "id" ? t("setId") : kind === "zh" ? t("zhName") : t("enName");
    return (
      <label key={kind} className={kind === "id"
        ? "flash-portrait-group__field flash-portrait-group__field--id"
        : "flash-portrait-group__field"}>
        <span className="flash-portrait-group__field-caption">{caption}</span>
        <input
          className={
            kind === "id"
              ? "flash-portrait-group__name flash-portrait-group__name--id"
              : "flash-portrait-group__name flash-portrait-group__name--lang"
          }
          placeholder={kind === "id" ? t("setIdPlaceholder") : undefined}
          value={editingField ? editing.value : current}
          disabled={!writable || busy}
          onFocus={() => setEditing({ kind, groupIndex, value: current })}
          onChange={(event) => setEditing({ kind, groupIndex, value: event.currentTarget.value })}
          onBlur={() => {
            if (editingField) commitField(groupIndex, kind, editing.value);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") event.currentTarget.blur();
            if (event.key === "Escape") setEditing(null);
          }}
        />
      </label>
    );
  };

  return (
    <section
      ref={cardRef}
      className={`flash-portrait-groups${collapsed ? "" : " flash-portrait-groups--open"}`}
      data-plugin={PACKAGE_ID}
      data-state={writable ? "ready" : "readonly"}
    >
      <button
        type="button"
        className="flash-portrait-groups__head"
        aria-expanded={!collapsed}
        aria-controls="flash-portrait-groups__body"
        onClick={() => setCollapsed((v) => !v)}
      >
        <span className="flash-portrait-groups__head-text">
          <span className="flash-portrait-groups__title">{t("cardTitle")}</span>
          <span className="flash-portrait-groups__desc">{t("cardDesc")}</span>
        </span>
        <IconChevronDownOutlineRegular
          className={`flash-portrait-groups__chevron${collapsed ? "" : " flash-portrait-groups__chevron--open"}`}
          aria-hidden="true"
        />
      </button>
      <div className="flash-portrait-groups__body" id="flash-portrait-groups__body">
        {!writable && <p className="flash-portrait-groups__notice" role="status">{t("readOnly")}</p>}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/mp4,video/webm,.mp4,.webm"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={onFileInputChange}
      />
      <input
        ref={folderInputRef}
        type="file"
        // A plain multi-file picker (not webkitdirectory, which locks the native
        // dialog into pick-a-folder mode and forbids multi-selecting loose
        // files). With `multiple` the OS file dialog lets the user Ctrl/Shift
        // select images/videos scattered across several folders in one pass.
        multiple
        accept="image/*,video/mp4,video/webm,.mp4,.webm"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={onFolderInputChange}
      />
      <input
        ref={archiveInputRef}
        type="file"
        accept=".zip,.tar,.tar.gz,.tgz,.gz,application/zip,application/x-zip-compressed,application/x-tar,application/gzip,application/x-gzip"
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={onArchiveInputChange}
      />
      {fileError && (
        <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
          {fileError}
        </p>
      )}

      {pendingImport && (
        <div
          className="flash-portrait-groups__conflict"
          role="dialog"
          aria-label={t("importIdConflict").replace("{id}", pendingImport.originalId)}
        >
          <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
            {t("importIdConflict").replace("{id}", pendingImport.originalId)}
          </p>
          <div className="flash-portrait-groups__conflict-actions">
            <label className="flash-portrait-group__field">
              <span className="flash-portrait-group__field-caption">{t("setId")}</span>
              <input
                className="flash-portrait-group__name flash-portrait-group__name--id"
                value={pendingImport.draftId}
                onChange={(event) => setPendingImport({ ...pendingImport, draftId: event.currentTarget.value })}
                onBlur={() => {
                  const trimmed = pendingImport.draftId.trim();
                  if (!trimmed) return;
                  setPendingImport({
                    ...pendingImport,
                    draftId: groups.some((group) => group.id === trimmed) ? suggestUniqueId(trimmed) : trimmed,
                  });
                }}
              />
            </label>
            <div className="flash-portrait-group__actions">
              <button
                type="button"
                disabled={
                  !pendingImport.draftId.trim()
                  || groups.some((group) => group.id === pendingImport.draftId.trim())
                }
                onClick={confirmImport}
              >
                {t("importConfirm")}
              </button>
              <button type="button" className="flash-portrait-group__danger" onClick={cancelImport}>
                {t("importCancel")}
              </button>
            </div>
          </div>
        </div>
      )}

      {groups.length === 0 && (
        <div className="flash-portrait-groups__empty">
          <p>{t("empty")}</p>
        </div>
      )}

      <ol className="flash-portrait-groups__groups">
        {groups.map((group, groupIndex) => {
          const editingAdd = editing?.kind === "add" && editing.groupIndex === groupIndex;
          return (
            <li key={group.id} className="flash-portrait-group">
              <header className="flash-portrait-group__head">
                <div className="flash-portrait-group__identity">
                  {identityInput(groupIndex, "id")}
                  {identityInput(groupIndex, "zh")}
                  {identityInput(groupIndex, "en")}
                </div>
                <div className="flash-portrait-group__actions">
                  <button
                    type="button"
                    title={t("moveGroupUp")}
                    disabled={!writable || busy || groupIndex === 0}
                    onClick={() => moveGroup(groupIndex, -1)}
                  >
                    {t("moveGroupUp")}
                  </button>
                  <button
                    type="button"
                    title={t("moveGroupDown")}
                    disabled={!writable || busy || groupIndex === groups.length - 1}
                    onClick={() => moveGroup(groupIndex, +1)}
                  >
                    {t("moveGroupDown")}
                  </button>
                  <button
                    type="button"
                    className="flash-portrait-group__share"
                    title={t("shareGroupTitle")}
                    disabled={busy || group.images.length < PORTRAIT_IMPORT_MIN_IMAGES}
                    onClick={() => void shareGroup(groupIndex)}
                  >
                    {t("shareGroup")}
                  </button>
                  <button
                    type="button"
                    className="flash-portrait-group__export"
                    title={t("exportGroupTitle")}
                    // Export is read-only (never mutates the config), so it also
                    // works when the document is not writable.
                    disabled={busy || group.images.length < PORTRAIT_IMPORT_MIN_IMAGES}
                    onClick={() => void exportGroup(groupIndex)}
                  >
                    {t("exportGroup")}
                  </button>
                  <button
                    type="button"
                    className="flash-portrait-group__danger"
                    disabled={!writable || busy}
                    onClick={() => deleteGroup(groupIndex)}
                  >
                    {t("deleteGroup")}
                  </button>
                </div>
              </header>

              {group.images.length < PORTRAIT_IMPORT_MIN_IMAGES && (
                <p className="flash-portrait-groups__hint flash-portrait-group__too-few">
                  {t("tooFewImagesHint")
                    .replace("{min}", String(PORTRAIT_IMPORT_MIN_IMAGES))
                    .replace("{n}", String(group.images.length))}
                </p>
              )}

              <p className="flash-portrait-groups__hint flash-portrait-group__divider-hint">
                {t("dividerHint")}
              </p>
              <ol
                className="flash-portrait-group__images"
              >
                {group.images.map((src, imageIndex) => {
                  const editingReplace =
                    editing?.kind === "replace" &&
                    editing.groupIndex === groupIndex &&
                    editing.imageIndex === imageIndex;
                  const confirmingRemove =
                    confirmRemove?.groupIndex === groupIndex && confirmRemove?.imageIndex === imageIndex;
                  const count = group.images.length;
                  const effectiveDark = group.darkLevel ?? MAX_LEVEL - 1;
                  const boundary = boundaryForDarkLevel(count, effectiveDark);
                  const isVideoLike = mediaKindForUrl(src) === "video";
                  return (
                    <Fragment key={imageIndex}>
                      {imageIndex === boundary && count > 0 && (
                        renderDivider(imageIndex, groupIndex, effectiveDark, count)
                      )}
                      <li className="flash-portrait-group__image">
                      {editingReplace ? (
                        <>
                          <input
                            className="flash-portrait-group__url"
                            autoFocus
                            placeholder={t("imageUrlPlaceholder")}
                            value={editing.value}
                            onChange={(event) =>
                              setEditing({
                                kind: "replace",
                                groupIndex,
                                imageIndex,
                                value: event.currentTarget.value,
                              })
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Enter") replaceImage(groupIndex, imageIndex, editing.value);
                              if (event.key === "Escape") setEditing(null);
                            }}
                          />
                          <button
                            type="button"
                            disabled={!writable || busy || editing.value.trim() === ""}
                            onClick={() => replaceImage(groupIndex, imageIndex, editing.value)}
                          >
                            {t("confirm")}
                          </button>
                          <button
                            type="button"
                            title={t("pickLocalImageHint")}
                            disabled={!writable || busy}
                            onClick={() => openLocalPicker("replace", groupIndex, imageIndex)}
                          >
                            {t("pickLocalImage")}
                          </button>
                          <button type="button" disabled={busy} onClick={() => setEditing(null)}>
                            {t("cancel")}
                          </button>
                        </>
                      ) : (
                        <>
                          {isVideoLike ? (
                            <video
                              src={src}
                              muted
                              autoPlay
                              loop
                              playsInline
                              preload="metadata"
                              className={
                                "flash-portrait-group__img" + (hintSeen ? " flash-portrait-group__img--hinted" : "")
                              }
                              onClick={() => {
                                setPreview(src);
                                markHintSeen();
                              }}
                              onError={(event) => {
                                event.currentTarget.style.opacity = "0.25";
                              }}
                            />
                          ) : (
                            <img
                              src={src}
                              loading="lazy"
                              alt=""
                              draggable={false}
                              className={
                                "flash-portrait-group__img" + (hintSeen ? " flash-portrait-group__img--hinted" : "")
                              }
                              onClick={() => {
                                setPreview(src);
                                markHintSeen();
                              }}
                              onError={(event) => {
                                event.currentTarget.style.opacity = "0.25";
                              }}
                            />
                          )}
                          {!hintSeen && (
                            <span className="flash-portrait-group__preview-hint" role="status">
                              {t("viewOriginal")}
                            </span>
                          )}
                          <span className="flash-portrait-group__image-index">{imageIndex + 1}</span>
                          <div className="flash-portrait-group__image-actions">
                            <button
                              type="button"
                              className="flash-portrait-group__action-icon flash-portrait-group__action--left"
                              title={t("moveImageLeft")}
                              aria-label={t("moveImageLeft")}
                              disabled={!writable || busy || imageIndex === 0}
                              onClick={() => {
                                setConfirmRemove(null);
                                moveImage(groupIndex, imageIndex, -1);
                              }}
                            >
                              ◀
                            </button>
                            <button
                              type="button"
                              className="flash-portrait-group__action-icon flash-portrait-group__action--right"
                              title={t("moveImageRight")}
                              aria-label={t("moveImageRight")}
                              disabled={!writable || busy || imageIndex === group.images.length - 1}
                              onClick={() => {
                                setConfirmRemove(null);
                                moveImage(groupIndex, imageIndex, +1);
                              }}
                            >
                              ▶
                            </button>
                            <button
                              type="button"
                              className="flash-portrait-group__action-icon flash-portrait-group__action--top"
                              title={t("replaceImage")}
                              aria-label={t("replaceImage")}
                              disabled={!writable || busy}
                              onClick={() => {
                                setConfirmRemove(null);
                                setEditing({ kind: "replace", groupIndex, imageIndex, value: group.images[imageIndex] });
                              }}
                            >
                              ⇄
                            </button>
                            <button
                              type="button"
                              className={`flash-portrait-group__action-icon flash-portrait-group__action--bottom flash-portrait-group__danger${
                                confirmingRemove ? " flash-portrait-group__action--confirming" : ""
                              }`}
                              title={confirmingRemove ? t("confirmRemoveImage") : t("removeImage")}
                              aria-label={confirmingRemove ? t("confirmRemoveImage") : t("removeImage")}
                              disabled={!writable || busy}
                              onClick={() => {
                                if (confirmingRemove) {
                                  setConfirmRemove(null);
                                  removeImage(groupIndex, imageIndex);
                                } else {
                                  setConfirmRemove({ groupIndex, imageIndex });
                                }
                              }}
                            >
                              {confirmingRemove ? "✓" : "🗑"}
                            </button>
                          </div>
                        </>
                      )}
                    </li>
                    </Fragment>
                  );
                })}
                {(() => {
                  const count = group.images.length;
                  const effectiveDark = group.darkLevel ?? MAX_LEVEL - 1;
                  // A threshold that would land on/after the trailing edge (few
                  // images in the group, or the dark shell tuned to the highest
                  // slider level) and an image-less brand-new group both render
                  // the divider at the head of the add-slot, so the light/dark
                  // threshold control stays visible and adjustable for every group.
                  return boundaryForDarkLevel(count, effectiveDark) >= count
                    ? renderDivider(count, groupIndex, effectiveDark, count)
                    : null;
                })()}
                {editingAdd ? (
                  <li className="flash-portrait-group__image flash-portrait-group__add flash-portrait-group__add--editing">
                    <input
                      className="flash-portrait-group__url"
                      autoFocus
                      placeholder={t("imageUrlPlaceholder")}
                      value={editing.value}
                      onChange={(event) =>
                        setEditing({ kind: "add", groupIndex, value: event.currentTarget.value })
                      }
                      onKeyDown={(event) => {
                        if (event.key === "Enter") addImage(groupIndex, editing.value);
                        if (event.key === "Escape") setEditing(null);
                      }}
                    />
                    <button
                      type="button"
                      disabled={!writable || busy || editing.value.trim() === ""}
                      onClick={() => addImage(groupIndex, editing.value)}
                    >
                      {t("confirm")}
                    </button>
                    <button
                      type="button"
                      className="flash-portrait-group__add-pick"
                      title={t("pickLocalImageHint")}
                      disabled={!writable || busy}
                      onClick={() => openLocalPicker("add", groupIndex)}
                    >
                      {t("pickLocalImage")}
                    </button>
                    <button
                      type="button"
                      className="flash-portrait-group__add-pick"
                      title={t("pickFolderImageHint")}
                      disabled={!writable || busy}
                      onClick={() => openFolderPicker({ kind: "group", groupIndex })}
                    >
                      {t("pickFolderImage")}
                    </button>
                    <button type="button" disabled={busy} onClick={() => setEditing(null)}>
                      {t("cancel")}
                    </button>
                  </li>
                ) : (
                  <li className="flash-portrait-group__image flash-portrait-group__add">
                    <button
                      type="button"
                      disabled={!writable || busy}
                      onClick={() => setEditing({ kind: "add", groupIndex, value: "" })}
                    >
                      + {t("addImage")}
                    </button>
                  </li>
                )}
              </ol>
            </li>
          );
        })}
      </ol>

      {communityOpen && (
        <section className="flash-community" data-plugin={PACKAGE_ID}>
          <header className="flash-community__head">
            <h3 className="flash-community__title">{t("communityTitle")}</h3>
            <button
              type="button"
              className="flash-community__share"
              title={t("communityJoin")}
              onClick={() => openCommunityShare()}
            >
              {t("communityJoin")}
            </button>
            <button
              type="button"
              className="flash-community__refresh"
              disabled={communityPhase === "loading"}
              onClick={() => void fetchCommunity()}
              title={t("communityRefresh")}
            >
              {t("communityRefresh")}
            </button>
          </header>
          {communityPhase === "loading" && (
            <p className="flash-portrait-groups__notice" role="status">{t("communityLoading")}</p>
          )}
          {feedbackError && (
            <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
              {feedbackError}
            </p>
          )}
          {communityPhase === "ready" && communityError && (
            <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
              {communityError}
            </p>
          )}
          {communityPhase === "ready" && !communityError && communityNotConfigured && (
            <p className="flash-portrait-groups__hint">{t("communityNotConfigured")}</p>
          )}
          {communityPhase === "ready" && !communityError && !communityNotConfigured && communityEntries.length === 0 && (
            <p className="flash-portrait-groups__hint">{t("communityEmpty")}</p>
          )}
          {communityPhase === "ready" && !communityError && !communityNotConfigured && communityEntries.length > 0 && (
            <div className="flash-community__tablewrap">
              <table className="flash-community__table">
                <thead>
                  <tr>
                    <th scope="col" className="flash-community__th flash-community__th--index">{t("communityColIndex")}</th>
                    <th scope="col" className="flash-community__th flash-community__th--set">{t("communityColSet")}</th>
                    <th scope="col" className="flash-community__th flash-community__th--author">{t("communityColAuthor")}</th>
                    <th scope="col" className="flash-community__th">{t("communityColUrl")}</th>
                    <th scope="col" className="flash-community__th flash-community__th--actions">{t("communityColActions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {communityEntries.map((entry, index) => (
                    <tr key={entry.entryId || entry.setId} className="flash-community__row">
                      <td className="flash-community__td flash-community__td--index">{index + 1}</td>
                      <td className="flash-community__td flash-community__td--set"><span className="flash-community__set">{entry.setId}</span></td>
                      <td className="flash-community__td flash-community__td--author">
                        <span className="flash-community__author">{entry.author || t("communityAnonymous")}</span>
                      </td>
                      <td className="flash-community__td">
                        <a className="flash-community__url" href={entry.url} target="_blank" rel="noreferrer" title={entry.url}>
                          {entry.url}
                        </a>
                      </td>
                      <td className="flash-community__td flash-community__td--actions">
                        <div className="flash-community__actions">
                          <button
                            type="button"
                            className={isLikedById(entry.setId) ? "flash-community__like flash-community__like--on" : "flash-community__like"}
                            title={t("likeTitle")}
                            aria-pressed={isLikedById(entry.setId)}
                            // Liking is route-based bookkeeping keyed to the community
                            // entry's stable setId, read-only w.r.t. the config doc.
                            disabled={busy}
                            onClick={() => void toggleLike(entry.setId)}
                          >
                            {<ThumbsUp filled={isLikedById(entry.setId)} />}{likeCountFor(entry.setId)}
                          </button>
                          <button
                            type="button"
                            className={isDislikedById(entry.setId) ? "flash-community__dislike flash-community__dislike--on" : "flash-community__dislike"}
                            title={t("dislikeTitle")}
                            aria-pressed={isDislikedById(entry.setId)}
                            // 点踩 records the feedback-table "unlike" action; its
                            // community count comes from those rows, kept separate
                            // from the like count.
                            disabled={busy}
                            onClick={() => void toggleDislike(entry.setId)}
                          >
                            {<ThumbsDown filled={isDislikedById(entry.setId)} />}{dislikeCountFor(entry.setId)}
                          </button>
                          <button
                            type="button"
                            className="flash-community__preview"
                            title={t("communityPreviewTitle")}
                            disabled={previewEntry !== null}
                            onClick={() => void previewCommunityEntry(entry)}
                          >
                            {t("communityPreview")}
                          </button>
                          <button
                            type="button"
                            className="flash-community__import"
                            disabled={!writable || busy}
                            onClick={() => void importCommunityEntry(entry)}
                            title={t("communityImportTitle")}
                          >
                            {t("communityImport")}{typeof entry.importCount === "number" && entry.importCount > 0 ? ` (${entry.importCount})` : ""}
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {previewEntry && (
        <div
          className="flash-preview"
          data-plugin={PACKAGE_ID}
          role="dialog"
          aria-modal="true"
          aria-label={t("communityPreviewTitle")}
        >
          <div className="flash-preview__scrim" onClick={closeCommunityPreview} />
          <div className="flash-preview__panel">
            <header className="flash-preview__head">
              <div className="flash-preview__titles">
                <h4 className="flash-preview__title">{previewMeta?.id || previewEntry.setId}</h4>
                <span className="flash-preview__sub">
                  {previewEntry.author || t("communityAnonymous")}
                  {previewImages.total > 0 ? ` · ${t("communityPreviewCount").replace("{n}", String(previewImages.total))}` : ""}
                </span>
              </div>
              <button
                type="button"
                className="flash-preview__close"
                onClick={closeCommunityPreview}
                title={t("communityPreviewClose")}
                aria-label={t("communityPreviewClose")}
              >
                ✕
              </button>
            </header>
            <div className="flash-preview__body">
              {previewState === "loading" && (
                <p className="flash-portrait-groups__notice" role="status">{t("communityPreviewLoading")}</p>
              )}
              {previewState === "error" && (
                <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
                  {t("communityPreviewFailed")}
                </p>
              )}
              {previewState === "ready" && previewImages.list.length === 0 && (
                <p className="flash-portrait-groups__hint">{t("communityPreviewEmpty")}</p>
              )}
              {previewState === "ready" && previewImages.list.length > 0 && (
                <ul className="flash-preview__grid">
                  {previewImages.list.map((frame) => (
                    <li className="flash-preview__cell" key={frame.name}>
                      <img
                        className="flash-preview__img"
                        src={frame.src}
                        alt={frame.name}
                        loading="lazy"
                        {...(frame.remote ? { referrerPolicy: "no-referrer" } : {})}
                      />
                      <span className="flash-preview__cellname">{frame.name}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <footer className="flash-preview__foot">
              <button
                type="button"
                className="flash-community__import"
                disabled={!writable || busy}
                onClick={() => {
                  const entry = previewEntry;
                  closeCommunityPreview();
                  void importCommunityEntry(entry);
                }}
              >
                {t("communityPreviewImport")}
              </button>
              <button type="button" className="flash-preview__done" onClick={closeCommunityPreview}>
                {t("communityPreviewClose")}
              </button>
            </footer>
          </div>
        </div>
      )}

      <footer className="flash-portrait-groups__foot">
        <button type="button" disabled={!writable || busy} onClick={addGroup}>
          + {t("addGroup")}
        </button>
        <button
          type="button"
          disabled={!writable || busy}
          onClick={() => openFolderPicker({ kind: "newGroup" })}
          title={t("pickFolderImageHint")}
          aria-label={t("pickFolderImageHint")}
        >
          {t("pickFolderImage")} +
        </button>
        <button
          type="button"
          disabled={!writable || busy}
          onClick={importArchive}
          title={t("importGroupTitle")}
          aria-label={t("importGroupTitle")}
        >
          {t("importGroup")}
        </button>
        <button
          type="button"
          className="flash-community__toggle"
          disabled={busy}
          aria-pressed={communityOpen}
          onClick={() => setCommunityOpen((value) => !value)}
          title={t("communityBrowseTitle")}
        >
          {t("communityBrowse")}
        </button>
        {busy && <span className="flash-portrait-groups__notice" role="status">…</span>}
      </footer>

      <div className="flash-import-net">
        <form
          className="flash-import-net__url"
          onSubmit={(event) => {
            event.preventDefault();
            void importFromUrl(netUrl);
          }}
        >
          <span className="flash-import-net__label">{t("importNetTitle")}</span>
          <input
            type="text"
            className="flash-weights__input"
            placeholder={t("netUrlPlaceholder")}
            value={netUrl}
            disabled={!writable || busy}
            onChange={(event) => setNetUrl(event.currentTarget.value)}
          />
          <button type="submit" disabled={!writable || busy || netUrl.trim() === ""}>
            {t("importNet")}
          </button>
        </form>
      </div>

      <section className="flash-weights" data-plugin={PACKAGE_ID}>
        <header className="flash-weights__head">
          <h3 className="flash-weights__title">{t("weights.title")}</h3>
        </header>
        <p className="flash-portrait-groups__hint">{t("weights.hint")}</p>
        <div className="flash-weights__grid">
          {([
            ["usage", "usage", "usageDesc", weightSnapshot.usage],
            ["pressure", "pressure", "pressureDesc", weightSnapshot.pressure],
            ["effort", "effort", "effortDesc", weightSnapshot.effort],
            ["speed", "speed", "speedDesc", weightSnapshot.speed],
          ] as const).map(([key, labelKey, descKey, value]) => (
            <label key={key} className="flash-weights__field">
              <span className="flash-weights__caption">{t(`weights.${labelKey}`)}</span>
              <input
                type="number"
                className="flash-weights__input"
                min={0}
                max={1}
                step={0.05}
                value={value.toFixed(2) ?? ""}
                disabled={!writable || busy}
                onChange={(event) => {
                  const parsed = Number(event.currentTarget.value);
                  const clamped = Number.isFinite(parsed) ? Math.min(1, Math.max(0, parsed)) : 0;
                  weights.setWeights({ ...weightSnapshot, [key]: clamped });
                }}
              />
              <span className="flash-weights__desc">{t(`weights.${descKey}`)}</span>
            </label>
          ))}
        </div>

        <p className="flash-weights__subtitle">{t("weights.saturation")} · {t("weights.speedTiming")}</p>
        <div className="flash-weights__grid">
          {([
            ["usageFull", "weights.usageFull", tuningSnapshot.usageFull, 1, 10_000_000, 1000],
            ["tpsFull", "weights.tpsFull", tuningSnapshot.tpsFull, 100, 1000, 1],
            ["graceMs", "weights.graceMs", tuningSnapshot.graceMs, 0, 60_000, 100],
            ["fadeMs", "weights.fadeMs", tuningSnapshot.fadeMs, 0, 60_000, 100],
          ] as const).map(([key, labelKey, value, min, max, step]) => (
            <label key={key} className="flash-weights__field">
              <span className="flash-weights__caption">{t(labelKey)}</span>
              <input
                type="number"
                className="flash-weights__input"
                min={min}
                max={max}
                step={step}
                value={Math.round(value)}
                disabled={!writable || busy}
                onChange={(event) => {
                  const parsed = Number(event.currentTarget.value);
                  const clamped = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : 0;
                  weights.setTuning({ [key]: clamped });
                }}
              />
              <span className="flash-weights__desc">{t(`weights.${key}Desc`)}</span>
            </label>
          ))}
        </div>

        {driver === "composite" && (
          <label className="flash-weights__field flash-weights__formula-mode">
            <span className="flash-weights__caption">{t("weights.formulaMode")}</span>
            <select
              className="flash-weights__input"
              value={weights.getFormulaMode()}
              disabled={!writable || busy}
              onChange={(event) => {
                const mode = event.currentTarget.value as FormulaMode;
                weights.setFormulaMode(normalizeFormulaMode(mode));
              }}
            >
              <option value="full">{t("weights.formulaFull")}</option>
              <option value="compact">{t("weights.formulaCompact")}</option>
              <option value="hidden">{t("weights.formulaHidden")}</option>
            </select>
            <span className="flash-weights__desc">{t("weights.formulaModeDesc")}</span>
          </label>
        )}

        <button
          type="button"
          className="flash-weights__reset"
          disabled={!writable || busy}
          onClick={() => weights.reset()}
        >
          {t("weights.reset")}
        </button>
      </section>
      </div>

      {preview && (
        <div
          className="flash-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label={t("viewOriginal")}
          onClick={() => setPreview(null)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setPreview(null);
          }}
        >
          <button
            type="button"
            className="flash-lightbox__close"
            onClick={() => setPreview(null)}
            title={t("closePreview")}
            aria-label={t("closePreview")}
          >
            ✕
          </button>
          {mediaKindForUrl(preview) === "video" ? (
            <video
              className="flash-lightbox__img"
              src={preview}
              muted
              autoPlay
              loop
              playsInline
              controls
              draggable={false}
              onClick={(event) => event.stopPropagation()}
            />
          ) : (
            <img
              className="flash-lightbox__img"
              src={preview}
              alt=""
              draggable={false}
              onClick={(event) => event.stopPropagation()}
            />
          )}
        </div>
      )}

      {shareFor && (
        <div
          className="flash-share"
          role="dialog"
          aria-modal="true"
          aria-label={t("sharePanelTitle").replace("{name}", shareFor.name)}
          onClick={() => setShareFor(null)}
          onKeyDown={(event) => {
            if (event.key === "Escape") setShareFor(null);
          }}
        >
          <div className="flash-share__box" onClick={(event) => event.stopPropagation()}>
            <header className="flash-share__head">
              <h3 className="flash-share__title">{t("sharePanelTitle").replace("{name}", shareFor.name)}</h3>
              <button
                type="button"
                className="flash-lightbox__close"
                onClick={() => setShareFor(null)}
                title={t("shareClose")}
                aria-label={t("shareClose")}
              >
                ✕
              </button>
            </header>

            <p className="flash-portrait-groups__hint">{t("sharePanelHint")}</p>

            {sharePhase === "packing" && (
              <p className="flash-portrait-groups__notice" role="status">{t("sharePacking")}</p>
            )}

            {sharePhase === "ready" && shareText && (
              <>
                <textarea
                  className="flash-share__text"
                  readOnly
                  spellCheck={false}
                  value={shareText}
                  onClick={(event) => event.currentTarget.select()}
                />
                <div className="flash-share__actions">
                  <button
                    type="button"
                    className="flash-share__copy"
                    onClick={() => void copyShare()}
                    title={t("shareCopy")}
                  >
                    {t("shareCopy")}
                  </button>
                  {shareCopied && <span className="flash-portrait-groups__notice" role="status">{t("shareCopied")}</span>}
                  <button type="button" onClick={() => setShareFor(null)}>{t("shareClose")}</button>
                </div>
              </>
            )}

            {sharePhase === "ready" && !shareText && shareNotice && (
              <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
                {shareNotice}
              </p>
            )}
          </div>
        </div>
      )}

      {communityShareFor && (
        <div
          className="flash-share"
          role="dialog"
          aria-modal="true"
          aria-label={t("communityPublishTitle")}
          onKeyDown={(event) => {
            if (event.key === "Escape") setCommunityShareFor(false);
          }}
        >
          <div className="flash-share__box" onClick={(event) => event.stopPropagation()}>
            <header className="flash-share__head">
              <h3 className="flash-share__title">{t("communityPublishTitle")}</h3>
              <button
                type="button"
                className="flash-lightbox__close"
                onClick={() => setCommunityShareFor(false)}
                title={t("shareClose")}
                aria-label={t("shareClose")}
              >
                ✕
              </button>
            </header>

            <p className="flash-portrait-groups__hint">{t("communitySubmitTitle")}</p>
            <label className="flash-community__field">
              <span className="flash-community__field-label">{t("communityFormUrlLabel")}</span>
              <input
                type="text"
                className="flash-weights__input"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                value={submitUrl}
                onChange={(event) => setSubmitUrl(event.currentTarget.value)}
                placeholder="https://…/group.zip"
              />
              <em className="flash-community__field-hint">{t("communityFormUrlHint")}</em>
              <em className="flash-community__field-hint">{t("communityFormUrlFormat")}</em>
            </label>
            <label className="flash-community__field">
              <span className="flash-community__field-label">{t("communityFormSetIdLabel")}</span>
              <input
                type="text"
                className="flash-weights__input"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                maxLength={COMMUNITY_SET_ID_MAX}
                value={submitSetId}
                onChange={(event) => setSubmitSetId(event.currentTarget.value)}
                placeholder={t("communityFormSetIdPlaceholder")}
              />
              <em className="flash-community__field-hint">{t("communityFormSetIdHint")}</em>
            </label>
            <label className="flash-community__field">
              <span className="flash-community__field-label">{t("communityFormAuthorLabel")}</span>
              <input
                type="text"
                className="flash-weights__input"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                maxLength={COMMUNITY_AUTHOR_MAX}
                value={submitAuthor}
                onChange={(event) => {
                  authorTouched.current = true;
                  setSubmitAuthor(event.currentTarget.value);
                }}
                placeholder={t("communityFormAuthorPlaceholder")}
              />
              <em className="flash-community__field-hint">{t("communityFormAuthorHint")}</em>
            </label>
            <div className="flash-share__actions">
              <button
                type="button"
                className="flash-community__submit"
                disabled={submitPhase === "submitting" || submitUrl.trim() === ""}
                onClick={() => void submitCommunityShare()}
              >
                {submitPhase === "submitting" ? t("communitySubmitting") : t("communitySubmit")}
              </button>
            </div>
            {submitPhase === "done" && submitMessage && (
              <p className="flash-portrait-groups__notice" role="status">{submitMessage}</p>
            )}
            {submitPhase === "error" && submitMessage && (
              <p className="flash-portrait-groups__notice flash-portrait-groups__notice--error" role="alert">
                {submitMessage}
              </p>
            )}
          </div>
        </div>
      )}
    </section>
  );
}

export function apply(ctx: ClientContext) {
  const style = document.createElement("style");
  style.dataset.plugin = PACKAGE_ID;
  style.textContent = styles;
  document.head.append(style);
  ctx.effect(() => () => style.remove(), "flash-skin: scoped styles");

  // 环境检测：桌面版是真正的 Electron 应用（app.asar + Electron 运行时），web 版
  // 跑在普通浏览器里。可靠信号：宿主自带 data-dsh-desktop-mode 属性（若该构建提供）
  // 或 navigator.userAgent 声称 Electron。---都不依赖 dsh-flash。启动打一条诊断，
  // 便于确认运行形态与后续桌面专用分支的依据。
  const desktopStamp = desktopMode();
  const uaProbe = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  console.info(
    `[flash-skin] desktop detection: stamp=${JSON.stringify(desktopStamp)} ua=${uaProbe}`
  );


  const theme = ctx.get("theme") as ThemeService;
  const scope = createPreferenceStore(restoreInitialSet());
  ctx.effect(() => () => scope.dispose(), "flash-skin: appearance preference");
  const weights = createWeightsStore();
  ctx.effect(() => () => weights.dispose(), "flash-skin: composite weights");
  const presenter = new SkinPresenter(scope, theme);
  ctx.effect(() => () => presenter.dispose(), "flash-skin: backdrop presenter");

  // 宿主插件管理器把「打开某包详情页」暴露为反射服务 pluginNavigation.openBundle；
  // 从任何插件的 bundle 里都能拿到，点击即跳转插件管理 → 已安装 → 本包详情。
  // 该能力来自宿主内建插件管理器，与 dsh-flash 插件无关；缺失时静默降级。
  const openDetails = () => {
    try {
      const navigation = (ctx.reflect as unknown as { get?: (id: string) => unknown }).get?.("pluginNavigation");
      const open = (navigation as { openBundle?: (name: string) => void } | undefined)?.openBundle;
      if (typeof open === "function") {
        // The host API can't carry a "jump to the config section" hint, so flag
        // it here; the config card consumes it on mount (auto-expand + scroll).
        expandConfigOnNextMount = true;
        open(PACKAGE_ID);
      }
    } catch {
      // 反射服务不可用时静默降级，按钮只是不跳转。
    }
  };

  ctx.effect(
    () => ctx.locale.register(LOCALE_NAMESPACE, {
      zh: {
        ...CONFIG_TEXTS.zh,
        "appearance": "人物肖像",
        "flashSkin": "Flash 皮肤",
        "portraitSet": "人物肖像组",
        "primarySet": "主图（右侧）",
        "primarySetHint": "主图像显示在右侧，并作为整条强度轴的基准。",
        "dual": "左右双图",
        "dualHint": "在左侧同时镜像显示一份次要图像，与右侧共用同一条强度轴、同步进退。",
        "flip": "翻转显示",
        "flipHint": "对已渲染的人物帧做水平镜像（scaleX）。开启左右双图时可选四档：右侧=翻转主图、左侧=翻转副图、两侧=全翻转、关闭=不翻转；未开双图时仅两档（开启=翻转主图、关闭）。",
        "flip.right": "右侧（主图）",
        "flip.left": "左侧（副图）",
        "flip.both": "两侧",
        "flip.on": "开启",
        "flip.off": "关闭",
        "leftSet": "副图（左侧）",
        "leftSetHint": "启用左右双图后，选择显示在左侧镜像位的图组。",
        "portraitSwitch": "人物强度",
        "layout.title": "内容居左对齐",
        "textBg.title": "文字背景浓度",
        "portraitSize.title": "人物显示大小",
        "scrimStrength.title": "幕布强度",
        "driver.title": "强度驱动",
        "driver.manual": "手动",
        "driver.composite": "综合加权",
        "driver.slideshow": "幻灯片",
        "slideshow.pause": "暂停",
        "slideshow.play": "继续",
        "slideshow.speed": "速度",
        "slideshow.speedHint": "每张停留时长（0.5–8 秒）",
        "slideshow.shuffle": "随机",
        "slideshow.shuffleHint": "每次切换到随机一帧（不按顺序）",
        "weights.title": "综合加权（手动可调）",
        "weights.hint": "按权重加权实时信号合成 0–1 连续得分，直接匹配当前肖像组实际张数取帧实时驱动人物肖像；全为 0 时回退默认权重。",
        "weights.usage": "用量",
        "weights.pressure": "压力",
        "weights.effort": "推理",
        "weights.speed": "速度",
        "weights.compaction": "压缩",
        "weights.skill": "技能",
        "weights.usageShort": "用量",
        "weights.pressureShort": "压力",
        "weights.effortShort": "推理",
        "weights.speedShort": "速度",
        "weights.compactionShort": "压缩",
        "weights.skillShort": "技能",
        "weights.usageDesc": "本次已生成 token,饱和 30 万",
        "weights.pressureDesc": "上下文占用/窗口,无窗口按轮次",
        "weights.effortDesc": "当前推理档位,未设置按 0",
        "weights.speedDesc": "解码速度,饱和 100 t/s",
        "weights.reset": "恢复默认",
        "weights.score": "得分",
        "weights.frame": "帧",
        "weights.saturation": "饱和阈值",
        "weights.usageFull": "用量饱和",
        "weights.usageFullDesc": "生成多少 token 后用量记满",
        "weights.tpsFull": "速度饱和",
        "weights.tpsFullDesc": "多少 t/s 后解码速度记满",
        "weights.speedTiming": "速度衰减计时（毫秒）",
        "weights.graceMs": "停留",
        "weights.graceMsDesc": "速度记满后保持全速的宽限时长",
        "weights.fadeMs": "衰减",
        "weights.fadeMsDesc": "宽限期后速度衰减到 0 所需时长",
        "weights.formulaMode": "输入行算式展示",
        "weights.formulaModeDesc": "控制聊天输入行上综合加权仪表的算式展示方式（写入后实时生效）。",
        "weights.formulaFull": "完整（每项明细）",
        "weights.formulaCompact": "简要（仅得分）",
        "weights.formulaHidden": "隐藏算式",
        "weights.weightedScore": "加权得分",
        "expandDetails": "展开配置",
        "collapseDetails": "收起配置",
      },
      en: {
        ...CONFIG_TEXTS.en,
        "appearance": "Portrait group",
        "flashSkin": "Flash Skin",
        "portraitSet": "Portrait set",
        "primarySet": "Main image (right)",
        "primarySetHint": "The main image renders on the right and anchors the shared level axis.",
        "dual": "Left + right images",
        "dualHint": "Mirror a secondary image on the left, advancing in step with the right on one shared level axis.",
        "flip": "Flip display",
        "flipHint": "Mirror the rendered portrait frames horizontally (scaleX). With dual mode on: right=mirror main, left=mirror secondary, both=mirror both, off=none; with dual off only two options (on=mirror main, off).",
        "flip.right": "Right (main)",
        "flip.left": "Left (secondary)",
        "flip.both": "Both",
        "flip.on": "On",
        "flip.off": "Off",
        "leftSet": "Secondary image (left)",
        "leftSetHint": "With dual mode on, pick the image group shown on the mirrored left slot.",
        "portraitSwitch": "Person level",
        "layout.title": "Left-aligned layout",
        "textBg.title": "Text-chip opacity",
        "portraitSize.title": "Portrait size",
        "scrimStrength.title": "Scrim strength",
        "driver.title": "Level driver",
        "driver.manual": "Manual",
        "driver.composite": "Composite",
        "driver.slideshow": "Slideshow",
        "slideshow.pause": "Pause",
        "slideshow.play": "Play",
        "slideshow.speed": "Speed",
        "slideshow.speedHint": "Dwell time per frame (0.5–8 s)",
        "slideshow.shuffle": "Shuffle",
        "slideshow.shuffleHint": "Jump to a random frame on each switch",
        "weights.title": "Composite weights (editable)",
        "weights.hint": "A continuous 0–1 score from these weighted live signals maps straight onto the portrait group's actual frame count; all-zero falls back to defaults.",
        "weights.usage": "Usage",
        "weights.pressure": "Pressure",
        "weights.effort": "Reasoning",
        "weights.speed": "Speed",
        "weights.compaction": "Compaction",
        "weights.skill": "Skill",
        "weights.usageShort": "Usage",
        "weights.pressureShort": "Pressure",
        "weights.effortShort": "Reasoning",
        "weights.speedShort": "Speed",
        "weights.compactionShort": "Compaction",
        "weights.skillShort": "Skill",
        "weights.usageDesc": "Tokens generated this turn, saturates at 300k",
        "weights.pressureDesc": "Context used / window; falls back to turns",
        "weights.effortDesc": "Current reasoning level, unknown counts as 0",
        "weights.speedDesc": "Decode speed, saturates at 100 t/s",
        "weights.reset": "Restore defaults",
        "weights.score": "Score",
        "weights.frame": "Frame",
        "weights.saturation": "Saturation thresholds",
        "weights.usageFull": "Usage saturates at",
        "weights.usageFullDesc": "Tokens per turn that saturate usage",
        "weights.tpsFull": "Speed saturates at",
        "weights.tpsFullDesc": "Tokens/second that saturate decode speed",
        "weights.speedTiming": "Speed decay timing (ms)",
        "weights.graceMs": "Hold",
        "weights.graceMsDesc": "How long full speed holds after saturation before decay",
        "weights.fadeMs": "Fade",
        "weights.fadeMsDesc": "How long speed takes to decay to 0 after the hold",
        "weights.formulaMode": "Formula display on the input row",
        "weights.formulaModeDesc": "Controls how the composite weighted gauge's formula is shown on the chat input row (applies live).",
        "weights.formulaFull": "Full (per-dimension)",
        "weights.formulaCompact": "Compact (score only)",
        "weights.formulaHidden": "Hide formula",
        "weights.weightedScore": "Weighted score",
        "expandDetails": "Expand settings",
        "collapseDetails": "Collapse settings",
      },
    }),
    "flash-skin: settings locale",
  );

  const setLabel = ctx.locale.bind(LOCALE_NAMESPACE);
  // 自定义配置页用到的 Host volatile 配置表单（命名空间 flash-skin）。设置行
  // 选择器直接订阅它，让用户修改过的 set id 与中英文名称实时反映到通用设置行。
  const configForm = ctx.configForms.get<PortraitGroupsConfig>(CONFIG_NAMESPACE);
  // 独立选择项：不抢占宿主的外观(theme)行，而是在通用设置里单独列出人物肖像组。
  // 每组的身份来自可配置的 portraitGroups（set id + 中英文名称），渲染时按活动
  // 语言解析；未配置时回落内建三组默认身份。选择通过 presenter.choose 落库，
  // 持久化只走 localStorage（SET_KEY），与宿主主题服务完全解耦。
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-portrait-set",
    // Rendered directly under the host「外观」appearance row (order 10) and
    // above「强度驱动」(driver at 10.6); higher order = lower on screen.
    order: 10.5,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, form: configForm, locale: ctx.locale, t: setLabel }),
  }, PortraitSetRow));

  // 左侧双人物开关行：与快捷面板 DUAL_SWITCH 同源，写入 scope（localStorage
  // DUAL_KEY）；皮肤未启用时不显示。置于人物肖像行之下、强度驱动行之上。
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-dual-mode",
    // Just below「人物肖像」(portrait set at 10.5); higher order = lower on screen.
    order: 10.51,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, t: setLabel }),
  }, DualModeRow));

  // 「翻转显示」选择行：独立于左右双图（dual）开关、纯粹对已渲染帧做水平镜像。
  // 与快捷面板 FLIP_SWITCH 同源，写入 scope（localStorage FLIP_KEY）；皮肤未启用时
  // 不显示。副图判据看现有 dual 开关（dual 开→四档，dual 关→两档）。置于「左右
  // 双人物」行之下、「次人物（左侧）」行之上。
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-flip-mode",
    // Between「左右双人物」(dual at 10.51) and「次人物（左侧）」(left-set at 10.53);
    // higher order = lower on screen.
    order: 10.52,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, t: setLabel }),
  }, FlipModeRow));

  // 左侧「次人物（左侧）」选择行：与快捷面板 LEFT_SET 开关同源，仅当皮肤启用
  // 且双人物开启时显示；选择经 presenter.setLeftSet + scope 持久化（LEFT_SET_KEY）。
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-left-set",
    // Below「左右双人物」(dual toggle at 10.51); higher order = lower on screen.
    order: 10.53,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, form: configForm, locale: ctx.locale, t: setLabel }),
  }, LeftSetRow));

  // ── 与快捷面板同源的通用设置行 ──────────────────────────────────────────
  // 以下三门外观控件只存在于 dsh-flash（⚡）面板的开关里：文字背景浓度、幕布
  // 强度、人物显示大小。「通用设置」页也应能直接调节，故补成同源的
  // settings.general.item 行。三者读写在 presenter 内完成（localStorage 持久化 +
  // CSS 变量生效，不依赖 dsh-flash），皮肤未启用时不显示。
  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-text-bg",
    // Below「次人物（左侧）」(left-set at 10.53); higher order = lower on screen.
    order: 10.55,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, t: setLabel }),
  }, TextBgRow));

  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-scrim-strength",
    order: 10.57,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, t: setLabel }),
  }, ScrimStrengthRow));

  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-portrait-size",
    order: 10.59,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, presenter, t: setLabel }),
  }, PortraitSizeRow));

  // ── Optional dsh-flash integration: quick-control switch ─────────────────
  // Action switch in dsh-flash's ⚡ panel that opens this plugin's detail page.
  // It lands in the built-in Workbench tab's Appearance group — rendered directly
  // under the「皮肤主题」skin-theme cluster (order 26, past the cluster at 25) — by
  // virtue of dsh-flash shipping `dsh-flash-skin:` in its `_COMPANIONS` whitelist
  // (the same mechanism dsh-flash-ctx-mon / -mem-mon / -net-mon / -proxy use to be
  // treated as built-in). Without that whitelist entry the same switch would fall
  // back to the Extensions tab. Rule G §4: fully feature-detected — no import, no
  // inject declaration, only the `quickControl` runtime service probed defensively.
  // If dsh-flash (hence `quickControl` and the `dsh-flash:ready` event) never
  // appears, this whole block stays inert and the plugin keeps working standalone.
  // The row is shown only while this skin is enabled (`presenter.isEnabled()`).
  const OPEN_DETAILS_SWITCH_ID = `${PACKAGE_ID}:open-details`;
  const PORTRAIT_SET_SWITCH_ID = `${PACKAGE_ID}:portrait-set`;
  const PORTRAIT_SLIDER_SWITCH_ID = `${PACKAGE_ID}:portrait-slider`;
  const DRIVER_SWITCH_ID = `${PACKAGE_ID}:driver`;
  const TEXT_BG_SWITCH_ID = `${PACKAGE_ID}:text-bg-strength`;
  const PORTRAIT_SIZE_SWITCH_ID = `${PACKAGE_ID}:portrait-size`;
  const SCRIM_STRENGTH_SWITCH_ID = `${PACKAGE_ID}:scrim-strength`;
  const DUAL_SWITCH_ID = `${PACKAGE_ID}:portrait-dual`;
  const FLIP_SWITCH_ID = `${PACKAGE_ID}:portrait-flip`;
  const LEFT_SET_SWITCH_ID = `${PACKAGE_ID}:portrait-left-set`;
  const FORMULA_MODE_SWITCH_ID = `${PACKAGE_ID}:formula-mode`;
  // 这些皮肤开关共享同一个簇字符串，宿主会把它们折叠成一张以
  // 「Flash 皮肤」为标题的卡片（首行控件常开、其余收进折叠体）。
  const FLASH_SKIN_CLUSTER = "flash-skin";
  let quickControl: {
    registerSwitch?: (def: unknown) => (() => void) | void;
    unregisterSwitch?: (id: string) => void;
    notifyChange?: (id: string) => void;
  } | undefined;
  let quickSwitchesRegistered = false;

  // Portrait sets for the panel dropdown, derived exactly like the settings
  // row: the user-editable `portraitGroups` config (renamable from the detail
  // page) when present, else the built-in three defaults. The display name is
  // resolved against the host locale at call time; the panel re-runs
  // options() on each render, so detail-page renames surface on the next
  // open/re-render. `includeEmpty` prepends an empty-looking option (value "",
  // label a non-breaking space so the row keeps its height) used by the MAIN
  // portrait-set dropdown: selecting it switches the right-side portrait off
  // entirely (no images → flat shell) even when the config still holds groups.
  // The left-set dropdown passes false so it keeps its current behavior.
  const portraitSetOptions = (includeEmpty: boolean) => {
    let configured: readonly PortraitGroupConfig[] = [];
    try {
      const groupsSnapshot = configForm?.getSnapshot ? configForm.getSnapshot() : undefined;
      if (groupsSnapshot?.status === "ready") {
        const value = (groupsSnapshot.value as { portraitGroups?: readonly PortraitGroupConfig[] } | undefined)?.portraitGroups;
        // Prefer the localStorage fallback mirror when it holds groups, so
        // changes the Host write refused still surface here.
        configured = resolvePortraitGroups(value ?? []);
      } else {
        configured = resolvePortraitGroups([]);
      }
    } catch {
      // volatile form unavailable — fall back to the built-in defaults
    }
    let active = "";
    try {
      const localeSnapshot = (ctx.locale as LocaleFaceLike | undefined)?.getSnapshot?.();
      active = localeSnapshot?.active ?? "";
    } catch {
      // host locale missing — defaults are shown
    }
    const list = configured.length > 0 ? configured : [DEFAULT_PORTRAIT_SET];
    const opts = list.map((set) => ({
      label: setDisplayName(set, active),
      value: normalizeSetId(set.id) ?? set.id,
    }));
    if (includeEmpty) opts.unshift({ label: "\u00A0", value: EMPTY_PORTRAIT_SET_ID });
    return opts;
  };

  // Slot picked up by the portrait-groups settings mirror below (registered in
  // the enclosing scope): re-registering the panel slider keeps its bounds in
  // step with the active group's live frame count (see registerQuickSwitches).
  let refreshPortraitSlider: (() => void) | undefined;

  const buildPortraitSliderSwitch = () => {
    const count = presenter.getPortraitCount();
    const max = Math.max(0, count - 1);
    return {
      id: PORTRAIT_SLIDER_SWITCH_ID,
      label: () => setLabel("portraitSwitch"),
      cluster: FLASH_SKIN_CLUSTER,
      icon: "scroll",
      type: "slider",
      group: "appearance",
      order: 26.5,
      min: 0,
      max,
      step: 1,
      getValue: () => frameIndexForContinuousLevel(
        presenter.getLevel(),
        presenter.getPortraitCount(),
        dividerAxisMax(presenter.getPortraitCount()),
      ),
      setValue: (value) => {
        const c = presenter.getPortraitCount();
        if (c < 2) return;
        const index = Math.min(c - 1, Math.max(0, Math.round(Number(value) || 0)));
        // Stage on the same dynamic axis the presenter/sources use, so the
        // panel slider and the background portrait pick the identical frames.
        const next = stagedFrames(c, dividerAxisMax(c))[index] ?? 0;
        presenter.setLevel(next);
        try {
          localStorage.setItem(LEVEL_KEY, String(next));
        } catch {
          // storage may be unavailable
        }
        quickControl?.notifyChange?.(PORTRAIT_SLIDER_SWITCH_ID);
      },
      // Right-hand value label shows the currently displayed frame (1-based
      // over the group's image count) so "every image is slide-reachable"
      // reads directly off the control.
      formatLabel: (value) => {
        const c = presenter.getPortraitCount();
        if (c < 2) return "";
        const index = Math.min(c - 1, Math.max(0, Math.round(Number(value) || 0)));
        return `${index + 1}/${c}`;
      },
      visible: () =>
        presenter.isEnabled() &&
        scope.getSnapshot().driver === "manual" &&
        presenter.getPortraitCount() >= 2,
    };
  };

  const registerQuickSwitches = (registry: unknown) => {
    if (quickSwitchesRegistered) return;
    const reg = registry as typeof quickControl;
    if (!reg || typeof reg.registerSwitch !== "function") return;
    quickSwitchesRegistered = true;
    quickControl = reg;

    // The panel snapshots the slider's min/max/step as PLAIN values at
    // register time (registerSwitch copies the definition), while the active
    // group's frame count is not settled at first enable: the persisted
    // portrait groups hydrate asynchronously (the presenter starts from an
    // empty map) and later image edits or set switches change the count
    // again. Registering the same id REPLACES the stored definition (and
    // re-renders the panel), so re-register whenever the live count changes —
    // `max` then always spans the current group's frames, while the effect
    // teardown below still unregisters by id.
    let sliderCount = -1;
    let sliderDisposeFn: (() => void) | undefined;
    refreshPortraitSlider = () => {
      const count = presenter.getPortraitCount();
      if (count === sliderCount) return sliderDisposeFn;
      sliderCount = count;
      const dispose = quickControl?.registerSwitch?.(buildPortraitSliderSwitch());
      quickControl?.notifyChange?.(PORTRAIT_SLIDER_SWITCH_ID);
      sliderDisposeFn = typeof dispose === "function" ? dispose : undefined;
      return sliderDisposeFn;
    };

    // Keep the rows in sync with the skin's own store: the panel only re-runs
    // `visible()` after a registry version bump, so push a change whenever the
    // enabled flag flips (choose/disable) or the driver mode changes elsewhere
    // (e.g. the settings-row selector) — otherwise the ⚡ rows would go stale
    // until the panel happens to re-render.
    let lastEnabled = presenter.isEnabled();
    let lastDriver = scope.getSnapshot().driver;
    const offScope = scope.subscribe(() => {
      // A scope change may have switched the active set, changing the number
      // of frames its group stages — re-sync the slider bounds opportunistically.
      refreshPortraitSlider?.();
      const enabled = presenter.isEnabled();
      if (enabled !== lastEnabled) {
        lastEnabled = enabled;
        quickControl?.notifyChange?.(OPEN_DETAILS_SWITCH_ID);
        quickControl?.notifyChange?.(PORTRAIT_SET_SWITCH_ID);
        quickControl?.notifyChange?.(PORTRAIT_SLIDER_SWITCH_ID);
        quickControl?.notifyChange?.(DUAL_SWITCH_ID);
        quickControl?.notifyChange?.(LEFT_SET_SWITCH_ID);
        quickControl?.notifyChange?.(FLIP_SWITCH_ID);
        quickControl?.notifyChange?.(FORMULA_MODE_SWITCH_ID);
      }
      const driver = scope.getSnapshot().driver;
      if (driver !== lastDriver) {
        lastDriver = driver;
        quickControl?.notifyChange?.(DRIVER_SWITCH_ID);
        // 强度驱动切到「综合加权」时隐藏手动的人物强度滑杆（只有 manual 才显示），
        // 切回「手动」再让它出现 —— 面板只在 registry bump 后重跑 visible()。
        quickControl?.notifyChange?.(PORTRAIT_SLIDER_SWITCH_ID);
        // 公式展示开关只在「综合加权」驱动模式下可见（manual 时隐藏）。
        quickControl?.notifyChange?.(FORMULA_MODE_SWITCH_ID);
      }
    });

    ctx.effect(() => {
      // Portrait-set dropdown directly under the「皮肤主题」cluster (order 26):
      // a `select` whose options mirror the settings row, read/write via the
      // presenter (`presenter.choose` persists through localStorage SET_KEY).
      // It must stay a standalone built-in row — it cannot join the inline
      // skin-theme row, whose members ALL need `clusterInline` + type
      // `select`, and that cluster is already closed with its two members.
      const setDispose = reg.registerSwitch?.({
        id: PORTRAIT_SET_SWITCH_ID,
        // This row is the CLUSTER HEAD (lowest `order` of the skin rows);
        // the host renders its label as the fold card's title「Flash 皮肤」.
        label: () => setLabel("flashSkin"),
        clusterLabel: () => setLabel("flashSkin"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "palette",
        type: "select",
        group: "appearance",
        order: 26,
        // MAIN portrait-set dropdown: include the leading empty option so the
        // user can turn the right-side portrait off even with groups configured.
        options: () => portraitSetOptions(true),
        getValue: () => presenter.getSet().id,
        setValue: (value) => {
          void presenter.choose(String(value)).catch(() => undefined)
            .finally(() => quickControl?.notifyChange?.(PORTRAIT_SET_SWITCH_ID));
        },
        visible: () => presenter.isEnabled(),
      });
      // 「左右双人物」开关 (26.1, 紧贴在主导角色下拉之下)：一个布尔开关切换
      // 左右双人物模式。开启后 presenter 会在左侧镜像位再挂一个从
      // `leftSet` 配置的次要肖像帧；关闭则移除左侧帧、仅保留经典右侧单人物。
      // 只作用于本皮肤自己的 `.flash-skin-backdrop` 子节点——无宿主耦合。
      const dualDispose = reg.registerSwitch?.({
        id: DUAL_SWITCH_ID,
        label: () => setLabel("dual"),
        cluster: FLASH_SKIN_CLUSTER,
        // 用与主/次人物下拉相同的 palette 图标：宿主的 switch 图标词表里
        // 没有 `users` 字形，会渲染成空白；palette 已被同簇其余行证明可用。
        icon: "palette",
        type: "toggle",
        group: "appearance",
        order: 26.1,
        getValue: () => presenter.getDual(),
        setValue: (value) => {
          const dual = Boolean(value);
          presenter.setDual(dual);
          void scope.setDual(dual).catch(() => undefined)
            .finally(() => {
              quickControl?.notifyChange?.(DUAL_SWITCH_ID);
              quickControl?.notifyChange?.(LEFT_SET_SWITCH_ID);
              // 切换双人物会改变「翻转显示」的档位集（两档/四档），刷新其选项。
              quickControl?.notifyChange?.(FLIP_SWITCH_ID);
            });
        },
        visible: () => presenter.isEnabled(),
      });
      // 「翻转显示」下拉 (26.12, 紧跟「左右双人物」开关)：独立于 dual 开关、纯粹对
      // 已渲染帧做水平镜像（scaleX）。副图判据看现有 dual 开关——dual 开启时提供
      // 四档（右侧/左侧/两侧/关闭），dual 关闭则只有两档（开启=翻转主图右侧，关闭）。
      // 读写经 presenter.setFlip + scope.setFlip 持久化（FLIP_KEY），与通用设置行
      // FlipModeRow 同源；只作用于本皮肤自己的 backdrop 帧节点（data-flip 属性）。
      const flipDispose = reg.registerSwitch?.({
        id: FLIP_SWITCH_ID,
        label: () => setLabel("flip"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "palette",
        type: "select",
        group: "appearance",
        order: 26.12,
        options: () => {
          const hasLeft = presenter.getDual();
          return hasLeft
            ? [
                { value: "right", label: setLabel("flip.right") },
                { value: "left", label: setLabel("flip.left") },
                { value: "both", label: setLabel("flip.both") },
                { value: "off", label: setLabel("flip.off") },
              ]
            : [
                { value: "right", label: setLabel("flip.on") },
                { value: "off", label: setLabel("flip.off") },
              ];
        },
        getValue: () => presenter.getFlipMode(),
        setValue: (value) => {
          const flip = String(value) as FlipMode;
          presenter.setFlip(flip);
          void scope.setFlip(flip).catch(() => undefined)
            .finally(() => quickControl?.notifyChange?.(FLIP_SWITCH_ID));
        },
        visible: () => presenter.isEnabled(),
      });
      // 「次人物（左侧）」下拉 (26.15, 紧跟在双人物开关之下)：与主导角色下拉
      // 同款 select，但只在双人物开启并启用皮肤时可见；读写都经 presenter
      // 并持久化到 localStorage LEFT_SET_KEY，切换后让左右两侧按各自帧数在
      // 同一条共享强度轴上保持同步。
      const leftSetDispose = reg.registerSwitch?.({
        id: LEFT_SET_SWITCH_ID,
        label: () => setLabel("leftSet"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "palette",
        type: "select",
        group: "appearance",
        order: 26.15,
        // LEFT-set dropdown: no empty option — an empty left set (blank)
        // simply renders no mirrored portrait and needs no extra entry.
        options: () => portraitSetOptions(false),
        getValue: () => presenter.getLeftSet().id,
        setValue: (value) => {
          const id = String(value);
          presenter.setLeftSet(id);
          void scope.setLeftSet(id).catch(() => undefined)
            .finally(() => quickControl?.notifyChange?.(LEFT_SET_SWITCH_ID));
        },
        visible: () => presenter.isEnabled() && presenter.getDual(),
      });
      // 「强度驱动」dropdown directly UNDER the portrait-set dropdown
      // (26.25, between the select at 26 and the level slider at 26.5): the
      // same two-option driver selector as the settings row (manual /
      // composite), bound to the same store so both surfaces stay in step.
      // A `select` (native dropdown) matching the portrait-set/left-set
      // dropdowns above it; `getValue`/`visible` read live at render time,
      // the scope subscription above bumps the registry when the driver
      // changes from the other row.
      const driverDispose = reg.registerSwitch?.({
        id: DRIVER_SWITCH_ID,
        label: () => setLabel("driver.title"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "signal",
        type: "select",
        group: "appearance",
        order: 26.25,
        options: () => [
          { value: "manual", label: setLabel("driver.manual") },
          { value: "composite", label: setLabel("driver.composite") },
          { value: "slideshow", label: setLabel("driver.slideshow") },
        ],
        getValue: () => scope.getSnapshot().driver,
        setValue: (value) => {
          const driver =
            value === "manual" || value === "composite" || value === "slideshow"
              ? value
              : "manual";
          void scope.setDriver(driver).catch(() => undefined)
            .finally(() => quickControl?.notifyChange?.(DRIVER_SWITCH_ID));
        },
        visible: () => presenter.isEnabled(),
      });
      // 「输入行算式展示」(26.3, 直接放在强度驱动下拉 26.25 之下)：控制综合加权
      // 仪表在聊天输入行上的算式展示方式（full 完整每项 / compact 仅得分 /
      // hidden 隐藏算式）。与配置卡的公式展示开关同源，读写给
      // `weights.getFormulaMode()`/`setFormulaMode()`（持久化到 WEIGHTS_KEY），
      // 两个面板保持同步。只在「综合加权」驱动模式可见；切回「手动」时隐藏。
      const formulaModeDispose = reg.registerSwitch?.({
        id: FORMULA_MODE_SWITCH_ID,
        label: () => setLabel("weights.formulaMode"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "signal",
        type: "select",
        group: "appearance",
        order: 26.3,
        options: () => [
          { value: "full", label: setLabel("weights.formulaFull") },
          { value: "compact", label: setLabel("weights.formulaCompact") },
          { value: "hidden", label: setLabel("weights.formulaHidden") },
        ],
        getValue: () => weights.getFormulaMode(),
        setValue: (value) => {
          weights.setFormulaMode(normalizeFormulaMode(String(value)));
          quickControl?.notifyChange?.(FORMULA_MODE_SWITCH_ID);
        },
        visible: () =>
          presenter.isEnabled() && scope.getSnapshot().driver === "composite",
      });
      // Text-background blend strength (26.8): a slider that tunes how strong
      // the translucent readability chip behind chat text is (40–100%). Runs
      // through the presenter (`presenter.setTextBg` persists via localStorage
      // TEXT_BG_KEY) and applies live through the `--flash-text-bg-strength`
      // custom property; skin.css feeds it into the `color-mix` fill of the
      // text chips. Own
      // CSS only — no host coupling.
      const textBgDispose = reg.registerSwitch?.({
        id: TEXT_BG_SWITCH_ID,
        label: () => setLabel("textBg.title"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "sliders",
        type: "slider",
        group: "appearance",
        order: 26.8,
        min: TEXT_BG_MIN,
        max: TEXT_BG_MAX,
        step: 5,
        getValue: () => presenter.getTextBg(),
        setValue: (value) => {
          presenter.setTextBg(Number(value));
          quickControl?.notifyChange?.(TEXT_BG_SWITCH_ID);
        },
        formatLabel: (value) => {
          const n = Number(value);
          // Fall back to the default only for a genuinely non-numeric value;
          // 0 is a valid min for the text-background strength (TEXT_BG_MIN),
          // so `Number(n) || DEFAULT` would wrongly pin the label at the
          // default (80%) when the thumb is at the far left.
          return `${Math.round(Number.isFinite(n) ? n : DEFAULT_TEXT_BG_STRENGTH)}%`;
        },
        visible: () => presenter.isEnabled(),
      });
      // Readability scrim strength (26.81, just under the text-bg slider at
      // 26.8): a slider that tunes how strong the central-column readability
      // dim (幕布) is (0–100%). Runs through the presenter
      // (`presenter.setScrimStrength` persists via localStorage
      // SCRIM_STRENGTH_KEY) and applies live through the
      // `--flash-scrim-strength` custom property; skin.css mixes it into the
      // scrim fill. At 0 the dim is fully transparent (off) — there is no
      // separate on/off switch. Own CSS only — no host coupling.
      const scrimStrengthDispose = reg.registerSwitch?.({
        id: SCRIM_STRENGTH_SWITCH_ID,
        label: () => setLabel("scrimStrength.title"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "sliders",
        type: "slider",
        group: "appearance",
        order: 26.81,
        min: SCRIM_STRENGTH_MIN,
        max: SCRIM_STRENGTH_MAX,
        step: 5,
        getValue: () => presenter.getScrimStrength(),
        setValue: (value) => {
          presenter.setScrimStrength(Number(value));
          quickControl?.notifyChange?.(SCRIM_STRENGTH_SWITCH_ID);
        },
        formatLabel: (value) => {
          const n = Number(value);
          // Scrim is 0-valid (fully transparent = off), so do not fall back to
          // the default when the value is 0.
          return `${Math.round(Number.isFinite(n) ? n : DEFAULT_SCRIM_STRENGTH)}%`;
        },
        visible: () => presenter.isEnabled(),
      });
      // Displayed portrait size (26.6, directly under the level slider at 26.5):
      // a slider that zooms the backdrop portrait bigger or smaller (60–150% of
      // its base width). Runs through the presenter (`presenter.setPortraitSize`
      // persists via localStorage PORTRAIT_SIZE_KEY) and applies live through the
      // `--flash-portrait-size` custom property; skin.css feeds it into the frame
      // width. Own CSS only — no host coupling.
      const portraitSizeDispose = reg.registerSwitch?.({
        id: PORTRAIT_SIZE_SWITCH_ID,
        label: () => setLabel("portraitSize.title"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "expand",
        type: "slider",
        group: "appearance",
        order: 26.6,
        min: PORTRAIT_SIZE_MIN,
        max: PORTRAIT_SIZE_MAX,
        step: 5,
        getValue: () => presenter.getPortraitSize(),
        setValue: (value) => {
          presenter.setPortraitSize(Number(value));
          quickControl?.notifyChange?.(PORTRAIT_SIZE_SWITCH_ID);
        },
        formatLabel: (value) => {
          // Kept consistent with the other strength sliders even though 0 is
          // outside the portrait range (min is PORTRAIT_SIZE_MIN); only fall
          // back to the default for a genuinely non-numeric value.
          const n = Number(value);
          return `${Math.round(Number.isFinite(n) ? n : DEFAULT_PORTRAIT_SIZE)}%`;
        },
        visible: () => presenter.isEnabled(),
      });
      // the select at 26 and the open-details action at 27): it switches the
      // ACTIVE person's level and gives one stop per frame of that group, so
      // sliding walks through every image of the current person. For a group
      // with more frames than integer stops (N > MAX_LEVEL + 1) a plain
      // 0..MAX_LEVEL grip could not reach every image — e.g. a 9-frame group
      // leaves two frames unreachable — so the slider targets the same
      // continuous staged levels the portrait loader nearest-selects on, which
      // makes every frame its own reachable stop. The panel snapshots the
      // bounds at register time, so the row is registered through
      // `refreshPortraitSlider()`, which re-registers with a fresh `max`
      // whenever the live frame count changes (hydration, image edits, set
      // switches) — a stale max of 0 would otherwise pin the thumb and make
      // the slider undraggable. Hidden for groups with fewer than two frames
      // (nothing to slide through) or when disabled.
      const sliderDispose = refreshPortraitSlider?.();
      const openDispose = reg.registerSwitch?.({
        id: OPEN_DETAILS_SWITCH_ID,
        label: () => setLabel("openDetails"),
        cluster: FLASH_SKIN_CLUSTER,
        icon: "doc",
        type: "action",
        // Built-in Appearance group (just past the person-switch row at 26.5),
        // via the `dsh-flash-skin:` entry in dsh-flash's `_COMPANIONS` whitelist.
        group: "appearance",
        order: 27,
        hideLabel: true,
        actionLabel: () => setLabel("openDetails"),
        visible: () => presenter.isEnabled(),
        run: () => openDetails(),
      });
      return () => {
        if (typeof setDispose === "function") setDispose();
        else reg.unregisterSwitch?.(PORTRAIT_SET_SWITCH_ID);
        if (typeof dualDispose === "function") dualDispose();
        else reg.unregisterSwitch?.(DUAL_SWITCH_ID);
        if (typeof flipDispose === "function") flipDispose();
        else reg.unregisterSwitch?.(FLIP_SWITCH_ID);
        if (typeof leftSetDispose === "function") leftSetDispose();
        else reg.unregisterSwitch?.(LEFT_SET_SWITCH_ID);
        if (typeof driverDispose === "function") driverDispose();
        else reg.unregisterSwitch?.(DRIVER_SWITCH_ID);
        if (typeof formulaModeDispose === "function") formulaModeDispose();
        else reg.unregisterSwitch?.(FORMULA_MODE_SWITCH_ID);
        if (typeof sliderDispose === "function") sliderDispose();
        else reg.unregisterSwitch?.(PORTRAIT_SLIDER_SWITCH_ID);
        if (typeof openDispose === "function") openDispose();
        else reg.unregisterSwitch?.(OPEN_DETAILS_SWITCH_ID);
        if (typeof textBgDispose === "function") textBgDispose();
        else reg.unregisterSwitch?.(TEXT_BG_SWITCH_ID);
        if (typeof portraitSizeDispose === "function") portraitSizeDispose();
        else reg.unregisterSwitch?.(PORTRAIT_SIZE_SWITCH_ID);
        if (typeof scrimStrengthDispose === "function") scrimStrengthDispose();
        else reg.unregisterSwitch?.(SCRIM_STRENGTH_SWITCH_ID);
        offScope();
      };
    }, "flash-skin: quick switches");
  };

  const cts = ctx as unknown as {
    on?: (name: string, listener: (payload: unknown) => void) => (() => void) | undefined;
    get?: (name: string) => unknown;
  };

  // Passive discovery: dsh-flash emits `dsh-flash:ready` once it has provided
  // `quickControl` (covers dsh-flash loading after this bundle).
  if (typeof cts.on === "function") {
    try {
      const offReady = cts.on("dsh-flash:ready", (payload: unknown) => {
        const p = payload as { quickControl?: unknown } | null | undefined;
        if (p?.quickControl) registerQuickSwitches(p.quickControl);
      });
      ctx.effect(() => () => {
        if (typeof offReady === "function") offReady();
      }, "flash-skin: dock-ready off");
    } catch {
      // no event bus on this context — the active probe below still applies
    }
  }

  // Active discovery: dsh-flash may already be loaded (covers dsh-flash
  // loading before this bundle); probe the service directly.
  try {
    const registry = cts.get?.("quickControl");
    if (registry) registerQuickSwitches(registry);
  } catch {
    // `quickControl` unavailable — this plugin keeps working standalone
  }

  // 自定义配置页：插件管理页在「已配置」的 bundle 上渲染 plugins.bundle.config
  // 槽位（视图为页面，key 取 bundle 包名）。表单直接对准 Host 的 volatile 设置
  // 命名空间 flash-skin，整数组原子覆写 + 修订号围栏由 FlashSkinConfigCard 内
  // 的 commit 处理。
  // Push the persisted per-set config (images + dark threshold) into the
  // presenter so each portrait set shows the frames and flips to the dark shell
  // configured for it.
  ctx.effect(() => {
    if (!configForm || typeof configForm.subscribe !== "function") return undefined;
    const read = () => {
      const snapshot = configForm.getSnapshot?.();
      const value = snapshot?.value as { portraitGroups?: PortraitGroupConfig[] } | undefined;
      const hostGroups = value?.portraitGroups ?? [];
      // Migration: on first run with an empty local mirror but an existing Host
      // group set, seed the local mirror from Host so previously-saved groups
      // survive the switch and remain the source for reads.
      if (hostGroups.length > 0 && readLocalPortraitGroups().length === 0) {
        writeLocalPortraitGroups(hostGroups as PortraitGroupConfig[]);
      }
      // Prefer the local fallback mirror when it holds groups.
      presenter.setPortraitGroups(resolvePortraitGroups(hostGroups));
      // Image edits change the active group's frame count; keep the panel
      // slider's registration bounds in step (no-op if the count is unchanged).
      refreshPortraitSlider?.();
    };
    read();
    const unsubscribe = configForm.subscribe(read);
    return () => unsubscribe();
  }, "flash-skin: portrait-groups mirror");
  ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
    name: "plugins.bundle.config",
    key: PACKAGE_ID,
    order: 10,
    locale: LOCALE_NAMESPACE,
    inject: () => ({
      form: configForm,
      weights,
      scope,
      t: setLabel,
      remote: ctx.remote,
      locale: ctx.locale,
      // Lets the config card push sanitized groups straight into the presenter
      // when the Host write was refused and only the localStorage mirror
      // updated — the configForm subscription won't fire in that case, so
      // without this push the conversation UI would only update on refresh.
      onGroupsChange: (groups: PortraitGroupConfig[]) => presenter.setPortraitGroups(groups),
    }),
  }, FlashSkinConfigCard));

  ctx.slots.inject("settings.general.item", () => ctx.slots.register({
    name: "settings.general.item",
    id: "flash-driver",
    // Rendered directly under「人物肖像」(portrait set at 10.5), just past the
    // host「外观」cluster; higher order = lower on screen.
    order: 10.6,
    locale: LOCALE_NAMESPACE,
    inject: () => ({ scope, t: setLabel }),
  }, DriverRow));

  const readLevel = () => {
    try {
      return Number(localStorage.getItem(LEVEL_KEY) ?? "0") || 0;
    } catch {
      return 0;
    }
  };

  ctx.slots.inject("conversation.input.left", () => ctx.slots.register({
    name: "conversation.input.left",
    id: "flash-level-control",
    order: 10,
    // The host's `conversation.input.left` binding auto-injects `useProjection`
    // as a standard prop (see dsh-client-ui-conversation slot contract — the
    // QueueDock/TodoDock occupants receive it the same way); we only return our
    // own session props here and let the renderer mix the projection hook in.
    // 该控件随驱动模式切换:手动=滑杆,综合加权=复合公式仪表(CompositeLevelControl),
    // 都显示在输入卡原生的左侧工具行(conversation.input.left)。
    inject: (sessionId: string) => {
      const available = ctx.sessions.subagentAddress(sessionId) === undefined;
      const directory = ctx.modelDirectories.directoryFor(sessionId) as ModelDirectory;
      return {
        directory: directory.store,
        presenter,
        scope,
        weights,
        settings: { level: readLevel() },
        locale: ctx.locale,
        t: setLabel,
        sessionId,
        load: () => {
          if (available) void directory.load().catch(() => undefined);
        },
      };
    },
  }, FlashLevelControl));
}
