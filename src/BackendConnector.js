import { isString, callbackApiOf } from './utils.js';
import baseLogger from './logger.js';
import EventEmitter from './EventEmitter.js';

// A failed load stays in the state, so it is not read again until a reload. Languages and namespaces can
// come from requests (a server's language detection, i18next-http-middleware's getResourcesHandler), so
// only the most recent failures stay: one entry per made-up value would grow without end.
const maxFailedLoads = 1000;

// Reads are not stopped synchronously (the backend owns the request): a cancelled read is marked and its
// answer is dropped when it arrives. Named after the DOM error code a cancelled fetch reports.
const cancellationError = () => {
  const err = new Error('loading was cancelled');
  err.name = 'AbortError';
  return err;
};

const removePending = (q, name) => {
  if (q.pending[name] !== undefined) {
    delete q.pending[name];
    q.pendingCount--;
    return true;
  }
  return false;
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
    // per bundle, the attempt number of its most recent read. Bumped when a reload or a cancellation
    // starts a new attempt for the bundle: the answer of an earlier attempt is stale and is dropped,
    // so it cannot commit over a newer snapshot. Numbers stay per bundle, so repeated loads of other
    // bundles never make a fresh answer look stale.
    this.readAttempt = {};
    // per `lng|ns`, how many not-yet-settled queues are waiting on its read. A read is only killed
    // when the last waiter cancels; while another queue still waits, the answer must keep serving it.
    this.waiters = {};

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

  // drops one waiter reference for a name and forgets the count when the last queue settled
  releaseWaiter(name) {
    if (this.waiters[name] === undefined) return;
    this.waiters[name] -= 1;
    if (this.waiters[name] <= 0) delete this.waiters[name];
  }

  queueLoad(languages, namespaces, options, callback) {
    // find what needs to be loaded
    const toLoad = {};
    const pending = {};
    const toLoadLanguages = {};
    const toLoadNamespaces = {};

    languages.forEach((lng) => {
      let hasAllNamespaces = true;

      namespaces.forEach((ns) => {
        const name = `${lng}|${ns}`;

        if (options.reload) {
          // a reload always starts a fresh read, even while an earlier read of the same bundle is
          // still in flight: that earlier answer becomes stale (see readAttempt) and is dropped
          this.state[name] = 1; // pending
          hasAllNamespaces = false;
          if (pending[name] === undefined) pending[name] = true;
          if (toLoad[name] === undefined) toLoad[name] = true;
          if (toLoadNamespaces[ns] === undefined) toLoadNamespaces[ns] = true;
        } else if (this.store.hasResourceBundle(lng, ns)) {
          this.state[name] = 2; // loaded
        } else if (this.state[name] < 0) {
          // nothing to do for err; a reload tries again
        } else if (this.state[name] === 1) {
          if (pending[name] === undefined) pending[name] = true;
        } else {
          this.state[name] = 1; // pending

          hasAllNamespaces = false;

          if (pending[name] === undefined) pending[name] = true;
          if (toLoad[name] === undefined) toLoad[name] = true;
          if (toLoadNamespaces[ns] === undefined) toLoadNamespaces[ns] = true;
        }
      });

      if (!hasAllNamespaces) toLoadLanguages[lng] = true;
    });

    if (Object.keys(toLoad).length || Object.keys(pending).length) {
      // every queued name gains a waiter; it loses it when the queue settles (see loaded()) or is
      // cancelled (see cancelLoading()). A name shared by two queues counts twice.
      Object.keys(pending).forEach((name) => {
        this.waiters[name] = (this.waiters[name] || 0) + 1;
      });
      this.queue.push({
        pending,
        pendingCount: Object.keys(pending).length,
        // per name, the read attempt this queue was built from: an answer from an older attempt
        // (a reload superseded the read) must not settle this queue
        attempts: Object.fromEntries(
          Object.keys(pending).map((n) => [n, this.readAttempt[n] || 0]),
        ),
        // answers are staged here, keyed by `lng|ns`; they reach the store in one commit when the
        // whole queue settles
        staged: {},
        // every name that settles (including failed reads), for the consolidated 'loaded' event
        settled: {},
        errors: [],
        callback,
        reload: !!options.reload,
        cancelled: false,
      });
    }

    return {
      toLoad: Object.keys(toLoad),
      pending: Object.keys(pending),
      toLoadLanguages: Object.keys(toLoadLanguages),
      toLoadNamespaces: Object.keys(toLoadNamespaces),
    };
  }

  // Cancels queued and in-flight reads for the given `lng|ns` names (all of them without an argument).
  // Every queue containing a cancelled name settles at once with an AbortError and publishes nothing.
  // A read another, not cancelled queue still waits on is kept alive: its answer settles that other
  // queue. A read whose last waiter disappears is dead; its late answer settles no queue.
  cancelLoading(names) {
    const wanted = names ? new Set([].concat(names)) : null;
    const matches = (name) => !wanted || wanted.has(name);
    const hitQueues = [];

    this.queue.forEach((q) => {
      if (q.done || q.cancelled) return;
      const hit = Object.keys(q.pending).filter(matches);
      if (hit.length) hitQueues.push({ q, hit });
    });

    if (!hitQueues.length) return;

    // release a waiter for every (queue, name) pair that a cancelled read covered
    const cancelledNames = new Set();
    hitQueues.forEach(({ q, hit }) => {
      q.cancelled = true;
      hit.forEach((name) => {
        cancelledNames.add(name);
        this.releaseWaiter(name);
      });
    });

    // a read nobody waits on anymore must be read again on the next load, like one that never
    // reached the backend; its late answer settles no queue (the cancelled queue was removed)
    cancelledNames.forEach((name) => {
      if (this.waiters[name] === undefined && this.state[name] === 1) this.state[name] = 0;
    });

    const thrown = [];
    hitQueues.forEach(({ q, hit }) => {
      // one AbortError per cancelled name, mirroring the per-read error entries of a failed load
      hit.forEach(() => q.errors.push(cancellationError()));
      q.done = true;
      try {
        q.callback(q.errors);
      } catch (e) {
        thrown.push(e);
      }
    });
    this.queue = this.queue.filter((q) => !q.done);

    if (thrown.length) throw thrown[0];
  }

  loaded(name, err, data, attempt = 0) {
    const s = name.split('|');
    const lng = s[0];
    const ns = s[1];

    // the queues still waiting on this exact read attempt. A reload that superseded the read bumps
    // the attempt of the queues it creates, so the older answer matches none of them; neither does
    // an answer arriving after every queue already settled. Such an answer touches nothing.
    const consumers = this.queue.filter(
      (q) => q.pending[name] !== undefined && attempt >= (q.attempts[name] || 0),
    );
    if (!consumers.length) return;

    if (err) this.emit('failedLoading', lng, ns, err);

    // set loaded
    this.state[name] = err ? -1 : 2;
    if (err && data) this.state[name] = 0;
    this.failed.delete(name);
    if (err) {
      this.failed.add(name);
      if (this.failed.size > maxFailedLoads) {
        const oldest = this.failed.values().next().value;
        this.failed.delete(oldest);
        // forget it unless it is being read again: a later load reads it again
        if (this.state[oldest] < 1) delete this.state[oldest];
      }
    }

    // consolidated loading done in this run - only emit once for a loaded namespace
    const loaded = {};
    // an error thrown by a callback: the other callbacks and the loaded event still run, then it is thrown on
    const thrown = [];
    // the queues that settle with this answer; their staged data is committed together afterwards
    const settlingQueues = [];

    // callback if ready
    consumers.forEach((q) => {
      removePending(q, name);
      this.releaseWaiter(name);

      if (err) q.errors.push(err);
      // every settled name, failed or not, for the consolidated 'loaded' event; only successful
      // answers carry data to be staged for the snapshot commit
      q.settled[name] = { lng, ns };
      if (!err && data) q.staged[name] = { lng, ns, data };

      if (q.pendingCount === 0 && !q.done) {
        // only do once per loaded -> this.emit('loaded', q.loaded); every settled name is listed,
        // including a failed one, matching the event payload of earlier versions
        Object.values(q.settled).forEach((entry) => {
          // hasOwnProperty: a language code from a request can name an inherited property
          if (!Object.prototype.hasOwnProperty.call(loaded, entry.lng)) loaded[entry.lng] = {};
          if (loaded[entry.lng][entry.ns] === undefined) loaded[entry.lng][entry.ns] = true;
        });

        q.done = true;
        settlingQueues.push(q);
      }
    });

    // publish the snapshots before any callback runs. Every settled queue commits its successful
    // bundles in one store update, so by the time a callback calls t() the published snapshot is
    // visible. A bundle whose read failed is simply not in the staging area: the previous bundle
    // (or its absence) stays in place instead of being half replaced. That distinction matters for
    // a reload, which replaces the whole bundle: a failed reload leaves the old translation intact,
    // while the successful bundles of the same batch still become visible as they always have -
    // a missing fallback language is a normal part of the fallback chain, not a reason to hide the
    // languages that did load.
    const bundles = [];
    const seen = new Set();
    settlingQueues.forEach((q) => {
      Object.keys(q.staged).forEach((key) => {
        // a bundle shared with a queue that settled earlier is simply written again with the same
        // data (the merge is idempotent); dedup within this single commit is enough
        if (seen.has(key)) return;
        seen.add(key);
        const { lng: bundleLng, ns: bundleNs, data: bundleData } = q.staged[key];
        bundles.push({ lng: bundleLng, ns: bundleNs, resources: bundleData, replace: q.reload });
      });
    });
    if (bundles.length) this.store.commitBundles(bundles);

    // callbacks after the commit, as in the single-bundle write order of earlier versions: resources
    // are visible when the callback (or the promise it resolves) runs
    settlingQueues.forEach((q) => {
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

    // done queues are removed once here, not filtered out on every answer: a load with thousands of
    // namespaces would otherwise scan the whole queue list for every answer (O(n^2))
    if (settlingQueues.length) this.queue = this.queue.filter((q) => !q.done);

    // emit consolidated loaded event, after the callbacks as in earlier versions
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

    const toLoad = this.queueLoad(languages, namespaces, options, callback);
    if (!toLoad.toLoad.length) {
      if (!toLoad.pending.length) callback(); // nothing to load and no pendings...callback now
      return null; // pendings will trigger callback
    }

    // a reload starts a new attempt for every bundle it reads: the answers of reads still in flight
    // from the previous attempt are stale and get dropped when they arrive
    if (options.reload) {
      toLoad.toLoad.forEach((name) => {
        this.readAttempt[name] = (this.readAttempt[name] || 0) + 1;
      });
    }

    // A synchronous backend calls back inside loadOne, so an error thrown by a callback or a loaded
    // listener lands here: the other namespaces are still read, then the first error is thrown on
    let thrown;
    toLoad.toLoad.forEach((name) => {
      try {
        this.loadOne(name);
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

  loadOne(name, prefix = '') {
    const s = name.split('|');
    const lng = s[0];
    const ns = s[1];
    const attempt = this.readAttempt[name] || 0;

    this.read(lng, ns, 'read', undefined, undefined, (err, data) => {
      if (err) this.logger.warn(`${prefix}loading namespace ${ns} for language ${lng} failed`, err);
      if (!err && data)
        this.logger.log(`${prefix}loaded namespace ${ns} for language ${lng}`, data);

      // the read was started under this attempt: loaded() drops the answer if a reload or a
      // cancellation superseded it in the meantime
      this.loaded(name, err, data, attempt);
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
