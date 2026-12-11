import { pushPath, isString, callbackApiOf } from './utils.js';
import baseLogger from './logger.js';
import EventEmitter from './EventEmitter.js';

// A failed load stays in the state, so it is not read again until a reload. Languages and namespaces can
// come from requests (a server's language detection, i18next-http-middleware's getResourcesHandler), so
// only the most recent failures stay: one entry per made-up value would grow without end.
const maxFailedLoads = 1000;

const removePending = (q, token) => {
  if (q.pending[token] !== undefined) {
    delete q.pending[token];
    q.pendingCount--;
  }
};

class Connector extends EventEmitter {
  constructor(backend, store, services, options = {}) {
    super();

    this.backend = backend;
    this.store = store;
    this.services = services;
    this.languageUtils = services.languageUtils;
    this.options = options;
    this.logger = (services.logger || baseLogger).create('backendConnector');

    this.waitingReads = [];
    this.maxParallelReads = options.maxParallelReads || 10;
    this.readingCalls = 0;

    this.maxRetries = options.maxRetries >= 0 ? options.maxRetries : 5;
    this.retryTimeout = options.retryTimeout >= 1 ? options.retryTimeout : 350;

    this.state = {};
    this.failed = new Set();
    this.queue = [];

    // Atomic language snapshots. Every prepareLoading() opens a generation: a read whose generation is no
    // longer the one owning its bundle (a hot language switch, a reload, or a request superseded while in
    // flight) is fenced off when it answers, so out-of-order and cancelled responses never touch the store.
    // Successful data lands here first and is committed to the ResourceStore in one root replacement when
    // the load request that needs it completes - a render never sees a half-arrived language pack.
    this.generation = 0;
    this.readGenerations = {};
    this.pendingBundles = {};

    this.backend?.init?.(services, options.backend, options);
    this.callbackApi = callbackApiOf(this.backend);
    if (
      this.backend &&
      this.callbackApi === undefined &&
      (this.backend.read || this.backend.create)
    ) {
      this.logger.deprecate(
        'backend: set callbackApi to declare the calling convention (true: read(language, namespace, callback) and create(languages, namespace, key, fallbackValue, callback, options); false: both return a promise or a value); guessing it from the number of parameters is deprecated',
      );
    }
  }

  queueLoad(languages, namespaces, options, callback, generation = this.generation) {
    // find what needs to be loaded
    const toLoad = {};
    const pending = {};
    const toLoadLanguages = {};
    const toLoadNamespaces = {};

    languages.forEach((lng) => {
      let hasAllNamespaces = true;

      namespaces.forEach((ns) => {
        const name = `${lng}|${ns}`;

        if (!options.reload && this.store.hasResourceBundle(lng, ns)) {
          this.state[name] = 2; // loaded
        } else if (!options.reload && this.state[name] < 0) {
          // nothing to do for err; a reload tries again
        } else if (this.state[name] === 1 && !options.reload) {
          // join the read already in flight: wait on the token that read owns, so its answer (not a
          // later one) releases this request
          const token = `${name}@${this.readGenerations[name]}`;
          if (pending[token] === undefined) pending[token] = name;
        } else {
          this.state[name] = 1; // pending

          hasAllNamespaces = false;

          // this request waits on the read it starts, keyed by generation: a stale answer of an
          // earlier read of the same bundle releases nobody still waiting on the newer read
          const token = `${name}@${generation}`;
          if (pending[token] === undefined) pending[token] = name;
          if (toLoad[name] === undefined) toLoad[name] = true;
          if (toLoadNamespaces[ns] === undefined) toLoadNamespaces[ns] = true;
          this.readGenerations[name] = generation;
          delete this.pendingBundles[name];
        }
      });

      if (!hasAllNamespaces) toLoadLanguages[lng] = true;
    });

    if (Object.keys(toLoad).length || Object.keys(pending).length) {
      this.queue.push({
        pending,
        pendingCount: Object.keys(pending).length,
        loaded: {},
        errors: [],
        callback,
      });
    }

    return {
      toLoad: Object.keys(toLoad),
      pending: Object.keys(pending),
      toLoadLanguages: Object.keys(toLoadLanguages),
      toLoadNamespaces: Object.keys(toLoadNamespaces),
    };
  }

