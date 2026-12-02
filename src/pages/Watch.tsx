import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link, Navigate, useNavigate, useParams, useSearchParams } from "react-router-dom";
import Player from "../components/Player";
import ServerChips from "../components/ServerChips";
import Sheet from "../components/Sheet";
import {
  availableProviders,
  DEFAULT_PROVIDER_ID,
  PLAYABLE_PROVIDER_IDS,
  preferredUrl,
  providerById,
  PROVIDER_PREFS_VERSION,
  type ProviderOption,
} from "../lib/providers";
import {
  markProviderFailed,
  resolveInitialProviderId,
  writeDeviceDefault,
} from "../lib/providerHealth";
import { getSeason, getTitle, posterUrl } from "../lib/tmdb";
import { useSession } from "../lib/session";
import { historyKey } from "../lib/store";
import type {
  MediaRef,
  MediaType,
  SeasonDetail,
  SeasonSummary,
  TitleDetail,
} from "../types";
import "../styles/player.css";

/**
 * Lightweight network reachability, not video readiness. A HEAD request in
 * no-cors mode resolves as an opaque response for any answer (including 405),
 * so `true` only means the host was reachable — never that it can play.
 * `false` is reserved for a rejected request or the 2.5s timeout.
 *
 * This is deliberately called only after the player watchdog fires, never on
 * mount: Watch must not GET provider pages while a title is opening.
 */
const REACHABILITY_TIMEOUT_MS = 2500;

/**
 * `true` = reachable, `false` = definitively rejected/timed out, `null` =
 * inconclusive (the check itself could not run). Callers must treat `null` as
 * "don't know": no auto-switch and no "isn't reachable" copy.
 *
 * A manual AbortController + timeout is used instead of `AbortSignal.timeout`,
 * which is missing from older Android WebViews and Samsung Internet.
 */
