/*
 * Copyright (C) 2026 Bohemian Miser <https://substack.com/@bohemianmiser>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

/**
 * Backgrounded-tab generation handling (issue #350).
 *
 * Recipe creation runs entirely inside ONE long server-action request
 * (`createVisualRecipeAction` / `createVisualRecipeFromImageAction`): the LLM
 * parse, the icon pre-population and the Firestore save all happen before the
 * single response comes back. A mobile browser that suspends or discards a
 * backgrounded tab kills that request, which showed up two ways:
 *
 *  1. The request promise rejects with a raw transport error, and the page
 *     rendered its message verbatim ("Failed to fetch") — telling the user
 *     nothing about what happened or what to do.
 *  2. The tab is discarded outright, so the handler's `catch` never runs. On
 *     return the page remounts with no trace of the generation at all.
 *
 * Server-side errors do NOT reject: both actions catch and return
 * `{ error }`, so a rejection is specifically a dead connection. That lets us
 * separate "the server said no" (show its reason) from "the tab was paused"
 * (explain it, and warn that the recipe may have saved anyway — the server
 * very likely finished and wrote `recipes/{id}` with nobody listening).
 *
 * Case 2 needs a breadcrumb that outlives the page: a pending-generation
 * marker is written to localStorage before the request and cleared in the
 * handler's `finally`, so a marker that is still there on the next mount means
 * the page was torn down mid-generation.
 *
 * Everything here is pure over minimal Storage / EventTarget interfaces (the
 * draft-persistence.ts convention) so it unit-tests without a browser.
 */

/** Minimal subset of the Web Storage API these helpers need. */
export interface GenerationMarkerStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** localStorage key holding the in-flight generation marker. */
export const PENDING_GENERATION_KEY = 'pending_generation';

/**
 * How long a marker is worth reporting. Past this it is stale junk (the tab
 * sat closed for a day), so it is dropped silently rather than greeting the
 * user with an explanation of something they no longer remember.
 */
export const PENDING_GENERATION_TTL_MS = 30 * 60 * 1000;

/** Which flow was in flight — the text box or the photo picker. */
export type GenerationInputKind = 'text' | 'photo';

export interface PendingGeneration {
  startedAt: number;
  kind: GenerationInputKind;
}

/**
 * 'interrupted' — the connection died (paused/discarded tab, lost network).
 * The server probably finished; we just stopped listening.
 * 'failed' — the server answered, and the answer was an error.
 */
export type GenerationFailureKind = 'interrupted' | 'failed';

/** Shown for every 'interrupted' outcome, in-flight or found on remount. */
export const INTERRUPTED_GENERATION_MESSAGE =
  'Generation was interrupted — your browser paused or disconnected this tab while the recipe was still being built. '
  + 'It may have finished saving, so check your recipes before running it again. '
  + 'Your text is still here, so you can submit it again.';

/**
 * Transport-failure fingerprints. Browsers disagree on the wording of "the
 * fetch died": Chrome says "Failed to fetch", Firefox "NetworkError when
 * attempting to fetch resource", Safari "Load failed" / "The network
 * connection was lost".
 */
const TRANSPORT_MESSAGE = /failed to fetch|networkerror|network error|network connection|load failed|connection (?:was )?(?:lost|closed|reset)|err_network|err_internet_disconnected|err_connection/i;

/** Error names browsers use when a request is torn down rather than answered. */
const TRANSPORT_NAMES = new Set(['AbortError', 'NetworkError', 'TimeoutError']);

function errorName(error: unknown): string {
  return typeof error === 'object' && error !== null && typeof (error as { name?: unknown }).name === 'string'
    ? (error as { name: string }).name
    : '';
}

function errorMessage(error: unknown): string {
  if (typeof error === 'string') return error;
  return typeof error === 'object' && error !== null && typeof (error as { message?: unknown }).message === 'string'
    ? (error as { message: string }).message
    : '';
}

/**
 * Decide whether a thrown generation error was a dead connection or a real
 * server answer.
 *
 * `backgrounded` is the decisive signal: if the tab went hidden at any point
 * during the request then a rejection is an interruption whatever it says,
 * because a server-side failure would have come back as `{ error }` instead of
 * rejecting. Without it we fall back to matching the browser's transport
 * wording.
 */
export function classifyGenerationFailure(
  error: unknown,
  opts?: { backgrounded?: boolean },
): GenerationFailureKind {
  if (opts?.backgrounded) return 'interrupted';
  if (TRANSPORT_NAMES.has(errorName(error))) return 'interrupted';
  return TRANSPORT_MESSAGE.test(errorMessage(error)) ? 'interrupted' : 'failed';
}

/**
 * The message to show the user: our explanation for an interruption, the
 * server's own reason for a genuine failure.
 */
export function generationFailureMessage(
  error: unknown,
  opts?: { backgrounded?: boolean },
): string {
  if (classifyGenerationFailure(error, opts) === 'interrupted') {
    return INTERRUPTED_GENERATION_MESSAGE;
  }
  return errorMessage(error) || 'Failed to process recipe.';
}

/** Record that a generation request is in flight (call just before awaiting). */
export function markGenerationStarted(
  storage: GenerationMarkerStorage,
  startedAt: number,
  kind: GenerationInputKind,
): void {
  const marker: PendingGeneration = { startedAt, kind };
  storage.setItem(PENDING_GENERATION_KEY, JSON.stringify(marker));
}

/** Drop the marker — the request came back, however it came back. */
export function clearPendingGeneration(storage: GenerationMarkerStorage): void {
  storage.removeItem(PENDING_GENERATION_KEY);
}

/**
 * Read-and-clear the marker on mount. A marker still present means the page
 * was torn down mid-generation, so the caller should surface
 * INTERRUPTED_GENERATION_MESSAGE. Always clears, so the notice shows once;
 * returns null for a missing, malformed or expired marker.
 */
export function takeInterruptedGeneration(
  storage: GenerationMarkerStorage,
  now: number,
): PendingGeneration | null {
  const raw = storage.getItem(PENDING_GENERATION_KEY);
  if (!raw) return null;
  storage.removeItem(PENDING_GENERATION_KEY);

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const { startedAt, kind } = parsed as { startedAt?: unknown; kind?: unknown };
  if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return null;
  // Clock changes can put startedAt in the future; treat anything outside the
  // window in either direction as untrustworthy rather than reporting it.
  if (now - startedAt > PENDING_GENERATION_TTL_MS || startedAt > now) return null;

  return { startedAt, kind: kind === 'photo' ? 'photo' : 'text' };
}

/** The slice of `document` the visibility watcher touches. */
export interface VisibilitySource {
  readonly visibilityState?: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

export interface BackgroundWatcher {
  /** True if the page was hidden when the watch began or at any point since. */
  wasBackgrounded(): boolean;
  /** Detach the listener. Safe to call more than once. */
  stop(): void;
}

/**
 * Watch for the page being backgrounded while a request is in flight. Starts
 * already-true when the watch begins on a hidden page (a submit that raced the
 * app going into the background).
 */
export function watchBackgrounded(source: VisibilitySource): BackgroundWatcher {
  let backgrounded = source.visibilityState === 'hidden';
  let stopped = false;
  const listener = () => {
    if (source.visibilityState === 'hidden') backgrounded = true;
  };
  source.addEventListener('visibilitychange', listener);
  return {
    wasBackgrounded: () => backgrounded,
    stop: () => {
      if (stopped) return;
      stopped = true;
      source.removeEventListener('visibilitychange', listener);
    },
  };
}
