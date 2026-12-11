import EventEmitter from './EventEmitter.js';
import baseLogger from './logger.js';
import { getPath, deepFind, setPath, deepExtend, isString } from './utils.js';

// Bundles already seen with keys, shared across instances so SSR setups reusing the same
// resources skip enumerating large bundles on every init (#2449). Only "non-empty" is cached:
// no API removes single keys from a bundle, so a non-empty bundle stays non-empty.
// ponytail: a bundle emptied by hand with `delete` on every key keeps counting as non-empty
const nonEmptyBundles = new WeakSet();

// The dotted form, addResource('en.translation.key', value), was removed in v27: without this check its
// value would land in options.ns, or an object would and break the next lookup
const assertSeparateArguments = (method, ...args) => {
  if (args.some((a) => !isString(a))) {
    throw new TypeError(
      `${method}: pass language, namespace${method === 'addResource' ? ' and key' : ''} as separate strings; the dotted form ('en.translation.key') was removed in i18next v27`,
    );
  }
};

class ResourceStore extends EventEmitter {
  constructor(
    data,
    options = { ns: ['translation'], defaultNS: 'translation' },
    logger = baseLogger,
  ) {
    super();

    this.data = data || {};
    this.options = options;
    this.logger = logger.create('resourceStore');
    if (this.options.keySeparator === undefined) {
      this.options.keySeparator = '.';
    }
    if (this.options.ignoreJSONStructure === undefined) {
      this.options.ignoreJSONStructure = true;
    }
    // bundle objects reachable from a root handed out via getSnapshot(): a commit that would touch one
    // has to copy it (copy-on-write), so a pinned snapshot stays immutable. Unpinned bundles are merged
    // in place, keeping the common load path allocation-free per key. Language objects are tracked too,
    // so the direct addResource(s) APIs, which mutate in place, isolate a pinned language before writing.
    this.pinnedBundles = new WeakSet();
    this.pinnedLanguages = new WeakSet();
  }

  addNamespaces(ns) {
    if (!this.options.ns.includes(ns)) {
      this.options.ns.push(ns);
    }
  }

  removeNamespaces(ns) {
    const index = this.options.ns.indexOf(ns);
    if (index > -1) {
      this.options.ns.splice(index, 1);
    }
  }

  getResource(lng, ns, key, options = {}, root = this.data) {
    const keySeparator =
      options.keySeparator !== undefined ? options.keySeparator : this.options.keySeparator;

    const ignoreJSONStructure =
      options.ignoreJSONStructure !== undefined
        ? options.ignoreJSONStructure
        : this.options.ignoreJSONStructure;

    // Hot path: a string key with the default '.' separator and no explicit option overrides resolves
    // with direct property walks, skipping the per-call array allocation (split) and getLastOfPath
    // traversal that the generic path pays on every lookup. Behaviour is identical: a null hit still
    // falls through to the flat-key deepFind below.
    if (
      isString(key) &&
      keySeparator === '.' &&
      options.keySeparator === undefined &&
      options.ignoreJSONStructure === undefined
    ) {
      const bundle = root?.[lng]?.[ns];
      if (bundle == null)
        return ignoreJSONStructure ? deepFind(bundle, key, keySeparator) : undefined;
      let node = bundle;
      let from = 0;
      let hit = true;
      for (let i = 0; i < key.length; i++) {
        if (key.charCodeAt(i) === 46 /* '.' */) {
          const part = key.slice(from, i);
          // mirror getLastOfPath: only plain objects can be traversed, so a primitive (or array)
          // node ends the walk instead of resolving inherited props such as a string's .length
          if (
            node === null ||
            typeof node !== 'object' ||
            Array.isArray(node) ||
            !Object.prototype.hasOwnProperty.call(node, part)
          ) {
            hit = false;
            break;
          }
          node = node[part];
          from = i + 1;
        }
      }
      if (hit && node !== null && typeof node === 'object' && !Array.isArray(node)) {
        const last = key.slice(from);
        if (Object.prototype.hasOwnProperty.call(node, last)) {
          const result = node[last];
          if (result != null) return result;
        }
      }
      if (!ignoreJSONStructure) return undefined;
      return deepFind(bundle, key, keySeparator);
    }

    const path = [lng, ns];
    if (key) {
      if (Array.isArray(key)) {
        path.push(...key);
      } else if (isString(key) && keySeparator) {
        path.push(...key.split(keySeparator));
      } else {
        path.push(key);
      }
    }

    const result = getPath(root, path);
    // false, 0 and '' are values; null (not a valid lookup by default) still falls back to a flat key
    if (result != null || !ignoreJSONStructure || !isString(key)) return result;

    return deepFind(root?.[lng]?.[ns], key, keySeparator);
  }

  addResource(lng, ns, key, value, options = { silent: false }) {
    assertSeparateArguments('addResource', lng, ns, key);
    const keySeparator =
      options.keySeparator !== undefined ? options.keySeparator : this.options.keySeparator;

    let path = [lng, ns];
    if (key) path = path.concat(keySeparator ? key.split(keySeparator) : key);

    this.addNamespaces(ns);

    // copy-on-write: if a snapshot pinned this language or bundle, write into a fresh root instead of
    // mutating the one the snapshot holds; otherwise keep the historical in-place write
    this.isolateForWrite(lng, ns);
    setPath(this.data, path, value);

    if (!options.silent) this.emit('added', lng, ns, key, value);
  }

  addResources(lng, ns, resources, options = { silent: false }) {
    assertSeparateArguments('addResources', lng, ns);
    // every value, as addResource() takes it (numbers, booleans and objects were dropped)
    Object.keys(resources || {}).forEach((m) => {
      if (m === '__proto__' || m === 'constructor') return;
      this.addResource(lng, ns, m, resources[m], { silent: true });
    });
    if (!options.silent) this.emit('added', lng, ns, resources);
  }

