import { describe, it, expect, vitest } from 'vitest';
import BackendConnector from '../../../src/BackendConnector.js';
import Interpolator from '../../../src/Interpolator.js';
import ResourceStore from '../../../src/ResourceStore.js';

const makeConnector = (backend, options = {}) =>
  new BackendConnector(backend, new ResourceStore(), { interpolator: new Interpolator() }, options);

// a backend whose reads are answered by hand through the `calls` list
const controlledBackend = () => {
  const calls = [];
  return {
    calls,
    answer: (index, ...args) => calls[index].callback(...args),
    backend: {
      type: 'backend',
      callbackApi: true,
      read(lng, ns, callback) {
        calls.push({ name: `${lng}|${ns}`, callback });
      },
    },
  };
};

describe('BackendConnector atomic snapshot lifecycle', () => {
  it('keeps every bundle of a batch invisible until the whole batch settles, then publishes once', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    const commits = [];
    const origCommit = connector.store.commitBundles.bind(connector.store);
    connector.store.commitBundles = (bundles) => {
      commits.push(bundles.map((b) => `${b.lng}|${b.ns}`).sort());
      return origCommit(bundles);
    };

    const done = vitest.fn();
    connector.load(['en'], ['a', 'b', 'c'], done);
    const idx = Object.fromEntries(calls.map((c, i) => [c.name, i]));

    // two of three answers in: nothing may be visible and the callback has not run
    answer(idx['en|a'], null, { k: 'a' });
    answer(idx['en|b'], null, { k: 'b' });
    expect(connector.store.hasResourceBundle('en', 'a')).toBe(false);
    expect(connector.store.hasResourceBundle('en', 'b')).toBe(false);
    expect(done).not.toHaveBeenCalled();
    expect(commits).toEqual([]);

    // the last answer settles the queue: one commit with the complete batch
    answer(idx['en|c'], null, { k: 'c' });
    expect(done).toHaveBeenCalledTimes(1);
    expect(commits).toEqual([['en|a', 'en|b', 'en|c']]);
    expect(connector.store.getResourceBundle('en', 'a')).toEqual({ k: 'a' });
    expect(connector.store.getResourceBundle('en', 'c')).toEqual({ k: 'c' });
  });

  it('a failed read leaves the previous bundle in place and still publishes the successful reads', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);

    // seed an existing snapshot for the bundle that will fail to reload
    connector.store.addResourceBundle('en', 'keep', { old: 'translation' });

    const done = vitest.fn();
    connector.reload(['en'], ['keep', 'fresh'], done);
    const idx = Object.fromEntries(calls.map((c, i) => [c.name, i]));

    answer(idx['en|keep'], new Error('down'), false);
    answer(idx['en|fresh'], null, { new: 'translation' });

    expect(done).toHaveBeenCalledTimes(1);
    // the failed reload keeps the old bundle; nothing partial replaced it
    expect(connector.store.getResourceBundle('en', 'keep')).toEqual({ old: 'translation' });
    // the successful read of the same batch is still visible
    expect(connector.store.getResourceBundle('en', 'fresh')).toEqual({ new: 'translation' });
    expect(connector.state['en|keep']).toBe(-1);
  });

  it('a reload replaces the bundle atomically and never leaves it half deleted', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    connector.store.addResourceBundle('en', 'translation', {
      removedUpstream: 'old',
      changed: 'old',
    });

    let reloadErr;
    connector.reload(['en'], ['translation'], (err) => {
      reloadErr = err;
    });

    // while the reload read is in flight, the old bundle stays fully readable
    expect(connector.store.getResource('en', 'translation', 'removedUpstream')).to.equal('old');

    answer(
      calls.findIndex((c) => c.name === 'en|translation'),
      null,
      {
        changed: 'new',
        added: 'new',
      },
    );

    expect(reloadErr).toBeUndefined();
    // replace semantics: the removed key is gone, the new complete bundle is the only snapshot
    expect(connector.store.getResourceBundle('en', 'translation')).toEqual({
      changed: 'new',
      added: 'new',
    });
  });

  it('a failed reload keeps the complete old bundle instead of a partial one', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    connector.store.addResourceBundle('en', 'translation', { onlyInOld: 'value' });

    const done = vitest.fn();
    connector.reload(['en'], ['translation'], done);
    answer(
      calls.findIndex((c) => c.name === 'en|translation'),
      new Error('network'),
      false,
    );

    expect(done).toHaveBeenCalledTimes(1);
    // the old translation is intact and fully readable - no deletion happened before the failure
    expect(connector.store.getResourceBundle('en', 'translation')).toEqual({ onlyInOld: 'value' });
  });

  it('drops an out-of-order answer from a read a reload superseded', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    connector.store.addResourceBundle('en', 'translation', { v: 'v1' });

    // first generation: a slow read
    connector.reload(['en'], ['translation'], () => {});
    const firstIndex = calls.findIndex((c) => c.name === 'en|translation');

    // a second reload supersedes it and answers first
    connector.reload(['en'], ['translation'], () => {});
    expect(calls.length).toBe(2);
    const secondIndex = calls.length - 1;
    answer(secondIndex, null, { v: 'v2' });
    expect(connector.store.getResourceBundle('en', 'translation')).toEqual({ v: 'v2' });

    // the stale answer from the first read arrives late and must not overwrite the new snapshot
    answer(firstIndex, null, { v: 'stale' });
    expect(connector.store.getResourceBundle('en', 'translation')).toEqual({ v: 'v2' });
    // nor touch the state the successful second read set
    expect(connector.state['en|translation']).toBe(2);
  });

  it('ignores an answer that arrives after every waiting queue already settled', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    const loadedEvents = [];
    connector.on('loaded', (payload) => loadedEvents.push(payload));

    connector.load(['en'], ['a'], () => {});
    const index = calls.findIndex((c) => c.name === 'en|a');
    answer(index, null, { k: 'a' });
    expect(connector.queue).toHaveLength(0);
    loadedEvents.length = 0;

    // a duplicated, late answer has no queue left and must not emit loaded nor change the state
    answer(index, null, { k: 'duplicate' });
    expect(loadedEvents).toEqual([]);
    expect(connector.state['en|a']).toBe(2);
    expect(connector.store.getResourceBundle('en', 'a')).toEqual({ k: 'a' });
  });

  it('cancelLoading discards staged data and never publishes a half snapshot', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);

    const done = vitest.fn();
    connector.load(['en'], ['a', 'b'], done);
    const idx = Object.fromEntries(calls.map((c, i) => [c.name, i]));

    answer(idx['en|a'], null, { k: 'a' });
    expect(connector.store.hasResourceBundle('en', 'a')).toBe(false);

    connector.cancelLoading(['en|b']);

    // the cancelled queue settled with an AbortError; its staged bundle 'a' is discarded
    expect(done).toHaveBeenCalledTimes(1);
    const err = done.mock.calls[0][0];
    expect(Array.isArray(err)).toBe(true);
    expect(err[0].name).toBe('AbortError');
    expect(connector.store.hasResourceBundle('en', 'a')).toBe(false);
    expect(connector.queue).toHaveLength(0);

    // the late answer of the cancelled read is ignored: it belongs to a dead attempt
    answer(idx['en|b'], null, { k: 'b' });
    expect(connector.store.hasResourceBundle('en', 'b')).toBe(false);
    expect(connector.store.hasResourceBundle('en', 'a')).toBe(false);
  });

  it('a later load after a cancellation reads the bundle again and commits it', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);

    connector.load(['en'], ['a'], () => {});
    const firstIndex = calls.findIndex((c) => c.name === 'en|a');
    connector.cancelLoading(['en|a']);
    expect(connector.state['en|a']).toBe(0);

    const done = vitest.fn();
    connector.load(['en'], ['a'], done);
    const secondIndex = calls.findIndex((c, i) => i > firstIndex && c.name === 'en|a');
    answer(secondIndex, null, { k: 'a' });

    expect(done).toHaveBeenCalledTimes(1);
    expect(connector.store.getResourceBundle('en', 'a')).toEqual({ k: 'a' });
    expect(connector.state['en|a']).toBe(2);
  });

  it('consolidates two loads sharing a read without diverging content', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);
    const commits = [];
    const origCommit = connector.store.commitBundles.bind(connector.store);
    connector.store.commitBundles = (bundles) => {
      commits.push(bundles.map((b) => `${b.lng}|${b.ns}`).sort());
      return origCommit(bundles);
    };

    const first = vitest.fn();
    const second = vitest.fn();
    connector.load(['en'], ['shared'], first);
    connector.load(['en'], ['shared', 'other'], second);

    const sharedIndex = calls.findIndex((c) => c.name === 'en|shared');
    answer(sharedIndex, null, { k: 'shared' });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();

    const otherIndex = calls.findIndex((c) => c.name === 'en|other');
    answer(otherIndex, null, { k: 'other' });
    expect(second).toHaveBeenCalledTimes(1);
    // the shared answer is staged into both queues; the second commit rewrites the same shared data
    // idempotently together with 'other' - the content never diverges
    expect(commits).toEqual([['en|shared'], ['en|other', 'en|shared']]);
    expect(connector.store.getResourceBundle('en', 'shared')).toEqual({ k: 'shared' });
    expect(connector.store.getResourceBundle('en', 'other')).toEqual({ k: 'other' });
  });

  it('cancelling a name settles every queue waiting on it with an AbortError', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);

    const cancelled = vitest.fn();
    const survivor = vitest.fn();
    // the first queue waits on 'shared' only; the second waits on 'shared' and an independent 'other'
    connector.load(['en'], ['shared'], cancelled);
    connector.load(['en'], ['shared', 'other'], survivor);

    // cancelling the shared read settles both queues: neither can complete without that bundle
    connector.cancelLoading(['en|shared']);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(cancelled.mock.calls[0][0][0].name).toBe('AbortError');
    expect(survivor).toHaveBeenCalledTimes(1);
    expect(survivor.mock.calls[0][0][0].name).toBe('AbortError');

    // the late answers settle no queue and publish nothing
    calls.forEach((c) => answer(calls.indexOf(c), null, { k: 'late' }));
    expect(connector.store.hasResourceBundle('en', 'shared')).toBe(false);
    expect(connector.store.hasResourceBundle('en', 'other')).toBe(false);
  });

  it('cancelling one independent load leaves a separate load untouched', () => {
    const { backend, calls, answer } = controlledBackend();
    const connector = makeConnector(backend);

    const cancelled = vitest.fn();
    const survivor = vitest.fn();
    connector.load(['en'], ['a'], cancelled);
    connector.load(['en'], ['b'], survivor);

    connector.cancelLoading(['en|a']);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(cancelled.mock.calls[0][0][0].name).toBe('AbortError');
    expect(survivor).not.toHaveBeenCalled();

    // the independent read still completes and publishes its snapshot
    const bIndex = calls.findIndex((c) => c.name === 'en|b');
    answer(bIndex, null, { k: 'b' });
    expect(survivor).toHaveBeenCalledTimes(1);
    expect(survivor.mock.calls[0][0]).toBeUndefined();
    expect(connector.store.getResourceBundle('en', 'b')).toEqual({ k: 'b' });
    expect(connector.store.hasResourceBundle('en', 'a')).toBe(false);
  });
});