async function isReachable(url: string): Promise<boolean | null> {
  try {
    if (typeof fetch !== "function") return null;
    const controller = new AbortController();
    const timer = window.setTimeout(
      () => controller.abort(),
      REACHABILITY_TIMEOUT_MS,
    );
    try {
      await fetch(url, {
        method: "HEAD",
        mode: "no-cors",
        cache: "no-store",
        signal: controller.signal,
      });
      return true;
    } catch {
      // A rejected request or our own 2.5s abort: definitively unreachable.
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  } catch {
    // No AbortController / no timer support: the check is inconclusive.
    return null;
  }
}

/** How long the soft (frame-loaded) watchdog bar stays up before auto-dismiss. */
const SOFT_WATCHDOG_DISMISS_MS = 10_000;

/** Switching away this soon after a playback mount is a failure signal. */
const FAILED_START_WINDOW_MS = 60_000;

function positiveInt(raw: string | null, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * A season that prev/next may target: a regular numbered season with at least
 * one episode. TMDB lists specials as season 0 and, for some shows, a season
 * with `episode_count: 0`; neither is a legal neighbour. Without the
 * `seasonNumber > 0` guard, S1E1's "previous" lands on `?s=0&e=<specials
 * count>` instead of simply not existing.
 */
function isNavigableSeason(entry: SeasonSummary): boolean {
  return entry.seasonNumber > 0 && entry.episodeCount > 0;
}

/**
 * Per-title provider memory. Deliberately local, not a synced profile pref: a
 * title that plays better on the backup server remembers that on this device
 * only, and every other title keeps the household default.
 */
const PROVIDER_MEMORY_PREFIX = "lighthook.titleProvider.v1";

function providerMemoryKey(type: MediaType, tmdbId: number): string {
  return `${PROVIDER_MEMORY_PREFIX}.${type}.${tmdbId}`;
}

function readTitleProvider(type: MediaType, tmdbId: number): string | null {
  try {
    const saved = window.localStorage.getItem(providerMemoryKey(type, tmdbId));
    return saved && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}

function rememberTitleProvider(type: MediaType, tmdbId: number, providerId: string) {
  try {
    window.localStorage.setItem(providerMemoryKey(type, tmdbId), providerId);
  } catch {
    // Private mode: playback still works, it just forgets the title's server.
  }
}

/** Document fullscreen, including the provider's own fullscreen button (which
 *  fullscreens the iframe itself) and Safari's webkit spelling. */
interface FullscreenDocument extends Document {
  webkitFullscreenElement?: Element | null;
  webkitIsFullScreen?: boolean;
  onwebkitfullscreenchange?: ((this: Document, ev: Event) => void) | null;
}

function activeFullscreen(): boolean {
  const doc = document as FullscreenDocument;
  if (document.fullscreenElement ?? doc.webkitFullscreenElement) return true;
  return doc.webkitIsFullScreen === true;
}

function shortRuntime(minutes: number | null): string | null {
  if (!minutes || minutes <= 0) return null;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return hours > 0 ? `${hours}h ${rest}m` : `${rest}m`;
}

function shortDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}

interface EpisodeRef {
  season: number;
  episode: number;
}

const BackIcon = (
  <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
    <path
      d="M15 5l-7 7 7 7"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const PreviousIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M6 5v14M18 6l-8 6 8 6V6Z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const NextIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path d="M18 5v14M6 6l8 6-8 6V6Z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

const ReloadIcon = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const CloseIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M6.6 6.6l10.8 10.8M17.4 6.6L6.6 17.4"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
    />
  </svg>
);

/** Swap arrows for the watchdog's "try another source" action. */
const SwapIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="M4 8h13m0 0-3.5-3.5M17 8l-3.5 3.5M20 16H7m0 0 3.5-3.5M7 16l3.5 3.5"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

/** Broadcast mark for the deck's source readout. */
const SourceIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <circle cx="12" cy="12" r="2.1" fill="currentColor" />
    <path
      d="M8.2 8.2a5.4 5.4 0 0 0 0 7.6M15.8 15.8a5.4 5.4 0 0 0 0-7.6M5.4 5.4a9.4 9.4 0 0 0 0 13.2M18.6 18.6a9.4 9.4 0 0 0 0-13.2"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
    />
  </svg>
);

/** Episode stack for the "Seasons & episodes" trigger. */
const EpisodesIcon = (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <rect x="3" y="4" width="18" height="4.6" rx="1.6" stroke="currentColor" strokeWidth="1.7" />
    <rect x="3" y="10.4" width="18" height="4.6" rx="1.6" stroke="currentColor" strokeWidth="1.7" />
    <rect x="3" y="16.8" width="12.5" height="3.4" rx="1.5" stroke="currentColor" strokeWidth="1.7" />
  </svg>
);

const ChevronDownIcon = (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="m5 9 7 7 7-7"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const ChevronRightIcon = (
  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" aria-hidden="true">
    <path
      d="m9 5 7 7-7 7"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);


export default function Watch() {
  const params = useParams();
  const navigate = useNavigate();
  const session = useSession();
  const [searchParams] = useSearchParams();

  const type: MediaType | null =
    params.type === "movie" || params.type === "tv" ? params.type : null;
  const tmdbId = Number.parseInt(params.id ?? "", 10);
  const validId = Number.isInteger(tmdbId) && tmdbId > 0;

  const season = type === "tv" ? positiveInt(searchParams.get("s"), 1) : undefined;
  const episode = type === "tv" ? positiveInt(searchParams.get("e"), 1) : undefined;

  /* ---------------------------------------------------------------- */
  /* Title details — the player does not wait for these.               */
  /* ---------------------------------------------------------------- */

  const [detail, setDetail] = useState<TitleDetail | null>(null);
  const [detailFailed, setDetailFailed] = useState(false);

  useEffect(() => {
    if (!type || !validId) return;
    let alive = true;

    setDetail(null);
    setDetailFailed(false);

    getTitle(type, tmdbId)
      .then((data) => {
        if (alive) setDetail(data);
      })
      .catch(() => {
        if (alive) setDetailFailed(true);
      });

    return () => {
      alive = false;
    };
  }, [type, tmdbId, validId]);

  /* ---------------------------------------------------------------- */
  /* Season details — episode names + prev/next without leaving Watch. */
  /* ---------------------------------------------------------------- */

  const [seasonDetail, setSeasonDetail] = useState<SeasonDetail | null>(null);

  useEffect(() => {
    if (type !== "tv" || !validId || season === undefined) {
      setSeasonDetail(null);
      return;
    }
    let alive = true;
    setSeasonDetail(null);

    getSeason(tmdbId, season)
      .then((data) => {
        if (alive) setSeasonDetail(data);
      })
      .catch(() => {
        if (alive) setSeasonDetail(null);
      });

    return () => {
      alive = false;
    };
  }, [type, tmdbId, season, validId]);

  const currentEpisode = useMemo(() => {
    if (!seasonDetail || episode === undefined) return null;
    return (
      seasonDetail.episodes.find((entry) => entry.episodeNumber === episode) ?? null
    );
  }, [seasonDetail, episode]);

  /* ---------------------------------------------------------------- */
  /* Provider selection                                                */
  /* ---------------------------------------------------------------- */

  const mediaRef = useMemo<MediaRef>(
    () => ({ type: type ?? "movie", tmdbId, imdbId: detail?.imdbId, season, episode }),
    [type, tmdbId, detail?.imdbId, season, episode],
  );

  const options = useMemo(() => availableProviders(mediaRef), [mediaRef]);

  /**
   * Last server used for THIS title on this device. The stored value is read for
   * the current title during render (not copied into state), so moving between
   * titles never flashes the previous title's server for a frame; a fresh
   * selection is kept alongside the title key it belongs to.
   */
  const titleKey = `${type ?? "movie"}:${tmdbId}`;
  /** Identity of one playback session: title + episode (provider changes remount via playToken). */
  const playbackKey = `${titleKey}:${season ?? "m"}:${episode ?? "m"}`;

  const storedTitleProvider = useMemo(
    () => (type && validId ? readTitleProvider(type, tmdbId) : null),
    [type, validId, tmdbId],
  );
  const [providerChoice, setProviderChoice] = useState<{ key: string; id: string } | null>(
    null,
  );
  const titleProvider =
    providerChoice && providerChoice.key === titleKey ? providerChoice.id : storedTitleProvider;

  const providerPrefsVersion = session.state.prefs.providerPrefsVersion ?? 0;
  // Precedence: this title's own server, then the household default. A saved
  // server from before a provider-list change is ignored until the migration
  // below writes the new default once; after that a deliberate choice counts.
  const householdProviderId =
    providerPrefsVersion >= PROVIDER_PREFS_VERSION
      ? session.state.prefs.preferredProvider
      : undefined;
  const savedProviderId = titleProvider ?? householdProviderId;

  /**
   * Freezes the provider chosen for a playback session. Once the Player has
   * mounted with an id, a late re-resolution (TMDB detail supplying imdbId and
   * unlocking vidfast/vidsrc options) must not silently remount the iframe to a
   * different provider. Explicit actions set the new id; a title/episode change
   * changes the key and lets a fresh session resolve.
   */
  const providerFreezeRef = useRef<{ key: string; id: string } | null>(null);

  /**
   * Initial provider for this mount. Device health is applied only here, never
   * written back: resolution is session-scoped, real votes happen on explicit
   * switches and confirmed fallbacks.
   */
  const initialProvider = useMemo(() => {
    const frozen = providerFreezeRef.current;
    if (frozen && frozen.key === playbackKey) {
      return { id: frozen.id, downgradedFrom: null as string | null };
    }
    if (providerChoice && providerChoice.key === titleKey) {
      return { id: providerChoice.id, downgradedFrom: null as string | null };
    }
    return resolveInitialProviderId(
      savedProviderId,
      options.map((option) => ({ id: option.provider.id })),
    );
  }, [playbackKey, providerChoice, titleKey, savedProviderId, options]);

  const preferred = preferredUrl(mediaRef, initialProvider.id ?? undefined);

  const setPrefs = session.setPrefs;
  useEffect(() => {
    if (providerPrefsVersion >= PROVIDER_PREFS_VERSION) return;
    setPrefs({
      providerPrefsVersion: PROVIDER_PREFS_VERSION,
      preferredProvider: DEFAULT_PROVIDER_ID,
    });
  }, [providerPrefsVersion, setPrefs]);

  const recordedRef = useRef<string | null>(null);
  /**
   * Bumped on every deliberate fresh request (server switch, next server, or
   * Reload). Combined with the title/season/episode/provider identity it keys
   * the Player, so the iframe is torn down and rebuilt rather than re-pointed.
   */
  const [playToken, setPlayToken] = useState(0);
  const [showWatchdog, setShowWatchdog] = useState(false);
  /** Soft bar (frame committed, stall is internal) vs hard failure bar. */
  const [watchdogSoft, setWatchdogSoft] = useState(false);
  /** Result copy for the watchdog's post-timeout reachability check. */
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  /** Guards against overlapping HEAD checks; epoch invalidates stale ones. */
  const fallbackInFlightRef = useRef(false);
  const fallbackEpochRef = useRef(0);
  /** True once the provider document committed for the current frame. */
  const frameLoadedRef = useRef(false);
  /** Auto-dismiss timer for the soft watchdog bar. */
  const softDismissTimerRef = useRef<number | undefined>(undefined);
  /** One-time device-health downgrade explanation for this playback session. */
  const downgradeNoticeRef = useRef<{ key: string; text: string } | null>(null);
  /** When the current iframe mounted; a switch inside 60s is a failure signal. */
  const mountTimeRef = useRef(Date.now());

  const clearSoftDismiss = useCallback(() => {
    if (softDismissTimerRef.current !== undefined) {
      window.clearTimeout(softDismissTimerRef.current);
      softDismissTimerRef.current = undefined;
    }
  }, []);

  const handleFrameLoad = useCallback(() => {
    frameLoadedRef.current = true;
  }, []);

  /* ---------------------------------------------------------------- */
  /* Seasons & episodes panel                                          */
  /* ---------------------------------------------------------------- */

  const [seasonsOpen, setSeasonsOpen] = useState(false);
  const [panelSeason, setPanelSeason] = useState<number | null>(null);
  const [panelDetail, setPanelDetail] = useState<SeasonDetail | null>(null);
  const [panelLoading, setPanelLoading] = useState(false);
  const [panelError, setPanelError] = useState<string | null>(null);
  const panelCacheRef = useRef<Map<number, SeasonDetail>>(new Map());
  const [isFullscreen, setIsFullscreen] = useState(false);

  // A new title starts with an empty season cache and a closed panel.
  useEffect(() => {
    panelCacheRef.current = new Map();
    setSeasonsOpen(false);
    setPanelSeason(null);
    setPanelDetail(null);
    setPanelError(null);
  }, [type, tmdbId]);

  // Follow document/iframe fullscreen: the panel must not be offered inside it.
  useEffect(() => {
    const doc = document as FullscreenDocument;
    const sync = () => {
      const active = activeFullscreen();
      setIsFullscreen(active);
      if (active) setSeasonsOpen(false);
    };
    const previous = doc.onwebkitfullscreenchange ?? null;
    sync();
    document.addEventListener("fullscreenchange", sync);
    doc.onwebkitfullscreenchange = sync;
    return () => {
      document.removeEventListener("fullscreenchange", sync);
      doc.onwebkitfullscreenchange = previous;
    };
  }, []);

  const openSeasons = useCallback(() => {
    const target = season ?? 1;
    // The page already holds this season's episodes — seed the panel with them
    // so opening it never flashes a skeleton over data we have.
    if (seasonDetail?.seasonNumber === target) {
      panelCacheRef.current.set(target, seasonDetail);
    }
    setPanelSeason(target);
    setSeasonsOpen(true);
  }, [season, seasonDetail]);

  // Fetch the panel's season on demand (the current season is already cached by
  // the page effect above, other seasons load when the user picks them).
  useEffect(() => {
    if (!seasonsOpen || type !== "tv" || !validId || panelSeason === null) return;

    const cached = panelCacheRef.current.get(panelSeason);
    if (cached) {
      setPanelDetail(cached);
      setPanelLoading(false);
      setPanelError(null);
      return;
    }

    let alive = true;
    setPanelLoading(true);
    setPanelError(null);

    getSeason(tmdbId, panelSeason)
      .then((data) => {
        if (!alive) return;
        panelCacheRef.current.set(panelSeason, data);
        setPanelDetail(data);
        setPanelLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setPanelDetail(null);
        setPanelError("Couldn’t load this season.");
        setPanelLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [seasonsOpen, type, tmdbId, validId, panelSeason]);

  // A new title/episode starts with a fresh watchdog and no in-flight
  // reachability check. Bumping the epoch makes any check from the previous
  // title/episode complete into a no-op.
  useEffect(() => {
    setShowWatchdog(false);
    setWatchdogSoft(false);
    setFallbackNotice(null);
    fallbackInFlightRef.current = false;
    fallbackEpochRef.current += 1;
    clearSoftDismiss();
    downgradeNoticeRef.current = null;

    return () => {
      fallbackInFlightRef.current = false;
      fallbackEpochRef.current += 1;
    };
  }, [type, tmdbId, season, episode, clearSoftDismiss]);

  /** Invalidate pending fallback work after any manual playback action. */
  const resetFallbackAttempt = useCallback(() => {
    fallbackInFlightRef.current = false;
    fallbackEpochRef.current += 1;
    setFallbackNotice(null);
    clearSoftDismiss();
    downgradeNoticeRef.current = null;
  }, [clearSoftDismiss]);

  const currentOption: ProviderOption | undefined = useMemo(() => {
    if (preferred) return options.find((option) => option.url === preferred);
    return options[0];
  }, [options, preferred]);

  const url = currentOption?.url;

  // Freeze the id the Player is actually about to mount with. Later
  // re-resolutions (imdbId arriving with the TMDB detail) read this and keep
  // the same iframe document instead of silently flipping providers.
  useLayoutEffect(() => {
    if (!url) return;
    const id = currentOption?.provider.id;
    if (!id) return;
    const frozen = providerFreezeRef.current;
    if (!frozen || frozen.key !== playbackKey || frozen.id !== id) {
      providerFreezeRef.current = { key: playbackKey, id };
    }
  }, [playbackKey, url, currentOption?.provider.id]);

  // Reset the 60s "failed to start" clock whenever the iframe is remounted.
  useLayoutEffect(() => {
    mountTimeRef.current = Date.now();
  }, [type, tmdbId, season, episode, playToken]);

  // The frame-load signal is per mount: a remounted iframe is unloaded again
  // until its own onLoad fires. A layout effect avoids racing a fast cached load.
  useLayoutEffect(() => {
    frameLoadedRef.current = false;
  }, [type, tmdbId, season, episode, playToken]);

  // A device-health downgrade is explained once per playback session. It is
  // never written to the per-title memory: the downgrade is not a choice.
  useEffect(() => {
    const fromId = initialProvider.downgradedFrom;
    const toId = initialProvider.id;
    if (!fromId || !toId) return;
    const fromName = providerById(fromId)?.name ?? fromId;
    const toName = providerById(toId)?.name ?? toId;
    const text = `${fromName} failed on this device recently, so ${toName} is being used. Switch back any time.`;
    downgradeNoticeRef.current = { key: playbackKey, text };
    setFallbackNotice(text);
  }, [initialProvider, playbackKey]);

  const poster = detail ? posterUrl(detail.posterPath, "w185") : null;

  const isEpisode = type === "tv" && season !== undefined && episode !== undefined;

  /** "S1 · E1" — the badge shown in the deck and in the top chrome. */
  const episodeBadge = isEpisode ? `S${season} · E${episode}` : null;

  const episodeLabel =
    type === "tv" && season !== undefined && episode !== undefined
      ? `S${season} · E${episode}${currentEpisode?.name ? ` · ${currentEpisode.name}` : ""}`
      : null;

  const frameTitle = detail
    ? `${detail.title}${episodeLabel ? ` — ${episodeLabel}` : ""}`
    : "Player";

  /* ---------------------------------------------------------------- */
  /* Actions                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Slower devices (coarse pointer) and constrained networks (Save-Data, 2G/3G)
   * get a longer grace window before the watchdog speaks up. Computed once per
   * mount and defensively: `navigator.connection` is not universally available.
   */
  const playerTimeoutMs = useMemo(() => {
    try {
      const connection =
        typeof navigator !== "undefined"
          ? (navigator as Navigator & {
              connection?: { saveData?: boolean; effectiveType?: string };
            }).connection
          : undefined;
      const slowNetwork =
        connection?.saveData === true ||
        connection?.effectiveType === "slow-2g" ||
        connection?.effectiveType === "2g" ||
        connection?.effectiveType === "3g";
      const coarsePointer =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(pointer: coarse)").matches;
      return slowNetwork || coarsePointer ? 12000 : 8000;
    } catch {
      return 8000;
    }
  }, []);

  /** Identity of the playback session an async fallback check belongs to. */
  const playbackKeyRef = useRef(playbackKey);
  playbackKeyRef.current = playbackKey;

  // The soft bar is purely informational: it must never trigger a probe or a
  // remount, and it disappears on its own so it cannot become permanent chrome.
  useEffect(() => clearSoftDismiss, [clearSoftDismiss]);

  const handleTimeout = useCallback(() => {
    clearSoftDismiss();
    setShowWatchdog(true);

    // The provider document committed, so the stall is internal (waiting for a
    // tap, decoding, buffering). A remount would throw away a healthy player:
    // soft copy only, no reachability check, no auto-switch.
    if (frameLoadedRef.current) {
      setWatchdogSoft(true);
      setFallbackNotice(null);
      softDismissTimerRef.current = window.setTimeout(() => {
        softDismissTimerRef.current = undefined;
        setShowWatchdog(false);
      }, SOFT_WATCHDOG_DISMISS_MS);
      return;
    }

    setWatchdogSoft(false);
    // A device-health downgrade stays explained on the first hard timeout;
    // fresh reachability results below supersede it.
    setFallbackNotice(
      downgradeNoticeRef.current && downgradeNoticeRef.current.key === playbackKey
        ? downgradeNoticeRef.current.text
        : null,
    );

    const active = currentOption;
    if (!active || fallbackInFlightRef.current) return;

    // One check at a time. The epoch invalidates this run if the title,
    // episode, or a manual action changes before it finishes.
    fallbackInFlightRef.current = true;
    const epoch = fallbackEpochRef.current + 1;
    fallbackEpochRef.current = epoch;
    const contextKey = playbackKeyRef.current;
    const fromId = active.provider.id;
    const fromName = active.provider.name;
    const activeUrl = active.url;

    void (async () => {
      const stale = () =>
        epoch !== fallbackEpochRef.current ||
        contextKey !== playbackKeyRef.current;

      try {
        // A reachable current provider means the stall is inside the player
        // (or the user simply has not pressed play): never auto-switch then.
        // `null` is inconclusive: also no switch and no failure copy.
        const activeReachable = await isReachable(activeUrl);
        if (stale() || activeReachable !== false) return;

        const alternatives = options.filter(
          (option) =>
            option.provider.id !== fromId &&
            PLAYABLE_PROVIDER_IDS.has(option.provider.id) &&
            option.url !== activeUrl,
        );

        let backupInconclusive = false;
        for (const alternative of alternatives) {
          const reachable = await isReachable(alternative.url);
          if (stale()) return;
          if (reachable !== true) {
            if (reachable === null) backupInconclusive = true;
            continue;
          }

          // A confirmed automatic fallback is a real device-health signal:
          // the old provider failed to start, the new one answered.
          markProviderFailed(fromId);
          writeDeviceDefault(alternative.provider.id);
          providerFreezeRef.current = { key: contextKey, id: alternative.provider.id };
          downgradeNoticeRef.current = null;

          // Deliberately no rememberTitleProvider(): an automatic network
          // fallback is not this title's remembered server.
          setProviderChoice({ key: titleKey, id: alternative.provider.id });
          setPlayToken((value) => value + 1);
          setFallbackNotice(
            `${fromName} didn’t respond on this network, so ${alternative.provider.name} was tried instead.`,
          );
          return;
        }

        setFallbackNotice(
          backupInconclusive
            ? `${fromName} isn’t reachable on this network, and no backup server could be confirmed. Try another server or open this one in a new tab.`
            : `${fromName} isn’t reachable on this network, and no backup server answered. Try another server or open this one in a new tab.`,
        );
      } finally {
        if (epoch === fallbackEpochRef.current) fallbackInFlightRef.current = false;
      }
    })();
  }, [clearSoftDismiss, currentOption, options, playbackKey, titleKey]);

  // Providers fire popunders ~1s after the tap (cross-origin — the parent can't
  // stop them). When the user closes the ad tab and returns, a stale "Not
  // playing" bar over a working player is worse than no bar: hide it on return
  // to the foreground. A frame that never loaded is the true-failure path and
  // must keep the bar up (the watchdog is one-shot per src).
  useEffect(() => {
    const handleReturnToForeground = () => {
      if (document.visibilityState === "visible" && frameLoadedRef.current) {
        setShowWatchdog(false);
      }
    };
    document.addEventListener("visibilitychange", handleReturnToForeground);
    window.addEventListener("focus", handleReturnToForeground);
    return () => {
      document.removeEventListener("visibilitychange", handleReturnToForeground);
      window.removeEventListener("focus", handleReturnToForeground);
    };
  }, []);

  const onSelectServer = useCallback(
    (id: string) => {
      setShowWatchdog(false);
      resetFallbackAttempt();
      // Always a fresh document, even when re-tapping the active chip: that is
      // the "start this stream over" gesture.
      setPlayToken((value) => value + 1);

      const previousId = currentOption?.provider.id;
      if (
        previousId &&
        previousId !== id &&
        Date.now() - mountTimeRef.current < FAILED_START_WINDOW_MS
      ) {
        // Switching away moments after the mount is a failure signal.
        markProviderFailed(previousId);
      }
      // A deliberate tap is this device's vote of confidence.
      writeDeviceDefault(id);
      providerFreezeRef.current = { key: playbackKey, id };

      // Remembered for THIS title only (local, never a synced profile pref):
      // another title keeps the household default.
      if (type && validId) {
        setProviderChoice({ key: titleKey, id });
        rememberTitleProvider(type, tmdbId, id);
      }
    },
    [
      currentOption,
      playbackKey,
      type,
      validId,
      tmdbId,
      titleKey,
      resetFallbackAttempt,
    ],
  );

  /**
   * Cycles to the next server, playable-first. Known-dead providers are still
   * manually tappable, but the cycle must not walk into them while a playable
   * alternative exists. Falls back to the old registry order only when no
   * other playable option exists.
   */
  const advanceServer = useCallback(() => {
    setShowWatchdog(false);
    resetFallbackAttempt();
    setPlayToken((value) => value + 1);
    if (options.length < 2) return;

    const currentId = currentOption?.provider.id;
    const index = options.findIndex((option) => option.provider.id === currentId);
    const start = index >= 0 ? index : 0;

    let next: ProviderOption | undefined;
    for (let step = 1; step <= options.length; step += 1) {
      const candidate = options[(start + step) % options.length];
      if (
        PLAYABLE_PROVIDER_IDS.has(candidate.provider.id) &&
        candidate.provider.id !== currentId
      ) {
        next = candidate;
        break;
      }
    }
    if (!next) next = options[(start + 1) % options.length];

    // Device health is deliberately untouched here: "wrong cut?" is not proof
    // that the current server failed. The freeze still follows the new choice.
    providerFreezeRef.current = { key: playbackKey, id: next.provider.id };

    if (type && validId) {
      setProviderChoice({ key: titleKey, id: next.provider.id });
      rememberTitleProvider(type, tmdbId, next.provider.id);
    }
  }, [
    currentOption,
    options,
    playbackKey,
    type,
    validId,
    tmdbId,
    titleKey,
    resetFallbackAttempt,
  ]);

  const reloadStream = useCallback(() => {
    setShowWatchdog(false);
    resetFallbackAttempt();
    // Reloading keeps the current provider: re-freeze it so a late resolution
    // cannot turn an explicit reload into a silent provider switch.
    providerFreezeRef.current = currentOption
      ? { key: playbackKey, id: currentOption.provider.id }
      : null;
    setPlayToken((value) => value + 1);
  }, [currentOption, playbackKey, resetFallbackAttempt]);

  /** Jump to an episode from the panel; also closes it. */
  const goToEpisode = useCallback(
    (targetSeason: number, targetEpisode: number) => {
      setSeasonsOpen(false);
      navigate(`/watch/tv/${tmdbId}?s=${targetSeason}&e=${targetEpisode}`);
    },
    [navigate, tmdbId],
  );

  const goBack = useCallback(() => {
    const state = window.history.state as { idx?: number } | null;
    if (typeof state?.idx === "number" && state.idx > 0) navigate(-1);
    else navigate("/", { replace: true });
  }, [navigate]);

  /* ---------------------------------------------------------------- */
  /* History — once per distinct key                                   */
  /* ---------------------------------------------------------------- */

  const recordHistory = session.recordHistory;

  useEffect(() => {
    if (!type || !validId) return;
    if (!detail && !detailFailed) return; // wait for a name, or a definitive failure
    const key = historyKey(type, tmdbId, season, episode);
    if (recordedRef.current === key) return;
    recordedRef.current = key;
    recordHistory(
      detail ?? {
        type,
        tmdbId,
        title: "Unknown title",
        posterPath: null,
        backdropPath: null,
        year: null,
        overview: "",
        rating: 0,
      },
      season !== undefined && episode !== undefined ? { season, episode } : undefined,
    );
  }, [detail, detailFailed, validId, type, tmdbId, season, episode, recordHistory]);

  /* ---------------------------------------------------------------- */
  /* Previous / next episode                                           */
  /* ---------------------------------------------------------------- */

  const previous = useMemo<EpisodeRef | null>(() => {
    if (detail?.type !== "tv" || season === undefined || episode === undefined) return null;
    if (season < 1) return null; // specials are not a regular-season neighbour
    if (episode > 1) return { season, episode: episode - 1 };
    if (season === 1) return null; // S1E1 is the true start of the show

    // Episode 1 of a later season: go to the final episode of the highest
    // earlier regular season (skipping specials and empty seasons).
    const earlier = detail.seasons
      .filter((entry) => isNavigableSeason(entry) && entry.seasonNumber < season)
      .sort((a, b) => b.seasonNumber - a.seasonNumber)[0];
    return earlier ? { season: earlier.seasonNumber, episode: earlier.episodeCount } : null;
  }, [detail, season, episode]);

  /**
   * The current season's true length. TMDB's `episode_count` is per-season,
   * but it can lag (or be 0) for a season that is still airing, so the loaded
   * season detail is used as a floor when it is available.
   */
  const seasonLength = useMemo(() => {
    if (detail?.type !== "tv" || season === undefined || season < 1) return 0;
    const summary = detail.seasons.find(
      (entry) => entry.seasonNumber === season && entry.seasonNumber > 0,
    );
    const loaded =
      seasonDetail?.seasonNumber === season
        ? seasonDetail.episodes.reduce(
            (max, entry) => Math.max(max, entry.episodeNumber),
            0,
          )
        : 0;
    return Math.max(summary?.episodeCount ?? 0, loaded);
  }, [detail, season, seasonDetail]);

  const next = useMemo<EpisodeRef | null>(() => {
    if (detail?.type !== "tv" || season === undefined || episode === undefined) return null;
    if (season < 1) return null; // specials are not a regular-season neighbour

    if (seasonLength > 0 && episode < seasonLength) {
      return { season, episode: episode + 1 };
    }

    // End of the season: the first episode of the next regular season, if any.
    const later = detail.seasons
      .filter((entry) => isNavigableSeason(entry) && entry.seasonNumber > season)
      .sort((a, b) => a.seasonNumber - b.seasonNumber)[0];
    return later ? { season: later.seasonNumber, episode: 1 } : null;
  }, [detail, season, episode, seasonLength]);

  /** Seasons the panel lists: regular seasons in order, then Specials last. */
  const seriesSeasons =
    detail?.type === "tv"
      ? detail.seasons
          .filter((entry) => entry.episodeCount > 0)
          .sort((a, b) => {
            if (a.seasonNumber === 0) return 1;
            if (b.seasonNumber === 0) return -1;
            return a.seasonNumber - b.seasonNumber;
          })
      : [];

  if (!type || !validId) return <Navigate to="/" replace />;

  /* ---------------------------------------------------------------- */
  /* Render                                                            */
  /* ---------------------------------------------------------------- */

  return (
    <div className="player-page watch">
      <div className="watch-stage">
        {url ? (
          <Player
            key={`${type}:${tmdbId}:${season ?? "m"}:${episode ?? "m"}:${
              currentOption?.provider.id ?? "none"
            }:${playToken}`}
            url={url}
            nonce={playToken}
            title={frameTitle}
            timeoutMs={playerTimeoutMs}
            onTimeout={handleTimeout}
            onFrameLoad={handleFrameLoad}
          />
        ) : (
          <div className="watch-empty">
            <div className="watch-empty-card">
              <p className="eyebrow">No signal</p>
              <h3>No server can play this title</h3>
              <p className="muted">
                The provider list came back empty. Go back and try another title, or
                reopen this one in a moment.
              </p>
              <button type="button" className="btn btn-secondary" onClick={goBack}>
                Go back
              </button>
            </div>
          </div>
        )}

        {/* Luminous top chrome: a glass rail that floats over the frame. */}
        <div className="watch-top">
          <div className="watch-top-row">
            <button
              type="button"
              className="icon-btn watch-back"
              onClick={goBack}
              aria-label="Back"
            >
              {BackIcon}
            </button>

            {/* Decorative only — the deck below carries the same copy for
                screen readers. */}
            <div className="watch-top-copy" aria-hidden="true">
              <p className="watch-top-kicker">Now playing</p>
              <p className="watch-top-title truncate">{detail?.title ?? "Loading"}</p>
              {(episodeBadge || detail?.year) && (
                <p className="watch-top-meta">
                  {episodeBadge && <span className="watch-top-badge">{episodeBadge}</span>}
                  {detail?.year && <span className="watch-top-year">{detail.year}</span>}
                </p>
              )}
            </div>

            <ServerChips
              mediaRef={mediaRef}
              activeId={currentOption?.provider.id}
              onSelect={onSelectServer}
            />
          </div>

          {showWatchdog && (
            <div className="watchdog-bar" role="status">
              <span className="watchdog-beacon" aria-hidden="true">
                <span className="watchdog-beacon-core" />
              </span>
              <div className="watchdog-copy">
                <span className="watchdog-kicker">Stream not starting?</span>
                <span className="watchdog-text">
                  {watchdogSoft ? (
                    <>
                      Press play if the player is waiting; on a slow connection
                      lower the quality in the player&rsquo;s settings menu.
                    </>
                  ) : (
                    fallbackNotice ?? (
                      <>
                        {currentOption
                          ? `${currentOption.provider.name} is taking a while. `
                          : ""}
                        If the player is waiting, press play. On a slow connection,
                        drop the quality in the player&rsquo;s own settings menu.
                        Otherwise try another server — you&rsquo;ll stay on this
                        episode.
                      </>
                    )
                  )}
                </span>
              </div>
              <div className="watchdog-actions">
                {!watchdogSoft && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary watchdog-switch"
                    onClick={options.length > 1 ? advanceServer : reloadStream}
                    disabled={options.length === 0}
                  >
                    {SwapIcon}
                    {options.length > 1 ? "Switch server" : "Reload stream"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-secondary watchdog-open"
                  onClick={() => {
                    if (url) window.open(url, "_blank", "noopener,noreferrer");
                  }}
                  disabled={!url}
                >
                  Open in new tab
                </button>
                <button
                  type="button"
                  className="icon-btn watchdog-close"
                  onClick={() => setShowWatchdog(false)}
                  aria-label="Dismiss"
                >
                  {CloseIcon}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* The deck: now-playing readout on the left, transport on the right. */}
      <footer className={`watch-bar watch-bar--${type === "tv" ? "tv" : "movie"}`}>
        <div className="watch-now">
          {detail ? (
            <>
              {poster ? (
                <img className="watch-poster" src={poster} alt="" decoding="async" />
              ) : (
                <span className="watch-poster watch-poster--fallback" aria-hidden="true">
                  {detail.title.slice(0, 1)}
                </span>
              )}
              <div className="watch-now-copy">
                <p className="watch-now-kicker">Now playing</p>
                <p className="watch-now-title truncate">{detail.title}</p>
                <div className="watch-now-meta">
                  {detail.year && <span className="watch-meta-year">{detail.year}</span>}
                  {episodeBadge && (
                    <span className="watch-episode-badge">{episodeBadge}</span>
                  )}
                  {currentOption && (
                    <span className="watch-provider">{currentOption.provider.name}</span>
                  )}
                </div>
                {type === "tv" && (
                  <p className="watch-now-sub tiny watch-now-episode">
                    <span className="watch-episode-name truncate">
                      {currentEpisode?.name ?? (seasonDetail ? "Episode" : "Loading episode…")}
                    </span>
                  </p>
                )}
              </div>
            </>
          ) : detailFailed ? (
            <p className="watch-now-sub tiny">
              Title details didn&rsquo;t load — playback still works.
            </p>
          ) : (
            <span className="skeleton skeleton--text watch-now-sk" aria-hidden="true" />
          )}
        </div>

        {type === "tv" ? (
          <div
            className="watch-actions watch-actions--episodes"
            role="group"
            aria-label="Episode controls"
          >
            {previous && (
              <Link
                className="btn btn-secondary watch-episode-btn"
                to={`/watch/tv/${tmdbId}?s=${previous.season}&e=${previous.episode}`}
                aria-label="Previous episode"
              >
                {PreviousIcon}
                <span className="watch-episode-btn__long">Previous episode</span>
                <span className="watch-episode-btn__short">Previous</span>
              </Link>
            )}
            <button
              type="button"
              className="btn btn-secondary watch-episode-btn"
              onClick={reloadStream}
              aria-label="Reload stream"
            >
              {ReloadIcon}
              <span className="watch-episode-btn__long">Reload stream</span>
              <span className="watch-episode-btn__short">Reload</span>
            </button>
            {next && (
              <Link
                className="btn btn-primary watch-episode-btn"
                to={`/watch/tv/${tmdbId}?s=${next.season}&e=${next.episode}`}
                aria-label="Next episode"
              >
                <span className="watch-episode-btn__long">Next episode</span>
                <span className="watch-episode-btn__short">Next</span>
                {NextIcon}
              </Link>
            )}
          </div>
        ) : (
          <div className="watch-source">
            <span className="watch-source-icon" aria-hidden="true">
              {SourceIcon}
            </span>
            <span className="watch-source-copy">
              <span className="watch-source-label">Source</span>
              <span className="watch-source-name">
                {currentOption?.provider.name ?? "No server"}
              </span>
            </span>
          </div>
        )}

        {/* Two persistent, non-fullscreen tools: every season/episode, and a
            one-tap walk to the next server when a cut looks wrong. */}
        <div className="watch-tools">
          {type === "tv" && !isFullscreen && (
            <button
              type="button"
              className="btn btn-secondary watch-tools__btn watch-seasons-trigger"
              onClick={openSeasons}
              aria-haspopup="dialog"
              aria-expanded={seasonsOpen}
              aria-label="Seasons & episodes"
            >
              {EpisodesIcon}
              <span className="watch-tools__label">Seasons &amp; episodes</span>
              <span className="watch-tools__label watch-tools__label--short">Episodes</span>
            </button>
          )}
          <button
            type="button"
            className="btn btn-secondary watch-tools__btn watch-switch"
            onClick={options.length > 1 ? advanceServer : reloadStream}
            aria-label="Wrong cut? Try another server"
          >
            {SwapIcon}
            <span className="watch-tools__label">Wrong cut? Try another server</span>
            <span className="watch-tools__label watch-tools__label--short">
              Try another server
            </span>
          </button>
        </div>
      </footer>

      {seasonsOpen && !isFullscreen && type === "tv" && (
        <Sheet
          title="Seasons & episodes"
          onClose={() => setSeasonsOpen(false)}
          className="watch-sheet"
        >
          <div className="watch-sheet-head">
            <p className="eyebrow watch-sheet-eyebrow">Browse the series</p>
            <h2>Seasons &amp; episodes</h2>
            <p className="watch-sheet-sub">
              {detail?.title ?? "This series"}
              {episodeBadge ? ` · now on ${episodeBadge.replace(" · ", " ")}` : ""}
            </p>
          </div>

          <div className="watch-sheet-seasons" role="group" aria-label="Seasons">
            {seriesSeasons.map((entry) => {
              const active = (panelSeason ?? season) === entry.seasonNumber;
              return (
                <button
                  key={entry.seasonNumber}
                  type="button"
                  className={`watch-season-tile${
                    active ? " watch-season-tile--active" : ""
                  }`}
                  aria-pressed={active}
                  aria-label={entry.name}
                  onClick={() => setPanelSeason(entry.seasonNumber)}
                >
                  <span className="watch-season-tile__num" aria-hidden="true">
                    {entry.seasonNumber === 0 ? "SP" : entry.seasonNumber}
                  </span>
                  <span className="watch-season-tile__name">{entry.name}</span>
                </button>
              );
            })}
          </div>

          {seriesSeasons.length === 0 && (
            <p className="watch-sheet-note">
              {detailFailed
                ? "Season list unavailable — playback still works."
                : detail
                  ? "No seasons listed for this series."
                  : "Loading seasons…"}
            </p>
          )}

          <div
            className="watch-sheet-list"
            data-season={panelDetail?.seasonNumber ?? ""}
            aria-busy={panelLoading || undefined}
          >
            {panelLoading && (
              <>
                <span className="skeleton skeleton--text watch-sheet-sk" aria-hidden="true" />
                <span className="skeleton skeleton--text watch-sheet-sk" aria-hidden="true" />
                <span className="skeleton skeleton--text watch-sheet-sk" aria-hidden="true" />
              </>
            )}

            {!panelLoading && panelError && (
              <p className="watch-sheet-note" role="alert">
                {panelError}
              </p>
            )}

            {!panelLoading && !panelError && panelDetail?.episodes.length === 0 && (
              <p className="watch-sheet-note">No episodes listed for this season.</p>
            )}

            {!panelLoading &&
              !panelError &&
              panelDetail?.episodes.map((ep) => {
                const current =
                  panelDetail.seasonNumber === season && ep.episodeNumber === episode;
                const runtime = shortRuntime(ep.runtime);
                const air = shortDate(ep.airDate);
                return (
                  <button
                    key={ep.episodeNumber}
                    type="button"
                    className={`watch-sheet-ep${
                      current ? " watch-sheet-ep--current" : ""
                    }`}
                    aria-current={current ? "true" : undefined}
                    aria-label={`Season ${panelDetail.seasonNumber} episode ${
                      ep.episodeNumber
                    }${ep.name ? ` — ${ep.name}` : ""}`}
                    onClick={() => goToEpisode(panelDetail.seasonNumber, ep.episodeNumber)}
                  >
                    <span className="watch-sheet-ep__num" aria-hidden="true">
                      {String(ep.episodeNumber).padStart(2, "0")}
                    </span>
                    <span className="watch-sheet-ep__copy">
                      <span className="watch-sheet-ep__title">
                        {ep.name || `Episode ${ep.episodeNumber}`}
                      </span>
                      <span className="watch-sheet-ep__meta">
                        <span>{`E${ep.episodeNumber}`}</span>
                        {runtime && <span>{runtime}</span>}
                        {air && <span>{air}</span>}
                        {current && <span className="watch-sheet-ep__now">Now playing</span>}
                      </span>
                    </span>
                    <span className="watch-sheet-ep__go" aria-hidden="true">
                      {ChevronRightIcon}
                    </span>
                  </button>
                );
              })}
          </div>
        </Sheet>
      )}
    </div>
  );
}
