import { describe, it, expect, vitest } from 'vitest';
import i18next from '../../src/i18next.js';

// a backend that holds every read callback until the test answers it
const controlledBackend = () => {
  const calls = [];
  return {
    type: 'backend',
    callbackApi: true,
    calls,
    answer(index, ...args) {
      calls[index].callback(...args);
    },
    read(lng, ns, callback) {
      calls.push({ name: `${lng}|${ns}`, callback });
    },
  };
};

describe('i18next atomic snapshots end to end', () => {
  it('cancelLoading keeps the last complete snapshot and reports an AbortError', async () => {
    const backend = controlledBackend();
    const instance = i18next.createInstance().use(backend);
    // inline resources make init settle without a backend round-trip; partialBundledLanguages keeps
    // later loadNamespaces() reading from the backend instead of treating the inline set as complete
    await instance.init({
      lng: 'en',
      fallbackLng: 'en',
      initAsync: false,
      partialBundledLanguages: true,
      resources: { en: { translation: { seeded: 'present' } } },
    });

    const errors = [];
    // loading errors are delivered through the callback; the promise resolves regardless, as always
    const promise = instance.loadNamespaces(['a', 'b'], (err) => err && errors.push(err));

    const callNames = backend.calls.map((c) => c.name);
    expect(callNames).toContain('en|a');
    expect(callNames).toContain('en|b');
    instance.cancelLoading(['en|b']);
    await promise;

    expect(errors.length).toBe(1);
    expect(errors[0][0].name).toBe('AbortError');
    // nothing of the cancelled batch was published
    expect(instance.hasResourceBundle('en', 'a')).toBe(false);
    expect(instance.hasResourceBundle('en', 'b')).toBe(false);

    // the late answers are dead and ignored
    const byName = Object.fromEntries(backend.calls.map((c, i) => [c.name, i]));
    backend.answer(byName['en|a'], null, { k: 'a-late' });
    backend.answer(byName['en|b'], null, { k: 'b-late' });
    expect(instance.hasResourceBundle('en', 'a')).toBe(false);
    expect(instance.hasResourceBundle('en', 'b')).toBe(false);
  });

  it('a failed reload leaves the working language fully readable', async () => {
    const backend = controlledBackend();
    const instance = i18next.createInstance().use(backend);
    await instance.init({
      lng: 'en',
      fallbackLng: false,
      resources: { en: { translation: { greeting: 'hello', farewell: 'bye' } } },
    });

    const done = vitest.fn();
    instance.reloadResources(['en'], ['translation'], done);
    expect(backend.calls.length).toBe(1);

    // the read fails: the previously complete language snapshot must still resolve every key
    backend.answer(0, new Error('backend down'), false);
    await vitest.waitFor(() => expect(done).toHaveBeenCalled());

    expect(instance.t('greeting')).to.equal('hello');
    expect(instance.t('farewell')).to.equal('bye');
  });

  it('a successful reload switches the whole language snapshot atomically', async () => {
    const backend = controlledBackend();
    const instance = i18next.createInstance().use(backend);
    await instance.init({
      lng: 'en',
      fallbackLng: false,
      resources: { en: { translation: { oldKey: 'old' } } },
    });

    const done = vitest.fn();
    instance.reloadResources(['en'], ['translation'], done);
    backend.answer(0, null, { newKey: 'new' });
    await vitest.waitFor(() => expect(done).toHaveBeenCalled());

    // replace semantics: the key removed upstream is gone, the new snapshot is complete
    expect(instance.t('newKey')).to.equal('new');
    expect(instance.t('oldKey')).to.equal('oldKey');
  });
});
