import { PLAYABLE_PROVIDER_IDS } from "./providers";

/**
 * Device-local provider health. This is the memory that survives titles: a
 * phone whose network resets one provider should stop offering that provider
 * first on every new title, not just the title it failed on.
 *
 * Two keys, both best-effort (private mode / disabled storage must never break
 * playback):
 *  - `lighthook.deviceProvider.v1`: this device's last-known-good provider id.
 *  - `lighthook.providerFail.v1`: JSON map of provider id -> epoch ms of the
 *    last failure. Entries older than 24h are ignored and pruned on write.
 */
const DEVICE_DEFAULT_KEY = "lighthook.deviceProvider.v1";
const FAILURE_KEY = "lighthook.providerFail.v1";

/** A provider that failed this recently is avoided when choosing a new stream. */
export const PROVIDER_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** This device's last-known-good provider, or null when nothing is stored. */
export function readDeviceDefault(): string | null {
  try {
    const saved = window.localStorage.getItem(DEVICE_DEFAULT_KEY);
    return saved && saved.trim() ? saved.trim() : null;
  } catch {
    return null;
  }
}

/** Records a provider as this device's last-known-good default. */
export function writeDeviceDefault(id: string): void {
  try {
    window.localStorage.setItem(DEVICE_DEFAULT_KEY, id);
  } catch {
    // Private mode: playback still works, the device just forgets the vote.
  }
}

/** Failure timestamps, already shape-checked. Never throws. */
export function readFailedProviders(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(FAILURE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Records a failure now and drops entries older than the window so the map
 * cannot grow forever.
 */
export function markProviderFailed(id: string): void {
  try {
    const now = Date.now();
    const pruned: Record<string, number> = {};
    for (const [key, timestamp] of Object.entries(readFailedProviders())) {
      if (now - timestamp < PROVIDER_FAILURE_WINDOW_MS) pruned[key] = timestamp;
    }
    pruned[id] = now;
    window.localStorage.setItem(FAILURE_KEY, JSON.stringify(pruned));
  } catch {
    // Private mode: no device health memory, but nothing is blocked.
  }
}

/** True when `id` failed within the last 24 hours. */
export function isRecentlyFailed(id: string, now: number = Date.now()): boolean {
  const timestamp = readFailedProviders()[id];
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) return false;
  return now - timestamp < PROVIDER_FAILURE_WINDOW_MS;
}

export interface InitialProviderResolution {
  id: string | null;
  /** Set when `requested` was skipped because it recently failed on this device. */
  downgradedFrom: string | null;
}

/**
 * Resolves the provider for a fresh playback session.
 *
 * Resolution order:
 *  1. `requested` is defined and not recently failed -> use it (the caller's
 *     existing availability/preferredUrl fallback still applies).
 *  2. `requested` recently failed -> the device default, when it is one of the
 *     options and has not itself recently failed.
 *  3. Otherwise the first option in PLAYABLE_PROVIDER_IDS that has not
 *     recently failed (never a hidden/dead-only provider).
 *  4. Otherwise fall back to `requested` so a failure map can never deadlock
 *     playback.
 *  5. `requested` is undefined -> return null (the caller keeps using the
 *     first option), unless that first option recently failed and a playable
 *     alternative exists.
 */
export function resolveInitialProviderId(
  requested: string | undefined,
  options: { id: string }[],
  now: number = Date.now(),
): InitialProviderResolution {
  if (!requested) {
    const first = options[0];
    if (!first) return { id: null, downgradedFrom: null };
    if (!isRecentlyFailed(first.id, now)) return { id: null, downgradedFrom: null };

    const alternative = options.find(
      (option) =>
        PLAYABLE_PROVIDER_IDS.has(option.id) && !isRecentlyFailed(option.id, now),
    );
    return alternative
      ? { id: alternative.id, downgradedFrom: first.id }
      : { id: null, downgradedFrom: null };
  }

  if (!isRecentlyFailed(requested, now)) {
    return { id: requested, downgradedFrom: null };
  }

  const deviceDefault = readDeviceDefault();
  if (
    deviceDefault &&
    options.some((option) => option.id === deviceDefault) &&
    !isRecentlyFailed(deviceDefault, now)
  ) {
    return { id: deviceDefault, downgradedFrom: requested };
  }

  const playable = options.find(
    (option) => PLAYABLE_PROVIDER_IDS.has(option.id) && !isRecentlyFailed(option.id, now),
  );
  if (playable) return { id: playable.id, downgradedFrom: requested };

  // Do not deadlock: honour the request when nothing else is left.
  return { id: requested, downgradedFrom: null };
}
