import { describe, it, expect, vitest } from 'vitest';
import ResourceStore from '../../src/ResourceStore.js';

describe('ResourceStore atomic snapshot commits', () => {
  it('publishes several bundles in one visible update', () => {
    const rs = new ResourceStore();
    const seen = [];
    rs.on('added', (lng, ns) => seen.push(`${lng}|${ns}`));

    rs.commitBundles([
      { lng: 'en', ns: 'translation', resources: { a: 'a' }, replace: false },
      { lng: 'en', ns: 'common', resources: { b: 'b' }, replace: false },
      { lng: 'de', ns: 'translation', resources: { a: 'a-de' }, replace: false },
    ]);

    expect(rs.getResourceBundle('en', 'translation')).toEqual({ a: 'a' });
    expect(rs.getResourceBundle('en', 'common')).toEqual({ b: 'b' });
    expect(rs.getResourceBundle('de', 'translation')).toEqual({ a: 'a-de' });
    expect(seen).toEqual(['en|translation', 'en|common', 'de|translation']);
  });

  it('merges into an existing bundle unless the commit is a replace', () => {
    const rs = new ResourceStore({
      en: { translation: { keep: 'old', change: 'old' } },
    });

    rs.commitBundles([
      // a normal load merges, so keys not in the payload survive
      { lng: 'en', ns: 'translation', resources: { change: 'new', added: 'new' }, replace: false },
    ]);
    expect(rs.getResourceBundle('en', 'translation')).toEqual({
      keep: 'old',
      change: 'new',
      added: 'new',
    });

    // a reload replaces wholesale: a key removed upstream disappears instead of lingering
    rs.commitBundles([
      { lng: 'en', ns: 'translation', resources: { change: 'newer' }, replace: true },
    ]);
    expect(rs.getResourceBundle('en', 'translation')).toEqual({ change: 'newer' });
  });

  it('does not mutate the store through the committed input (own copy)', () => {
    const rs = new ResourceStore();
    const input = { nested: { value: 'v' } };
    rs.commitBundles([{ lng: 'en', ns: 'translation', resources: input, replace: false }]);

    input.nested.value = 'mutated';
    expect(rs.getResource('en', 'translation', 'nested.value')).to.equal('v');
  });

  it('leaves the previous snapshot untouched when copying a bundle throws', () => {
    const rs = new ResourceStore({ en: { translation: { existing: 'stays' } } });
    const circular = {};
    circular.self = circular; // JSON.stringify throws

    expect(() =>
      rs.commitBundles([
        { lng: 'en', ns: 'translation', resources: { ok: true }, replace: false },
        { lng: 'de', ns: 'translation', resources: circular, replace: false },
      ]),
    ).toThrow();

    // nothing of the failed batch is visible: the old snapshot is still the live one
    expect(rs.getResourceBundle('en', 'translation')).toEqual({ existing: 'stays' });
    expect(rs.hasResourceBundle('de', 'translation')).toBe(false);
  });

  it('keeps working with language codes named after inherited properties', () => {
    const rs = new ResourceStore();
    expect(() =>
      rs.commitBundles([
        { lng: 'hasOwnProperty', ns: 'translation', resources: { hi: 'hi' }, replace: false },
      ]),
    ).not.toThrow();
    expect(rs.getResourceBundle('hasOwnProperty', 'translation')).toEqual({ hi: 'hi' });
    expect(Object.prototype.hasOwnProperty.translation).toBeUndefined();
  });

  it('emits once per committed bundle, even when two bundles share a language', () => {
    const rs = new ResourceStore();
    const spy = vitest.fn();
    rs.on('added', spy);

    rs.commitBundles([
      { lng: 'en', ns: 'a', resources: { x: 1 }, replace: false },
      { lng: 'en', ns: 'b', resources: { y: 2 }, replace: false },
    ]);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(rs.getResourceBundle('en', 'a')).toEqual({ x: 1 });
    expect(rs.getResourceBundle('en', 'b')).toEqual({ y: 2 });
  });

  it('ignores an empty batch', () => {
    const rs = new ResourceStore({ en: { translation: { k: 'v' } } });
    const dataBefore = rs.data;
    rs.commitBundles([]);
    expect(rs.data).toBe(dataBefore);
  });
});