  loaded(name, err, data, generation) {
    const s = name.split('|');
    const lng = s[0];
    const ns = s[1];

    if (err) this.emit('failedLoading', lng, ns, err);

    // A fence: only the read belonging to the generation that still owns this bundle may publish its
    // data. A response arriving after a newer load (or a reload retry) took over is a stale answer - it
    // still releases the load state and the queue entries waiting on this very read, but its data never
    // reaches the store (the newer read owns the bundle now).
    const stale = generation !== undefined && this.readGenerations[name] !== generation;

    if (!stale && !err && data) {
      this.pendingBundles[name] = { lng, ns, resources: data };
    }

    // set loaded - a stale answer means this read no longer owns the bundle: leave an in-flight newer
    // read's state (1) untouched, otherwise the read is done either way
    if (!(stale && this.state[name] === 1)) {
      this.state[name] = err ? -1 : 2;
      if (err && data) this.state[name] = 0;
    }
    this.failed.delete(name);
    if (err && !stale) {
      this.failed.add(name);
      if (this.failed.size > maxFailedLoads) {
        const oldest = this.failed.values().next().value;
        this.failed.delete(oldest);
        // forget it unless it is being read again: a later load reads it again
        if (this.state[oldest] < 1) {
          delete this.state[oldest];
          delete this.readGenerations[oldest];
        }
      }
    }

    // consolidated loading done in this run - only emit once for a loaded namespace
    const loaded = {};
    // an error thrown by a callback: the other callbacks and the loaded event still run, then it is thrown on
    const thrown = [];
    // every bundle the completing queue entries waited for, applied in a single atomic snapshot commit
    const commit = [];
    // this read answers for its own token only; queue entries waiting on a newer read keep waiting
    const token = `${name}@${generation}`;

    // callback if ready
    this.queue.forEach((q) => {
      if (q.pending[token] === undefined) return;
      pushPath(q.loaded, [lng], ns);
      removePending(q, token);

      if (err) q.errors.push(err);

      if (q.pendingCount === 0 && !q.done) {
        // only do once per loaded -> this.emit('loaded', q.loaded);
        Object.keys(q.loaded).forEach((l) => {
          if (!Object.prototype.hasOwnProperty.call(loaded, l)) loaded[l] = {};
          const loadedKeys = q.loaded[l];
          if (loadedKeys.length) {
            loadedKeys.forEach((n) => {
              if (loaded[l][n] === undefined) loaded[l][n] = true;
            });
          }
        });

        // snapshot boundary: everything this request read is staged by now (failures staged nothing),
        // so publish the whole language pack before any of its callbacks can look it up
        Object.keys(q.loaded).forEach((l) => {
          q.loaded[l].forEach((n) => {
            const bundleName = `${l}|${n}`;
            const bundle = this.pendingBundles[bundleName];
            if (bundle) {
              commit.push(bundle);
              delete this.pendingBundles[bundleName];
            }
          });
        });

        q.done = true;
      }
    });

    // one root replacement for all bundles of the completed requests: readers stay on either the
    // previous snapshot or the complete new one, never on a mix. Runs before the callbacks, so a
    // callback looking a key up observes the same data the old per-bundle writes used to provide
    if (commit.length) this.store.commitResourceBundles(commit);

    // the finished callbacks, after the snapshot is visible (a throwing callback must not roll it back:
    // the load itself succeeded)
    const finished = this.queue.filter((q) => q.done && !q.callbackDone);
    finished.forEach((q) => {
      q.callbackDone = true;
      try {
        if (q.errors.length) {
          q.callback(q.errors);
        } else {
          q.callback();
        }
      } catch (e) {
        thrown.push(e);
      }
    });

    // remove done load requests
    this.queue = this.queue.filter((q) => !q.done);

    // this read has fully answered and no queue entry is waiting on its token now: drop its generation
    // record so a long-running process with many one-off bundles does not grow this map without end.
    // A newer in-flight read (state 1) keeps its own record, which carries the newer generation.
    if (this.state[name] !== 1 && !this.queue.some((q) => q.pending[token] !== undefined)) {
      delete this.readGenerations[name];
    }

    // emit consolidated loaded event
    this.emit('loaded', loaded);

    if (thrown.length) throw thrown[0];
  }

  read(lng, ns, fcName, tried = 0, wait = this.retryTimeout, callback) {
    if (!lng.length) return callback(null, {}); // noting to load

    // Limit parallelism of calls to backend
    // This is needed to prevent trying to open thousands of
    // sockets or file descriptors, which can cause failures
    // and actually make the entire process take longer.
    if (this.readingCalls >= this.maxParallelReads) {
      this.waitingReads.push({ lng, ns, fcName, tried, wait, callback });
      return;
    }
    this.readingCalls++;

    const resolver = (err, data) => {
      this.readingCalls--;
      if (this.waitingReads.length > 0) {
        const next = this.waitingReads.shift();
        this.read(next.lng, next.ns, next.fcName, next.tried, next.wait, next.callback);
      }
      if (err && data /* = retryFlag */ && tried < this.maxRetries) {
        setTimeout(() => {
          this.read(lng, ns, fcName, tried + 1, wait * 2, callback);
        }, wait);
        return;
      }
      callback(err, data);
    };

    const fc = this.backend[fcName].bind(this.backend);
    if (this.callbackApi === false || (this.callbackApi === undefined && fc.length === 2)) {
      // no callback
      let r;
      try {
        r = fc(lng, ns);
      } catch (err) {
        resolver(err);
        return;
      }
      // outside the try and not with .catch(): an error thrown by the callback must not call the resolver again
      if (r && typeof r.then === 'function') {
        // promise
        r.then((data) => resolver(null, data), resolver);
      } else {
        // sync
        resolver(null, r);
      }
      return;
    }

    // normal with callback
    return fc(lng, ns, resolver);
  }

