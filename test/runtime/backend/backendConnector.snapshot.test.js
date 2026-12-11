import { describe, it, expect, vitest } from 'vitest';
import BackendConnector from '../../../src/BackendConnector.js';
import Interpolator from '../../../src/Interpolator.js';
import ResourceStore from '../../../src/ResourceStore.js';

const makeConnector = (backend) =>
  new BackendConnector(
    { type: 'backend', callbackApi: true, ...backend },
    new ResourceStore(),
    { interpolator: new Interpolator() },
    {},
  );

describe('BackendConnector atomic language snapshots', () => {
  it('commits all namespaces of one language in a single snapshot before the callback runs', () => {
    const finishes = [];
    const connector = makeConnector({
      read(lng, ns, callback) {
        finishes.push(callback);
      },
    });
    const callback = vitest.fn(() => {
      // both bundles must already be visible when the load callback runs
      expect(connector.store.getResourceBundle('en', 'ns1')).toEqual({ k: 'v1' });
      expect(connector.store.getResourceBundle('en', 'ns2')).toEqual({ k: 'v2' });
    });

    connector.load(['en'], ['ns1', 'ns2'], callback);
    expect(connector.store.getResourceBundle('en', 'ns1')).toBeUndefined(); // nothing half-published

    finishes[0](null, { k: 'v1' });
    expect(connector.store.getResourceBundle('en', 'ns1')).toBeUndefined(); // still staging
    finishes[1](null, { k: 'v2' });

    expect(callback).toHaveBeenCalledTimes(1);
    expect(connector.queue).toHaveLength(0);
  });

  it('keeps the previous complete snapshot when part of a reload fails', () => {
    const reads = [];
    const connector = makeConnector({
      read(lng, ns, callback) {
        reads.push({ lng, ns, callback });
      },
    });

    // initial load: both namespaces arrive
    connector.load(['en'], ['ns1', 'ns2'], () => {});
    const first = reads.splice(0);
    first[0].callback(null, { k: 'old1' });
    first[1].callback(null, { k: 'old2' });
    expect(connector.store.getResource('en', 'ns1', 'k')).toBe('old1');

    const snapshotBefore = connector.store.getSnapshot();

    // reload: ns1 succeeds, ns2 fails - the failed one keeps its old bundle, the store never goes partial
    let reloadError;
    connector.reload(['en'], ['ns1', 'ns2'], (err) => {
      reloadError = err;
    });
    const second = reads.splice(0);
    second[0].callback(null, { k: 'new1' });
    second[1].callback(new Error('down'), false);

    expect(reloadError).toBeDefined();
    expect(connector.store.getResource('en', 'ns1', 'k')).toBe('new1');
    expect(connector.store.getResource('en', 'ns2', 'k')).toBe('old2');
    // the old snapshot stays an internally consistent language pack
    expect(snapshotBefore.en.ns1).toEqual({ k: 'old1' });
    expect(snapshotBefore.en.ns2).toEqual({ k: 'old2' });
  });

  it('fences off an out-of-order answer when a cancelled switch re-requests the same bundle', () => {
    const reads = [];
    const connector = makeConnector({
      read(lng, ns, callback) {
        reads.push({ lng, ns, callback });
      },
    });

    // the de read goes pending
    let deDone = 0;
    connector.load(['de'], ['translation'], () => {
      deDone += 1;
    });
    const firstDe = reads.find((r) => r.lng === 'de');

    // the switch is cancelled and de is requested again with reload while the first read is in flight:
    // a fresh read takes over ownership of the bundle
    connector.reload(['de'], ['translation'], () => {
      deDone += 1;
    });
    const secondDe = reads.filter((r) => r.lng === 'de')[1];

    // answers arrive out of order: the superseded first read answers last
    secondDe.callback(null, { greeting: 'bonjour-deux' });
    firstDe.callback(null, { greeting: 'hallo-un' });

    expect(deDone).toBe(2); // both waiters are still released
    expect(connector.store.getResource('de', 'translation', 'greeting')).toBe('bonjour-deux');
    expect(connector.state['de|translation']).toBe(2);
  });

  it('a reload taking over a bundle discards the stale in-flight answer', () => {
    const reads = [];
    const connector = makeConnector({
      read(lng, ns, callback) {
        reads.push(callback);
      },
    });

    const firstCallback = vitest.fn();
    const reloadCallback = vitest.fn();
    connector.load(['en'], ['translation'], firstCallback);
    const firstRead = reads[0];

    // reload starts a fresh read before the first answered
    connector.reload(['en'], ['translation'], reloadCallback);
    const secondRead = reads[1];

    firstRead(null, { k: 'stale' }); // late answer of the superseded read
    // the first load's own read still completes its request exactly once
    expect(firstCallback).toHaveBeenCalledTimes(1);
    expect(reloadCallback).not.toHaveBeenCalled();

    secondRead(null, { k: 'fresh' });

    expect(reloadCallback).toHaveBeenCalledTimes(1);
    expect(connector.store.getResource('en', 'translation', 'k')).toBe('fresh');
  });

  it('an empty language resolves without a backend read and commits nothing', () => {
    const connector = makeConnector({
      read() {
        throw new Error('a read must not be issued for an empty language');
      },
    });
    const callback = vitest.fn();
    connector.read('', 'translation', 'read', undefined, undefined, callback);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback).toHaveBeenCalledWith(null, {});
  });

  it('a shared pending read completes every request waiting on it without a fence false positive', () => {
    let finish;
    const connector = makeConnector({
      read(lng, ns, callback) {
        finish = callback;
      },
    });

    const first = vitest.fn();
    const second = vitest.fn();
    connector.load(['en'], ['translation'], first);
    connector.load(['en'], ['translation'], second); // joins the pending read, no new generation owner
    finish(null, { hi: 'hi' });

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(connector.state['en|translation']).toBe(2);
    expect(connector.store.getResource('en', 'translation', 'hi')).toBe('hi');
  });

  it('emits a single consolidated loaded event carrying the whole atomic commit', () => {
    const finishes = [];
    const connector = makeConnector({
      read(lng, ns, callback) {
        finishes.push(callback);
      },
    });
    const events = [];
    connector.on('loaded', (loaded) => {
      if (Object.keys(loaded).length) events.push(loaded);
    });

    connector.load(['en'], ['ns1', 'ns2'], () => {});
    finishes.forEach((cb) => cb(null, { k: 'x' }));

    expect(events).toEqual([{ en: { ns1: true, ns2: true } }]);
  });
});
