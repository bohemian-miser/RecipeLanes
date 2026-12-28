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

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERRUPTED_GENERATION_MESSAGE,
  PENDING_GENERATION_KEY,
  PENDING_GENERATION_TTL_MS,
  classifyGenerationFailure,
  clearPendingGeneration,
  generationFailureMessage,
  markGenerationStarted,
  takeInterruptedGeneration,
  watchBackgrounded,
  type GenerationMarkerStorage,
  type VisibilitySource,
} from '../lib/recipe-lanes/generation-interruption';

// Minimal in-memory Storage stand-in, as in draft-persistence.test.ts.
function makeStorage(): GenerationMarkerStorage & { dump(): Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
    dump: () => Object.fromEntries(map),
  };
}

/** Fake `document` whose visibility we drive by hand. */
function makeVisibility(initial: 'visible' | 'hidden' = 'visible') {
  const listeners = new Set<() => void>();
  const source = {
    visibilityState: initial as string,
    addEventListener: (_t: 'visibilitychange', cb: () => void) => void listeners.add(cb),
    removeEventListener: (_t: 'visibilitychange', cb: () => void) => void listeners.delete(cb),
  };
  return {
    source: source as VisibilitySource,
    listenerCount: () => listeners.size,
    go(state: 'visible' | 'hidden') {
      source.visibilityState = state;
      for (const cb of [...listeners]) cb();
    },
  };
}

describe('classifying a failed generation (issue #350)', () => {
  it('treats browser transport wording as an interruption', () => {
    // Chrome / Firefox / Safari each word a dead fetch differently.
    for (const message of [
      'Failed to fetch',
      'NetworkError when attempting to fetch resource.',
      'Load failed',
      'The network connection was lost.',
      'net::ERR_INTERNET_DISCONNECTED',
    ]) {
      assert.equal(
        classifyGenerationFailure(new TypeError(message)),
        'interrupted',
        `expected "${message}" to read as interrupted`,
      );
    }
  });

  it('treats a torn-down request (by error name) as an interruption', () => {
    const aborted = new Error('signal is aborted without reason');
    aborted.name = 'AbortError';
    assert.equal(classifyGenerationFailure(aborted), 'interrupted');
  });

  it('treats a server-reported error as a real failure', () => {
    // The actions catch their own errors and resolve with { error }, which the
    // page rethrows — so these must keep showing the server's own reason.
    assert.equal(classifyGenerationFailure(new Error('Failed to parse recipe structure.')), 'failed');
    assert.equal(classifyGenerationFailure(new Error('Recipe text is too long (12000/8000 characters).')), 'failed');
  });

  it('reads any rejection as an interruption once the tab was backgrounded', () => {
    // A server-side failure comes back as { error }, never as a rejection, so
    // a rejection on a tab that went hidden is the suspended-request case
    // whatever the message says.
    assert.equal(
      classifyGenerationFailure(new Error('Failed to parse recipe structure.'), { backgrounded: true }),
      'interrupted',
    );
  });

  it('survives junk in place of an Error', () => {
    assert.equal(classifyGenerationFailure(undefined), 'failed');
    assert.equal(classifyGenerationFailure(null), 'failed');
    assert.equal(classifyGenerationFailure('Failed to fetch'), 'interrupted');
    assert.equal(classifyGenerationFailure({}), 'failed');
  });
});

describe('the message shown to the user', () => {
  it('explains an interruption instead of echoing "Failed to fetch"', () => {
    assert.equal(generationFailureMessage(new TypeError('Failed to fetch')), INTERRUPTED_GENERATION_MESSAGE);
  });

  it('keeps the server reason for a real failure', () => {
    assert.equal(
      generationFailureMessage(new Error('Recipe text is too long.')),
      'Recipe text is too long.',
    );
  });

  it('falls back to a generic reason when there is no message', () => {
    assert.equal(generationFailureMessage({}), 'Failed to process recipe.');
  });
});

