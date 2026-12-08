/* ============================================================================
 * feed-log.js — persistence for every tracked Replay-Feed entry.
 *
 * Two layers, both optional and both fail-open:
 *   1. localStorage (always available on GitHub Pages, survives refresh and
 *      later visits; newest seven dates kept, 500 most-recent rows per date).
 *   2. The optional Node persistence server in server.mjs
 *      (POST/GET /api/feed-log + GET /api/feed-log/stream). On static hosting
 *      these requests simply fail and are ignored.
 *
 * The stored envelope matches the server's contract:
 *   { v: 1, date, savedAt, entries, order, snapshots, irregularities,
 *     grace, settled }
 * Anything malformed is dropped with a console warning rather than guessed.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var PREFIX = 'livpbp_feed_log_';
  var MAX_DATES = 7;
  var MAX_ROWS = 500;
  var SAVE_COALESCE_MS = 1000;

  function emptyLog(dateStr) {
    return {
      v: 1,
      date: dateStr,
      savedAt: Date.now(),
      entries: [],
      order: [],
      snapshots: {},
      gameStates: {},
      irregularities: {},
      grace: {},
      settled: [],
    };
  }

  function cleanText(val) {
    if (typeof val !== 'string') return val;
    return (global.UI && typeof global.UI.sanitizeBloat === 'function')
      ? global.UI.sanitizeBloat(val)
      : val;
  }

  function sanitizeRow(row) {
    if (!row || typeof row !== 'object') return row;
    var copy = Object.assign({}, row);
    if (typeof copy.note === 'string') copy.note = cleanText(copy.note);
    if (typeof copy.detail === 'string') copy.detail = cleanText(copy.detail);
    return copy;
  }

  function parsedTime(value) {
    if (typeof value !== 'string' || !value) return null;
    var parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Only source-provided event time controls row position. Unknown event times
  // sort last; observedAt is never substituted into the feed chronology.
  function eventSortTime(row) {
    if (!row || (row.timestampSource !== 'about.endTime' &&
      row.timestampSource !== 'about.startTime' &&
      row.timestampSource !== 'playEvent')) return null;
    return parsedTime(row.anchorTimestamp || row.timestamp);
  }

  function observationTime(row) {
    var observedAt = parsedTime(row && row.observedAt);
    return observedAt === null ? parsedTime(row && row.timestamp) : observedAt;
  }

  function newestFirst(a, b) {
    var timeA = eventSortTime(a);
    var timeB = eventSortTime(b);
    if (timeA !== timeB) return (timeB === null ? -Infinity : timeB) -
      (timeA === null ? -Infinity : timeA);
    if (global.Reviews && typeof global.Reviews.compareEntries === 'function') {
      return global.Reviews.compareEntries(a, b);
    }
    // Deterministic ties prevent repaint order from depending on object-key order.
    return String(a.id || '').localeCompare(String(b.id || ''));
  }

  function mergeRowPair(prev, row) {
    var incomingNewer = !prev || (observationTime(row) || 0) >= (observationTime(prev) || 0) ||
      (prev.inProgress === true && row.inProgress === false);
    if (!prev) return sanitizeRow(row);
    var older = incomingNewer ? prev : row;
    var newer = incomingNewer ? row : prev;
    var out = Object.assign({}, older, newer);
    // Keep immutable official anchorTimestamp so an entry never jumps when resolved.
    if (older.anchorTimestamp && parsedTime(older.anchorTimestamp) !== null) {
      out.anchorTimestamp = older.anchorTimestamp;
    }
    // Preserve live-observed pre-review state once captured.
    if (older.beforeState && older.beforeState.observedLive &&
        !(newer.beforeState && newer.beforeState.observedLive)) {
      out.beforeState = older.beforeState;
    }
    // Preserve multi-step history when present.
    if (Array.isArray(older.history) && (!Array.isArray(newer.history) || older.history.length > newer.history.length)) {
      out.history = older.history;
    }
    return sanitizeRow(out);
  }

  function normalize(payload, dateStr) {
    if (!payload || typeof payload !== 'object') return emptyLog(dateStr);
    var entries = Array.isArray(payload.entries) ? payload.entries.filter(function (row) {
      return row && typeof row === 'object' && typeof row.id === 'string';
    }) : [];
    var byId = {};
    entries.forEach(function (row) {
      byId[row.id] = mergeRowPair(byId[row.id], row);
    });
    var deduped = Object.keys(byId).map(function (id) { return byId[id]; });
    deduped.sort(newestFirst);
    return {
      v: 1,
      date: dateStr,
      savedAt: typeof payload.savedAt === 'number' ? payload.savedAt : Date.now(),
      entries: deduped.slice(0, MAX_ROWS),
      order: Array.isArray(payload.order) ? payload.order : [],
      snapshots: (payload.snapshots && typeof payload.snapshots === 'object') ? payload.snapshots : {},
      gameStates: (payload.gameStates && typeof payload.gameStates === 'object') ? payload.gameStates : {},
      irregularities: (payload.irregularities && typeof payload.irregularities === 'object')
        ? payload.irregularities : {},
      grace: (payload.grace && typeof payload.grace === 'object') ? payload.grace : {},
      settled: Array.isArray(payload.settled) ? payload.settled : [],
    };
  }

  function readLocal(dateStr) {
    try {
      var raw = localStorage.getItem(PREFIX + dateStr);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) {
        console.warn('FeedLog: malformed log for', dateStr, '— dropped');
        return null;
      }
      return normalize(parsed, dateStr);
    } catch (err) {
      console.warn('FeedLog: failed to parse log for', dateStr, err);
      return null;
    }
  }

  function compactSnapshots(snaps) {
    var out = {};
    Object.keys(snaps || {}).forEach(function (pk) {
      var s = snaps[pk];
      if (!s || !s.plays) return;
      var plays = {};
      Object.keys(s.plays).forEach(function (ab) {
        var p = Object.assign({}, s.plays[ab]);
        delete p.pitchEvents;
        plays[ab] = p;
      });
      out[pk] = Object.assign({}, s, { plays: plays });
    });
    return out;
  }

  function writeLocal(log) {
    var norm = normalize(log, log.date);
    try {
      localStorage.setItem(PREFIX + log.date, JSON.stringify(norm));
      pruneOldDates();
      return true;
    } catch (err) {
      try {
        pruneOldDates();
        norm.snapshots = compactSnapshots(norm.snapshots);
        localStorage.setItem(PREFIX + log.date, JSON.stringify(norm));
        return true;
      } catch (err2) {
        console.warn('FeedLog: failed to save log for', log.date, err2);
        return false;
      }
    }
  }

  function pruneOldDates() {
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
      keys.sort().reverse();
      keys.slice(MAX_DATES).forEach(function (k) { localStorage.removeItem(k); });
    } catch (err) {
      console.warn('FeedLog: prune failed', err);
    }
  }

  /** Merge by entry id; source event-time orders rows, observation-time picks updates. */
  function mergeLogs(a, b) {
    var base = normalize(a || {}, (a && a.date) || (b && b.date) || '');
    var incoming = normalize(b || {}, base.date);
    var byId = {};
    base.entries.concat(incoming.entries).forEach(function (row) {
      byId[row.id] = mergeRowPair(byId[row.id], row);
    });
    var merged = emptyLog(base.date);
    merged.entries = Object.keys(byId).map(function (k) { return byId[k]; });
    merged.entries.sort(newestFirst);
    merged.entries = merged.entries.slice(0, MAX_ROWS);
    merged.order = base.order.concat(incoming.order.filter(function (k) {
      return base.order.indexOf(k) === -1;
    }));
    merged.snapshots = Object.assign({}, incoming.snapshots, base.snapshots);
    merged.gameStates = Object.assign({}, base.gameStates, incoming.gameStates);
    merged.irregularities = Object.assign({}, incoming.irregularities, base.irregularities);
    merged.grace = Object.assign({}, incoming.grace, base.grace);
    merged.settled = base.settled.concat(incoming.settled.filter(function (k) {
      return base.settled.indexOf(k) === -1;
    }));
    merged.savedAt = Date.now();
    return merged;
  }

  /* ---------------------------------------------------------- server bridge */

  // Same-origin persistence endpoints. On GitHub Pages (static hosting) these
  // 404/throw and are ignored; the localStorage layer keeps working.
  var serverAvailable = null; // null = unknown, true/false after first probe
  var saveTimer = null;
  var pendingLog = null;
  var stream = null;
  var streamDate = null;
  var listeners = [];

  function endpoint(pathname) {
    return pathname;
  }

  function probeServer(dateStr) {
    if (serverAvailable !== null) return Promise.resolve(serverAvailable);
    return fetch(endpoint('/api/feed-log?date=' + encodeURIComponent(dateStr)), {
      headers: { Accept: 'application/json' },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (payload) {
      serverAvailable = !!(payload && payload.v === 1);
      return payload;
    }).catch(function () {
      serverAvailable = false;
      return null;
    });
  }

  function pushToServer(log) {
    pendingLog = log;
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      var payload = pendingLog;
      pendingLog = null;
      if (!payload || serverAvailable !== true) return;
      fetch(endpoint('/api/feed-log'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      }).catch(function () { /* static hosting: ignore */ });
    }, SAVE_COALESCE_MS);
  }

  /**
   * Subscribe to the server's live push. `onUpdate(log)` receives the merged
   * envelope. Returns an unsubscribe function; a no-op on static hosting.
   */
  function subscribe(dateStr, onUpdate) {
    listeners.push(onUpdate);
    if (typeof EventSource === 'undefined') return function () {};
    if (stream && streamDate === dateStr) return function () {};
    if (serverAvailable !== true) return function () {};
    if (stream) { try { stream.close(); } catch (err) { /* ignore */ } }
    streamDate = dateStr;
    try {
      stream = new EventSource(endpoint('/api/feed-log/stream?date=' + encodeURIComponent(dateStr)));
      stream.addEventListener('feed-log', function (ev) {
        try {
          var log = normalize(JSON.parse(ev.data), dateStr);
          listeners.forEach(function (fn) { fn(log); });
        } catch (err) {
          console.warn('FeedLog: bad stream frame dropped', err);
        }
      });
      stream.addEventListener('error', function () {
        // EventSource reconnects on its own (server sends retry: 3000).
      });
    } catch (err) {
      console.warn('FeedLog: EventSource unavailable', err);
    }
    return function () {
      if (stream) { try { stream.close(); } catch (err) { /* ignore */ } }
      stream = null;
      streamDate = null;
    };
  }

  /* ---------------------------------------------------------------- public */

  /**
   * Load a date's log. Local first (fast, always available), then the server
   * (asynchronous merge, when one is running).
   */
  function loadDate(dateStr, onMerged) {
    var local = readLocal(dateStr) || emptyLog(dateStr);
    probeServer(dateStr).then(function (remote) {
      if (!remote) {
        if (typeof onMerged === 'function') onMerged(local);
        return;
      }
      var merged = mergeLogs(local, remote);
      writeLocal(merged);
      if (typeof onMerged === 'function') onMerged(merged);
    });
    return local;
  }

  function saveDate(dateStr, log) {
    var envelope = normalize(log, dateStr);
    envelope.savedAt = Date.now();
    writeLocal(envelope);
    pushToServer(envelope);
    return envelope;
  }

  global.FeedLog = {
    loadDate: loadDate,
    saveDate: saveDate,
    mergeLogs: mergeLogs,
    normalize: normalize,
    subscribe: subscribe,
    probeServer: probeServer,
    isServerAvailable: function () { return serverAvailable === true; },
    PREFIX: PREFIX,
    MAX_ROWS: MAX_ROWS,
    MAX_DATES: MAX_DATES,
  };
})(window);
