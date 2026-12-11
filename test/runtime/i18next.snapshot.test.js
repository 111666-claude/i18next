import { describe, it, expect } from 'vitest';
import i18next from '../../src/i18next.js';

// a backend whose reads are resolved by hand, so answers can arrive out of order. Reads of the same
// bundle queue up (a reload starts a fresh read instead of overwriting the pending callback).
const controllableBackend = () => {
  const reads = new Map();
  return {
    reads,
    type: 'backend',
    callbackApi: true,
    read(lng, ns, callback) {
      const key = `${lng}|${ns}`;
      if (!reads.has(key)) reads.set(key, []);
      reads.get(key).push(callback);
    },
    // resolve the oldest pending read of a bundle
    answer(key, err, data) {
      reads.get(key).shift()(err, data);
    },
  };
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('i18next atomic language snapshots', () => {
  it('a pinned fixedT keeps resolving one version across a hot resource reload', async () => {
    const backend = controllableBackend();
    const instance = i18next.createInstance().use(backend);
    const init = instance.init({ lng: 'en', fallbackLng: 'en' });
    await tick(); // let the async init issue its read
    backend.answer('en|translation', null, { greeting: 'hello one' });
    await init;
    expect(instance.t('greeting')).toBe('hello one');

    // the t used by a render: pinned to the snapshot active when it was created
    const renderT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });
    expect(renderT('greeting')).toBe('hello one');

    // a hot reload commits a complete new pack (same language, refreshed resources)
    const reloaded = instance.reloadResources();
    await tick();
    backend.answer('en|translation', null, { greeting: 'hello two' });
    await reloaded;

    // the live instance moved on
    expect(instance.t('greeting')).toBe('hello two');
    // the in-flight render still reads its pinned, internally consistent version
    expect(renderT('greeting')).toBe('hello one');

    // a fresh fixedT after the reload sees the new version
    const nextRenderT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });
    expect(nextRenderT('greeting')).toBe('hello two');
  });

  it('pinSnapshot/releaseSnapshot on the instance scope every lookup to one root', async () => {
    const backend = controllableBackend();
    const instance = i18next.createInstance().use(backend);
    const init = instance.init({ lng: 'en', fallbackLng: 'en' });
    await tick();
    backend.answer('en|translation', null, { greeting: 'v1' });
    await init;

    instance.pinSnapshot();
    const reloaded = instance.reloadResources();
    await tick();
    backend.answer('en|translation', null, { greeting: 'v2' });
    await reloaded;

    expect(instance.t('greeting')).toBe('v1'); // pinned
    instance.releaseSnapshot();
    expect(instance.t('greeting')).toBe('v2'); // live again
  });

  it('getSnapshot returns the immutable root a commit replaces rather than mutates', async () => {
    const backend = controllableBackend();
    const instance = i18next.createInstance().use(backend);
    const init = instance.init({ lng: 'en', fallbackLng: 'en' });
    await tick();
    backend.answer('en|translation', null, { greeting: 'v1' });
    await init;

    const root = instance.getSnapshot();
    const reloaded = instance.reloadResources();
    await tick();
    backend.answer('en|translation', null, { greeting: 'v2' });
    await reloaded;

    expect(instance.getSnapshot()).not.toBe(root);
    expect(root.en.translation.greeting).toBe('v1');
    expect(instance.getSnapshot().en.translation.greeting).toBe('v2');
  });

  it('a language switch only becomes visible once the whole pack is available', async () => {
    const backend = controllableBackend();
    const instance = i18next.createInstance().use(backend);
    const init = instance.init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['a', 'b'],
      defaultNS: 'a',
    });
    await tick();
    backend.answer('en|a', null, { key: 'en-a' });
    backend.answer('en|b', null, { key: 'en-b' });
    await init;

    const switching = instance.changeLanguage('de');
    await tick();
    // one namespace of the new language is still in flight: nothing of de is observable yet
    backend.answer('de|a', null, { key: 'de-a' });
    await tick();
    expect(instance.store.getResourceBundle('de', 'a')).toBeUndefined();

    backend.answer('de|b', null, { key: 'de-b' });
    await switching;

    // the whole de pack appears together
    expect(instance.getResourceBundle('de', 'a')).toEqual({ key: 'de-a' });
    expect(instance.getResourceBundle('de', 'b')).toEqual({ key: 'de-b' });
  });

  it('an out-of-order reload answer never overwrites the newer language pack', async () => {
    const backend = controllableBackend();
    const instance = i18next.createInstance().use(backend);
    const init = instance.init({ lng: 'en', fallbackLng: 'en' });
    await tick();
    backend.answer('en|translation', null, { greeting: 'v1' });
    await init;

    // first reload goes pending; a second reload supersedes it before either answers
    const first = instance.reloadResources();
    await tick();
    const second = instance.reloadResources();
    await tick();
    expect(backend.reads.get('en|translation')).toHaveLength(2);

    // the superseded read answers late, the owning read answers after
    backend.answer('en|translation', null, { greeting: 'stale' });
    backend.answer('en|translation', null, { greeting: 'fresh' });
    await Promise.all([first, second]);

    expect(instance.t('greeting')).toBe('fresh');
    expect(instance.getResource('en', 'translation', 'greeting')).toBe('fresh');
  });

  it('does not throw when pinning a fixedT before init() has created the store', () => {
    const fresh = i18next.createInstance();
    // before init there is no store yet: pinning degrades to a normal fixedT instead of throwing
    const t = fresh.getFixedT(null, null, undefined, { pinSnapshot: true });
    expect(() => t('anything')).not.toThrow();
    expect(t('anything')).toBe(''); // mirrors t() before init()
    expect(fresh.getSnapshot()).toBeUndefined();
    expect(() => fresh.releaseSnapshot()).not.toThrow();
  });
});