describe('the pending-generation marker', () => {
  let storage: ReturnType<typeof makeStorage>;
  beforeEach(() => { storage = makeStorage(); });

  it('reports a generation whose page was torn down mid-request', () => {
    const startedAt = 1_000_000;
    markGenerationStarted(storage, startedAt, 'text');
    // The tab was discarded: the handler's finally never ran. Next mount:
    const pending = takeInterruptedGeneration(storage, startedAt + 90_000);
    assert.deepEqual(pending, { startedAt, kind: 'text' });
  });

  it('reports nothing once the request came back', () => {
    markGenerationStarted(storage, 1_000_000, 'photo');
    clearPendingGeneration(storage);
    assert.deepEqual(storage.dump(), {});
    assert.equal(takeInterruptedGeneration(storage, 1_060_000), null);
  });

  it('remembers which flow was in flight', () => {
    markGenerationStarted(storage, 500, 'photo');
    assert.equal(takeInterruptedGeneration(storage, 1_000)?.kind, 'photo');
  });

  it('shows the notice only once', () => {
    markGenerationStarted(storage, 1_000_000, 'text');
    assert.notEqual(takeInterruptedGeneration(storage, 1_000_100), null);
    assert.equal(takeInterruptedGeneration(storage, 1_000_200), null);
    assert.deepEqual(storage.dump(), {});
  });

  it('drops a marker older than the reporting window', () => {
    const startedAt = 1_000_000;
    markGenerationStarted(storage, startedAt, 'text');
    assert.equal(takeInterruptedGeneration(storage, startedAt + PENDING_GENERATION_TTL_MS + 1), null);
    assert.deepEqual(storage.dump(), {}, 'a stale marker must not be left behind');
  });

  it('keeps a marker right at the edge of the window', () => {
    const startedAt = 1_000_000;
    markGenerationStarted(storage, startedAt, 'text');
    assert.notEqual(takeInterruptedGeneration(storage, startedAt + PENDING_GENERATION_TTL_MS), null);
  });

  it('drops a marker stamped in the future (clock change)', () => {
    markGenerationStarted(storage, 2_000_000, 'text');
    assert.equal(takeInterruptedGeneration(storage, 1_000_000), null);
  });

  it('drops malformed or foreign marker values without throwing', () => {
    for (const raw of ['not json', '"a string"', 'null', '{}', '{"startedAt":"soon"}', '[1,2]']) {
      storage.setItem(PENDING_GENERATION_KEY, raw);
      assert.equal(takeInterruptedGeneration(storage, 1_000_000), null, `raw: ${raw}`);
      assert.deepEqual(storage.dump(), {}, `raw: ${raw}`);
    }
  });

  it('reports nothing on an ordinary mount', () => {
    assert.equal(takeInterruptedGeneration(storage, 1_000_000), null);
  });
});

describe('watching for a backgrounded tab', () => {
  it('stays false while the page is visible throughout', () => {
    const vis = makeVisibility('visible');
    const watcher = watchBackgrounded(vis.source);
    assert.equal(watcher.wasBackgrounded(), false);
    watcher.stop();
  });

  it('latches true when the page is hidden mid-request', () => {
    const vis = makeVisibility('visible');
    const watcher = watchBackgrounded(vis.source);
    vis.go('hidden');
    vis.go('visible'); // user came back; the request is already dead
    assert.equal(watcher.wasBackgrounded(), true);
    watcher.stop();
  });

  it('starts true when the submit raced the app going to the background', () => {
    const vis = makeVisibility('hidden');
    const watcher = watchBackgrounded(vis.source);
    assert.equal(watcher.wasBackgrounded(), true);
    watcher.stop();
  });

  it('detaches its listener on stop, idempotently', () => {
    const vis = makeVisibility('visible');
    const watcher = watchBackgrounded(vis.source);
    assert.equal(vis.listenerCount(), 1);
    watcher.stop();
    watcher.stop();
    assert.equal(vis.listenerCount(), 0);
    // Backgrounding after the request finished must not be attributed to it.
    vis.go('hidden');
    assert.equal(watcher.wasBackgrounded(), false);
  });
});
