import { describe, it, expect, beforeEach } from 'vitest';
import ResourceStore from '../../src/ResourceStore.js';

describe('ResourceStore atomic language snapshots', () => {
  /** @type {ResourceStore} */
  let rs;

  beforeEach(() => {
    rs = new ResourceStore({
      en: { translation: { greeting: 'hello', nested: { a: 'A' } } },
    });
  });

  it('commits every bundle of one load in a single root replacement', () => {
    const before = rs.getSnapshot();

    rs.commitResourceBundles([
      { lng: 'de', ns: 'translation', resources: { greeting: 'hallo' } },
      { lng: 'de', ns: 'common', resources: { ok: 'ja' } },
    ]);

    const after = rs.getSnapshot();
    expect(after).not.toBe(before);
    expect(rs.getResource('de', 'translation', 'greeting')).toBe('hallo');
    expect(rs.getResource('de', 'common', 'ok')).toBe('ja');
  });

  it('keeps a pinned snapshot readable and untouched after a later commit', () => {
    const pinned = rs.getSnapshot();

    rs.commitResourceBundles([
      { lng: 'en', ns: 'translation', resources: { greeting: 'hello v2' } },
    ]);

    // the live store moved on
    expect(rs.getResource('en', 'translation', 'greeting')).toBe('hello v2');
    // a render pinned to the old root still resolves the whole old language pack coherently
    expect(rs.getResource('en', 'translation', 'greeting', {}, pinned)).toBe('hello');
    expect(rs.getResource('en', 'translation', 'nested.a', {}, pinned)).toBe('A');
    expect(rs.getResourceBundle('en', 'translation', pinned)).toEqual({
      greeting: 'hello',
      nested: { a: 'A' },
    });
    expect(rs.hasResourceBundle('en', 'translation', pinned)).toBe(true);
  });

  it('shares every language object the commit does not touch', () => {
    const before = rs.getSnapshot();

    rs.commitResourceBundles([{ lng: 'de', ns: 'translation', resources: { greeting: 'hallo' } }]);

    const after = rs.getSnapshot();
    expect(after.en).toBe(before.en); // structural sharing: identity kept
    expect(after.de).not.toBe(before.de);
  });

  it('merges a new bundle into an existing language without mutating its old root', () => {
    const pinned = rs.getSnapshot();

    rs.commitResourceBundles([{ lng: 'en', ns: 'common', resources: { ok: 'sure' } }]);

    expect(rs.getResource('en', 'translation', 'greeting')).toBe('hello');
    expect(rs.getResource('en', 'common', 'ok')).toBe('sure');
    expect(pinned.en.common).toBeUndefined();
  });

  it('emits one added event per committed bundle, in load order', () => {
    const events = [];
    rs.on('added', (...args) => events.push(args));

    rs.commitResourceBundles([
      { lng: 'de', ns: 'translation', resources: { greeting: 'hallo' } },
      { lng: 'de', ns: 'common', resources: { ok: 'ja' } },
      { lng: 'fr', ns: 'translation', resources: { greeting: 'bonjour' } },
    ]);

    expect(events).toEqual([
      ['de', 'translation', { greeting: 'hallo' }],
      ['de', 'common', { ok: 'ja' }],
      ['fr', 'translation', { greeting: 'bonjour' }],
    ]);
  });

  it('registers namespaces added by a commit', () => {
    rs.commitResourceBundles([{ lng: 'de', ns: 'fresh', resources: { ok: 'ja' } }]);
    expect(rs.options.ns).toContain('fresh');
  });

  it('does not write onto Object.prototype for inherited-property language codes', () => {
    rs.commitResourceBundles([
      { lng: 'hasOwnProperty', ns: 'translation', resources: { hi: 'hi' } },
      { lng: '__proto__', ns: 'translation', resources: { hi: 'ho' } },
    ]);

    expect(Object.prototype.hasOwnProperty.translation).toBeUndefined();
    expect(rs.getResource('hasOwnProperty', 'translation', 'hi')).toBe('hi');
    expect({}.polluted).toBeUndefined();
  });

  it('treats an empty commit as a no-op', () => {
    const before = rs.getSnapshot();
    rs.commitResourceBundles([]);
    expect(rs.getSnapshot()).toBe(before);
  });

  it('copy-on-write keeps every bundle of a pinned root identical across later commits', () => {
    rs.commitResourceBundles([
      { lng: 'de', ns: 'translation', resources: { a: 1, nested: { x: 1 } } },
      { lng: 'de', ns: 'common', resources: { b: 2 } },
    ]);
    const pinned = rs.getSnapshot();
    const pinnedTranslation = pinned.de.translation;
    const pinnedCommon = pinned.de.common;

    // repeated reloads of the same bundles: merge new keys and overwrite an existing one
    rs.commitResourceBundles([{ lng: 'de', ns: 'translation', resources: { a: 10, c: 3 } }]);
    rs.commitResourceBundles([{ lng: 'de', ns: 'common', resources: { b: 20, d: 4 } }]);

    // the pinned snapshot is byte-for-byte the old language pack, by identity and by value
    expect(pinned.de.translation).toBe(pinnedTranslation);
    expect(pinned.de.common).toBe(pinnedCommon);
    expect(pinned.de.translation).toEqual({ a: 1, nested: { x: 1 } });
    expect(pinned.de.common).toEqual({ b: 2 });

    // the live store carries the merged and overwritten values
    expect(rs.getResource('de', 'translation', 'a')).toBe(10);
    expect(rs.getResource('de', 'translation', 'c')).toBe(3);
    expect(rs.getResource('de', 'common', 'b')).toBe(20);
    expect(rs.getResource('de', 'common', 'd')).toBe(4);
  });

  it('merges an unpinned bundle in place while keeping unrelated bundles stable', () => {
    rs.commitResourceBundles([{ lng: 'de', ns: 'translation', resources: { a: 1 } }]);
    const translationBefore = rs.data.de.translation;

    // no snapshot pinned: the in-place merge reuses the bundle object
    rs.commitResourceBundles([{ lng: 'de', ns: 'translation', resources: { b: 2 } }]);
    expect(rs.data.de.translation).toBe(translationBefore);
    expect(rs.getResource('de', 'translation', 'a')).toBe(1);
    expect(rs.getResource('de', 'translation', 'b')).toBe(2);
  });

  it('isolates a pinned snapshot from the direct addResource(s)/addResourceBundle writes', () => {
    rs.addResourceBundle('en', 'common', { a: 1, nested: { x: 1 } });
    const pinned = rs.getSnapshot();
    const pinnedCommon = pinned.en.common;

    // every historical mutation API must respect the copy-on-write fence
    rs.addResourceBundle('en', 'common', { b: 2 });
    rs.addResource('en', 'common', 'c', 3);
    rs.addResources('en', 'common', { d: 4 });

    expect(pinned.en.common).toBe(pinnedCommon);
    expect(pinned.en.common).toEqual({ a: 1, nested: { x: 1 } });
    expect(rs.getResource('en', 'common', 'a')).toBe(1);
    expect(rs.getResource('en', 'common', 'b')).toBe(2);
    expect(rs.getResource('en', 'common', 'c')).toBe(3);
    expect(rs.getResource('en', 'common', 'd')).toBe(4);
    // the pinned and live language objects diverged
    expect(pinned.en).not.toBe(rs.data.en);
  });

  it('keeps in-place writes (and their identity) when nothing is pinned', () => {
    rs.addResourceBundle('de', 'translation', { z: 1 });
    const languageBefore = rs.data.de;

    rs.addResource('de', 'translation', 'y', 2);
    expect(rs.data.de).toBe(languageBefore); // no root replacement without a pin
    expect(rs.getResource('de', 'translation', 'z')).toBe(1);
    expect(rs.getResource('de', 'translation', 'y')).toBe(2);
  });
});