  addResourceBundle(
    lng,
    ns,
    resources,
    deep,
    overwrite,
    options = { silent: false, skipCopy: false },
  ) {
    assertSeparateArguments('addResourceBundle', lng, ns);
    const path = [lng, ns];

    this.addNamespaces(ns);

    let pack = getPath(this.data, path) || {};

    if (!options.skipCopy) resources = JSON.parse(JSON.stringify(resources)); // make a copy to fix #2081

    if (deep) {
      deepExtend(pack, resources, overwrite);
    } else {
      pack = { ...pack, ...resources };
    }

    // copy-on-write: a bundle a snapshot pinned is replaced on a fresh language/root object so the
    // pinned snapshot keeps its own copy; the unpinned path stays the historical in-place write
    this.isolateForWrite(lng, ns, pack);
    setPath(this.data, path, pack);

    if (!options.silent) this.emit('added', lng, ns, resources);
  }

  // Copy-on-write boundary for the direct mutation APIs (addResource(s)/addResourceBundle). When no
  // snapshot pinned the touched language this is a no-op, preserving the historical in-place behaviour
  // and its performance. Otherwise it installs a new root whose affected language (and, for a single
  // key write, bundle) are copies, leaving every pinned root untouched. `replacementBundle` is used by
  // addResourceBundle, which already built the merged pack; a single-key write passes none and the
  // existing bundle is copied instead.
  isolateForWrite(lng, ns, replacementBundle) {
    const language = this.data[lng];
    const bundle = language?.[ns];
    const languagePinned =
      (language && typeof language === 'object' && this.pinnedLanguages?.has(language)) ||
      (bundle && this.pinnedBundles.has(bundle));
    if (!languagePinned) return;

    const nextData = Object.assign(Object.create(null), this.data);
    const nextLanguage = Object.assign(Object.create(null), language || null);
    if (replacementBundle === undefined && bundle && typeof bundle === 'object') {
      nextLanguage[ns] = { ...bundle };
    }
    nextData[lng] = nextLanguage;
    this.data = nextData;
  }

  removeResourceBundle(lng, ns) {
    if (this.hasResourceBundle(lng, ns)) {
      delete this.data[lng][ns];
    }
    this.removeNamespaces(ns);

    this.emit('removed', lng, ns);
  }

  // Atomic language snapshot: apply every bundle of one backend load in a single commit and replace the
  // data root once, instead of mutating it bundle by bundle. A render that pinned a snapshot keeps reading
  // the previous root; no render can observe a half-loaded language. Only the language objects the commit
  // touches are copied, every other language keeps its identity (structural sharing), so a large store
  // pays per-language, never per-key.
  commitResourceBundles(bundles) {
    const updates = bundles || [];
    if (!updates.length) return;

    // null-prototype roots: a language code from a request can be 'hasOwnProperty' or '__proto__',
    // a plain spread would then write onto Object.prototype instead of the store
    const nextData = Object.assign(Object.create(null), this.data);
    const nextLanguages = Object.create(null);
    const namespaceOrder = [];
    updates.forEach(({ lng, ns, resources }) => {
      if (!nextLanguages[lng]) {
        nextLanguages[lng] = Object.assign(Object.create(null), this.data[lng] || null);
        namespaceOrder.push(lng);
      }
      this.addNamespaces(ns);
      const existing = nextLanguages[lng][ns];
      // Copy-on-write: a bundle a snapshot pinned is copied before the merge; an unpinned bundle is
      // merged in place (V8's Object.assign fast path), so the normal load path never re-copies a
      // growing bundle on every commit. The new language object already isolates the previous root.
      const pack = existing && this.pinnedBundles.has(existing) ? { ...existing } : existing || {};
      Object.assign(pack, resources);
      nextLanguages[lng][ns] = pack;
    });

    Object.assign(nextData, nextLanguages);
    this.data = nextData;

    // one 'added' per bundle, with the same arguments addResourceBundle emits
    namespaceOrder.forEach((lng) => {
      updates
        .filter((update) => update.lng === lng)
        .forEach(({ ns, resources }) => {
          this.emit('added', lng, ns, resources);
        });
    });
  }

  // The immutable root a render pins itself to. Reads against it never observe a later language switch:
  // a commit replaces the root instead of mutating it, and copy-on-write keeps every bundle of this root
  // untouched. The root itself is only referenced (captured, not copied), so this is O(languages).
  getSnapshot() {
    const root = this.data;
    Object.values(root).forEach((language) => {
      if (language && typeof language === 'object') {
        this.pinnedLanguages.add(language);
        Object.values(language).forEach((bundle) => {
          if (bundle && typeof bundle === 'object') this.pinnedBundles.add(bundle);
        });
      }
    });
    return root;
  }

  hasResourceBundle(lng, ns, root) {
    return this.getResource(lng, ns, undefined, {}, root) !== undefined;
  }

  getResourceBundle(lng, ns, root) {
    if (!ns) ns = this.options.defaultNS;
    return this.getResource(lng, ns, undefined, {}, root);
  }

  getDataByLanguage(lng) {
    return this.data[lng];
  }

  hasLanguageSomeTranslations(lng) {
    const data = this.getDataByLanguage(lng);
    const n = (data && Object.keys(data)) || [];
    return !!n.find((v) => {
      const bundle = data[v];
      if (nonEmptyBundles.has(bundle)) return true;
      if (!bundle || Object.keys(bundle).length === 0) return false;
      if (typeof bundle === 'object') nonEmptyBundles.add(bundle);
      return true;
    });
  }

  toJSON() {
    return this.data;
  }
}

export default ResourceStore;