  prepareLoading(languages, namespaces, options = {}, callback) {
    if (!this.backend) {
      this.logger.warn('No backend was added via i18next.use. Will not load resources.');
      return callback && callback();
    }

    if (isString(languages)) languages = this.languageUtils.toResolveHierarchy(languages);
    if (isString(namespaces)) namespaces = [namespaces];

    // open a generation for this load: any in-flight read of the same bundle started by an earlier load
    // now belongs to a superseded generation and will be fenced when it answers
    const generation = ++this.generation;
    const toLoad = this.queueLoad(languages, namespaces, options, callback, generation);
    if (!toLoad.toLoad.length) {
      if (!toLoad.pending.length) callback(); // nothing to load and no pendings...callback now
      return null; // pendings will trigger callback
    }

    // A synchronous backend calls back inside loadOne, so an error thrown by a callback or a loaded
    // listener lands here: the other namespaces are still read, then the first error is thrown on
    let thrown;
    toLoad.toLoad.forEach((name) => {
      try {
        this.loadOne(name, undefined, generation);
      } catch (e) {
        if (!thrown) thrown = { error: e };
      }
    });
    if (thrown) throw thrown.error;
  }

  load(languages, namespaces, callback) {
    this.prepareLoading(languages, namespaces, {}, callback);
  }

  reload(languages, namespaces, callback) {
    this.prepareLoading(languages, namespaces, { reload: true }, callback);
  }

  loadOne(name, prefix = '', generation = this.readGenerations[name]) {
    const s = name.split('|');
    const lng = s[0];
    const ns = s[1];

    this.read(lng, ns, 'read', undefined, undefined, (err, data) => {
      if (err) this.logger.warn(`${prefix}loading namespace ${ns} for language ${lng} failed`, err);
      if (!err && data)
        this.logger.log(`${prefix}loaded namespace ${ns} for language ${lng}`, data);

      this.loaded(name, err, data, generation);
    });
  }

  // hasLoadedNamespace: the check of the calling instance; the connector (and its services) is shared with all clones,
  // so a direct call without it checks the newest clone, or the instance that created the connector
  saveMissing(
    languages,
    namespace,
    key,
    fallbackValue,
    isUpdate,
    options = {},
    clb = () => {},
    hasLoadedNamespace = this.newestCloneHasLoadedNamespace ||
      this.services?.utils?.hasLoadedNamespace,
  ) {
    if (hasLoadedNamespace && !hasLoadedNamespace(namespace)) {
      this.logger.warn(
        `did not save key "${key}" as the namespace "${namespace}" was not yet loaded`,
        'This means something IS WRONG in your setup. You access the t function before i18next.init / i18next.loadNamespace / i18next.changeLanguage was done. Wait for the callback or Promise to resolve before accessing it!!!',
      );
      return;
    }

    // ignore non valid keys
    if (key === undefined || key === null || key === '') return;

    if (this.backend?.create) {
      const opts = {
        ...options,
        isUpdate,
      };
      const fc = this.backend.create.bind(this.backend);
      if (this.callbackApi === false || (this.callbackApi === undefined && fc.length < 6)) {
        // no callback
        try {
          let r;
          if (this.callbackApi === false || fc.length === 5) {
            // future callback-less api for i18next-locize-backend
            r = fc(languages, namespace, key, fallbackValue, opts);
          } else {
            r = fc(languages, namespace, key, fallbackValue);
          }
          if (r && typeof r.then === 'function') {
            // promise
            r.then((data) => clb(null, data)).catch(clb);
          } else {
            // sync
            clb(null, r);
          }
        } catch (err) {
          clb(err);
        }
      } else {
        // normal with callback
        fc(languages, namespace, key, fallbackValue, clb /* unused callback */, opts);
      }
    }

    // write to store to avoid resending
    if (!languages || !languages[0]) return;
    this.store.addResource(languages[0], namespace, key, fallbackValue);
  }
}

export default Connector;
