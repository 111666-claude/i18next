import { describe, it, expect, beforeEach } from 'vitest';
import i18next from '../../src/i18next.js';

// controllable backend so a reload can publish a second, complete language pack through the atomic path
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
    answer(key, data) {
      reads.get(key).shift()(null, data);
    },
  };
};

// Gate #1: interpolation, plurals, context, namespaces and fallback text must resolve identically
// against the live store and against a pinned atomic snapshot (the independent reference is the same
// engine reading the pre-switch root).
const resources = {
  en: {
    translation: {
      plain: 'hello {{name}}',
      nested: { deep: { value: 'deep {{what}}' } },
      item_one: '{{count}} item',
      item_other: '{{count}} items',
      item_zero: 'no items',
      friend: 'a friend',
      friend_male: 'a boyfriend',
      friend_female: 'a girlfriend',
      missing: 'fallback for {{name}}',
    },
    common: {
      ok: 'OK',
    },
  },
  de: {
    translation: {
      plain: 'hallo {{name}}',
    },
  },
};

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('snapshot feature parity', () => {
  let instance;
  let backend;
  let pinnedT;

  beforeEach(async () => {
    backend = controllableBackend();
    instance = i18next.createInstance().use(backend);
    await instance.init({
      lng: 'en',
      fallbackLng: 'en',
      ns: ['translation', 'common'],
      defaultNS: 'translation',
      resources,
    });
    // a render pinned to the en snapshot before any later change
    pinnedT = instance.getFixedT(null, null, undefined, { pinSnapshot: true });
  });

  const cases = [
    ['interpolation', ['plain', { name: 'Sam' }], 'hello Sam'],
    ['nested key', ['nested.deep.value', { what: 'sea' }], 'deep sea'],
    ['plural one', ['item', { count: 1 }], '1 item'],
    ['plural other', ['item', { count: 5 }], '5 items'],
    ['plural zero', ['item', { count: 0 }], 'no items'],
    ['context base', ['friend'], 'a friend'],
    ['context male', ['friend', { context: 'male' }], 'a boyfriend'],
    ['context female', ['friend', { context: 'female' }], 'a girlfriend'],
    ['explicit namespace', ['common:ok'], 'OK'],
    ['namespace option', ['ok', { ns: 'common' }], 'OK'],
    ['default value', ['absent.key', { defaultValue: 'given {{x}}', x: 'Y' }], 'given Y'],
    ['missing key fallback text', ['missing', { name: 'Pat' }], 'fallback for Pat'],
    ['returnObjects', ['nested', { returnObjects: true }], { deep: { value: 'deep {{what}}' } }],
  ];

  cases.forEach(([label, args, expected]) => {
    it(`resolves ${label} identically on live and pinned lookups`, () => {
      expect(instance.t(...args)).toEqual(expected);
      expect(pinnedT(...args)).toEqual(expected);
    });
  });

  it('keeps the pinned version of every feature after a hot reload changes the live pack', async () => {
    const reloaded = instance.reloadResources(['en'], ['translation']);
    await tick();
    backend.answer('en|translation', {
      plain: 'hello-new {{name}}',
      item_one: '{{count}} new item',
      item_other: '{{count}} new items',
      item_zero: 'nothing new',
      friend: 'a new friend',
      friend_male: 'new boyfriend',
      friend_female: 'new girlfriend',
      nested: { deep: { value: 'new deep {{what}}' } },
      missing: 'new fallback for {{name}}',
    });
    await reloaded;

    // live engine reads the updated pack
    expect(instance.t('plain', { name: 'Sam' })).toBe('hello-new Sam');
    expect(instance.t('item', { count: 1 })).toBe('1 new item');
    expect(instance.t('friend', { context: 'male' })).toBe('new boyfriend');

    // the pinned render still resolves every feature against its coherent old snapshot
    expect(pinnedT('plain', { name: 'Sam' })).toBe('hello Sam');
    expect(pinnedT('item', { count: 1 })).toBe('1 item');
    expect(pinnedT('item', { count: 5 })).toBe('5 items');
    expect(pinnedT('friend', { context: 'male' })).toBe('a boyfriend');
    expect(pinnedT('nested.deep.value', { what: 'sea' })).toBe('deep sea');
  });

  it('preserves missing-key semantics: key returned and no false hit on either path', () => {
    expect(instance.t('does.not.exist')).toBe('does.not.exist');
    expect(pinnedT('does.not.exist')).toBe('does.not.exist');
    expect(instance.exists('does.not.exist')).toBe(false);
    expect(pinnedT('does.not.exist', { defaultValue: 'x' })).toBe('x');
  });

  it('pins per fixedT: two renders hold two independent versions', async () => {
    const first = instance.getFixedT(null, null, undefined, { pinSnapshot: true });

    const reloaded = instance.reloadResources(['en'], ['translation']);
    await tick();
    backend.answer('en|translation', { ...resources.en.translation, plain: 'v2 {{name}}' });
    await reloaded;

    const second = instance.getFixedT(null, null, undefined, { pinSnapshot: true });

    expect(first('plain', { name: 'z' })).toBe('hello z');
    expect(second('plain', { name: 'z' })).toBe('v2 z');
    expect(instance.t('plain', { name: 'z' })).toBe('v2 z');
  });
});
