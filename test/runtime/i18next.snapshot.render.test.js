// End-to-end style integration: a render that takes many t() calls while a hot language switch lands
// must observe exactly one coherent version in every call. Run with: node --test-like via vitest.
import { describe, it, expect } from 'vitest';
import i18next from '../../src/i18next.js';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const backend = () => {
  const reads = new Map();
  return {
    reads,
    type: 'backend',
    callbackApi: true,
    read(lng, ns, cb) {
      const key = `${lng}|${ns}`;
      if (!reads.has(key)) reads.set(key, []);
      reads.get(key).push(cb);
    },
    answer(key, data) {
      reads.get(key).shift()(null, data);
    },
  };
};

describe('render coherence across a hot switch (integration)', () => {
  it('every t() call inside one render resolves against the same pinned snapshot', async () => {
    const b = backend();
    const instance = i18next.createInstance().use(b);
    const init = instance.init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['translation', 'other'],
      defaultNS: 'translation',
    });
    await tick();
    b.answer('en|translation', { title: 'T1', body: 'B1' });
    b.answer('en|other', { label: 'L1' });
    await init;

    // the render starts and binds its own t
    const renderT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });

    // a hot switch lands mid-render: a full new pack commits atomically
    const reload = instance.reloadResources(['en'], ['translation', 'other']);
    await tick();
    const seenMidRender = [];
    seenMidRender.push(renderT('title')); // T1: still the pinned version

    b.answer('en|translation', { title: 'T2', body: 'B2' });
    b.answer('en|other', { label: 'L2' });
    await reload;

    // remaining reads of the same render must all stay on version 1, never a mix
    seenMidRender.push(renderT('body'));
    seenMidRender.push(renderT('label', { ns: 'other' }));
    expect(seenMidRender).toEqual(['T1', 'B1', 'L1']);

    // a subsequent render binds a fresh t and sees version 2 everywhere
    const nextRenderT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });
    expect([
      nextRenderT('title'),
      nextRenderT('body'),
      nextRenderT('label', { ns: 'other' }),
    ]).toEqual(['T2', 'B2', 'L2']);

    // and the live instance matches the newest render
    expect(instance.t('title')).toBe('T2');
  });

  it('a failed partial reload leaves both the pinned render and the live store coherent', async () => {
    const b = backend();
    const instance = i18next.createInstance().use(b);
    const init = instance.init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['translation', 'other'],
      defaultNS: 'translation',
    });
    await tick();
    b.answer('en|translation', { title: 'T1' });
    b.answer('en|other', { label: 'L1' });
    await init;

    const renderT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });

    const reload = instance.reloadResources(['en'], ['translation', 'other']);
    await tick();
    // translation reloads, other fails: the live store must not go half-empty
    b.answer('en|translation', { title: 'T2' });
    b.reads.get('en|other').shift()(new Error('down'), false);
    await reload.catch(() => {});

    // render stays fully on v1
    expect(renderT('title')).toBe('T1');
    expect(renderT('label', { ns: 'other' })).toBe('L1');
    // live store: new translation, previous other retained (never a missing/partial bundle)
    expect(instance.t('title')).toBe('T2');
    expect(instance.t('label', { ns: 'other' })).toBe('L1');
  });
});
