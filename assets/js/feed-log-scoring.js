/* ============================================================================
 * feed-log-scoring.js — the Official Scoring log (separate section).
 *
 * Official-scorer pending rulings and official scoring changes are logged here,
 * in their own storage keys and on their own page (scoring.html). They are
 * deliberately NOT mixed into the Replay Feed's alert log:
 *
 *   - the alert feed may be cleared, filtered or re-rendered at any time and
 *     the scoring record must survive that;
 *   - a scoring change often lands minutes or hours after the play, while the
 *     review alert lands at the moment of the challenge, so the two lists have
 *     different shapes and different ordering rules;
 *   - a bug or a rate-limit pause in one must not cost the other its history.
 *
 * Persistence layers, both optional and both fail-open:
 *   1. localStorage, 30 dates x 2000 rows (bigger retention than the alert log
 *      because scoring records are the ones that get reviewed later).
 *   2. The optional server bridge (POST /api/feed-log/scoring) when server.mjs
 *      is running. On GitHub Pages these calls fail and are ignored.
 *
 * Every stored row is a plain JSON object; anything malformed is dropped with
 * a console warning rather than repaired by guesswork.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var PREFIX = 'livpbp_scoring_log_';
  var MAX_DATES = 30;
  var MAX_ROWS = 2000;
  var SAVE_COALESCE_MS = 800;

  function empty(dateStr) {
    return {
      v: 1,
      date: dateStr,
      savedAt: Date.now(),
      rows: [],
    };
  }

  function normalize(payload, dateStr) {
    if (!payload || typeof payload !== 'object') return empty(dateStr);
    var rows = Array.isArray(payload.rows) ? payload.rows.filter(function (row) {
      return row && typeof row === 'object' &&
        typeof row.id === 'string' && String(row.id).length > 0;
    }) : [];
    var byId = {};
    rows.forEach(function (row) {
      var prev = byId[row.id];
      byId[row.id] = prev && global.FeedOrder ? FeedOrder.mergeRow(prev, row) : (prev || row);
    });
    var merged = Object.keys(byId).map(function (k) { return byId[k]; });
    merged = global.FeedOrder ? FeedOrder.sortRows(merged) : merged;
    return {
      v: 1,
      date: dateStr,
      savedAt: typeof payload.savedAt === 'number' ? payload.savedAt : Date.now(),
      rows: merged.slice(0, MAX_ROWS),
    };
  }

  function readLocal(dateStr) {
    try {
      var raw = global.localStorage && localStorage.getItem(PREFIX + dateStr);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.rows)) {
        console.warn('ScoringLog: malformed log for', dateStr, '— dropped');
        return null;
      }
      return normalize(parsed, dateStr);
    } catch (err) {
      console.warn('ScoringLog: failed to parse log for', dateStr, err);
      return null;
    }
  }

  function prune() {
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
      keys.sort().reverse();
      keys.slice(MAX_DATES).forEach(function (k) { localStorage.removeItem(k); });
    } catch (err) {
      console.warn('ScoringLog: prune failed', err);
    }
  }

  function writeLocal(log) {
    try {
      localStorage.setItem(PREFIX + log.date, JSON.stringify(normalize(log, log.date)));
      prune();
      return true;
    } catch (err) {
      console.warn('ScoringLog: failed to save', log.date, err);
      return false;
    }
  }

  var saveTimer = null;
  var pending = null;
  var serverOk = null;

  function pushToServer(log) {
    if (serverOk !== true) return;
    pending = log;
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      var payload = pending;
      pending = null;
      if (!payload) return;
      try {
        fetch('/api/feed-log/scoring', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify(payload),
        }).catch(function () { /* static hosting */ });
      } catch (err) { /* static hosting */ }
    }, SAVE_COALESCE_MS);
  }

  /** Probe the optional server bridge once; never blocks the page. */
  function probeServer(dateStr) {
    if (serverOk !== null) return Promise.resolve(serverOk);
    var done = fetch('/api/feed-log/scoring?date=' + encodeURIComponent(dateStr), {
      headers: { Accept: 'application/json' },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (payload) {
      serverOk = !!(payload && payload.v === 1);
      return payload;
    }).catch(function () {
      serverOk = false;
      return null;
    });
    return done;
  }

  /**
   * Load a date. Returns the local copy immediately (so the page paints from
   * disk) and calls `onMerged` when the optional server copy arrives.
   */
  function loadDate(dateStr, onMerged) {
    var local = readLocal(dateStr) || empty(dateStr);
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

  function mergeLogs(a, b) {
    var base = normalize(a || {}, (a && a.date) || (b && b.date) || '');
    var incoming = normalize(b || {}, base.date);
    var byId = {};
    base.rows.concat(incoming.rows).forEach(function (row) {
      var prev = byId[row.id];
      byId[row.id] = global.FeedOrder ? FeedOrder.mergeRow(prev, row) : (prev || row);
    });
    var merged = empty(base.date);
    merged.rows = (global.FeedOrder
      ? FeedOrder.sortRows(Object.keys(byId).map(function (k) { return byId[k]; }))
      : Object.keys(byId).map(function (k) { return byId[k]; })
    ).slice(0, MAX_ROWS);
    merged.savedAt = Date.now();
    return merged;
  }

  /** Add/refresh rows and persist. Returns the saved envelope. */
  function record(dateStr, rows) {
    var current = readLocal(dateStr) || empty(dateStr);
    var merged = mergeLogs(current, { v: 1, date: dateStr, rows: rows || [] });
    return saveDate(dateStr, merged);
  }

  global.ScoringLog = {
    loadDate: loadDate,
    saveDate: saveDate,
    mergeLogs: mergeLogs,
    normalize: normalize,
    record: record,
    readLocal: readLocal,
    PREFIX: PREFIX,
    MAX_ROWS: MAX_ROWS,
    MAX_DATES: MAX_DATES,
  };
})(window);
