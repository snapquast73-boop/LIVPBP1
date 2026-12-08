/* ============================================================================
 * scoring-log.js — DECOUPLED persistent storage for Official Scorer Ruling
 * Pending (`os_ruling_pending_primary` / `os_ruling_pending_prior`) and
 * Official Scoring Changes.
 *
 * Intentionally uses its own isolated `localStorage` key prefix
 * (`livpbp_scoring_log_YYYY-MM-DD`) and optional `/api/scoring-log` server route,
 * completely separate from `FeedLog` (`livpbp_feed_log_*`) so edits, exports,
 * filtering, or clears here can NEVER disrupt the Replay Feed alert system.
 *
 * Retention: up to 30 dates, 1,000 rows per date, plus JSON/CSV export and
 * JSON import for full-season archival across refreshes or browsers.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var PREFIX = 'livpbp_scoring_log_';
  var FEED_LOG_PREFIX = 'livpbp_feed_log_';
  var MAX_DATES = 30;
  var MAX_ROWS = 1000;
  var SAVE_COALESCE_MS = 1000;

  var serverAvailable = null;
  var saveTimer = null;
  var pendingPayload = null;

  function parseIsoMs(iso) {
    if (!iso) return -Infinity;
    var ms = Date.parse(String(iso));
    return Number.isFinite(ms) ? ms : -Infinity;
  }

  function sanitizeText(str) {
    if (global.UI && typeof global.UI.sanitizeBloat === 'function') {
      return global.UI.sanitizeBloat(str);
    }
    return String(str || '')
      .replace(/Official payload:\s*reviewType[^.\n]*\.?/gi, '')
      .replace(/Before-review score was not observed for\s+[^\n.]*(?:\([^)]*\))?\.?/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function emptyStore(dateStr) {
    return {
      v: 1,
      kind: 'scoring_log',
      date: dateStr,
      savedAt: Date.now(),
      entries: [],
      snapshots: {},
      grace: {},
      lastChangesCheck: '',
    };
  }

  function compareByEventTime(a, b) {
    if (global.Reviews && typeof global.Reviews.compareEntries === 'function') {
      return global.Reviews.compareEntries(a, b);
    }
    var ta = parseIsoMs((a && (a.anchorTimestamp || a.eventTimestamp || a.timestamp)) || '');
    var tb = parseIsoMs((b && (b.anchorTimestamp || b.eventTimestamp || b.timestamp)) || '');
    if (tb !== ta) return tb > ta ? 1 : -1;
    var ida = String((a && a.id) || '');
    var idb = String((b && b.id) || '');
    return ida < idb ? -1 : (ida > idb ? 1 : 0);
  }

  function compareByDetectedTime(a, b) {
    var ta = parseIsoMs((a && (a.feedTimeStamp || a.detectedAt || a.resolvedAt || a.timestamp)) || '');
    var tb = parseIsoMs((b && (b.feedTimeStamp || b.detectedAt || b.resolvedAt || b.timestamp)) || '');
    if (tb !== ta) return tb > ta ? 1 : -1;
    return compareByEventTime(a, b);
  }

  function batterName(row) {
    if (!row) return '';
    if (typeof row.batter === 'string') return row.batter;
    if (row.batter && row.batter.name) return row.batter.name;
    if (row.afterState && row.afterState.batter) return row.afterState.batter;
    if (row.beforeState && row.beforeState.batter) return row.beforeState.batter;
    return '';
  }

  function pitcherName(row) {
    if (!row) return '';
    if (typeof row.pitcher === 'string') return row.pitcher;
    if (row.pitcher && row.pitcher.name) return row.pitcher.name;
    if (row.afterState && row.afterState.pitcher) return row.afterState.pitcher;
    if (row.beforeState && row.beforeState.pitcher) return row.beforeState.pitcher;
    return '';
  }

  function normalizeRow(row) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') return null;
    if (row.category !== 'os_pending' && row.category !== 'scoring_change') return null;
    var copy = Object.assign({}, row);
    copy.batterName = copy.batterName || batterName(copy);
    copy.pitcherName = copy.pitcherName || pitcherName(copy);
    if (typeof copy.note === 'string') copy.note = sanitizeText(copy.note);
    if (typeof copy.detail === 'string') copy.detail = sanitizeText(copy.detail);
    if (copy.category === 'os_pending') {
      copy.status = copy.status || (copy.inProgress === false ? 'resolved' : 'pending');
      copy.inProgress = copy.status !== 'resolved';
    } else {
      copy.status = copy.fromPending ? 'resolved_pending' : 'changed';
      copy.inProgress = false;
    }
    copy.eventTimestamp = copy.eventTimestamp || copy.timestamp || '';
    copy.timestamp = copy.eventTimestamp;
    return copy;
  }

  function mergeRow(prev, incoming) {
    var a = normalizeRow(prev);
    var b = normalizeRow(incoming);
    if (!a) return b;
    if (!b) return a;

    // Pending -> resolved wins; for scoring changes append to history chain.
    var bWins;
    if (a.category === 'os_pending' && b.category === 'os_pending') {
      if (a.status === 'pending' && b.status === 'resolved') bWins = true;
      else if (a.status === 'resolved' && b.status === 'pending') bWins = false;
      else bWins = parseIsoMs(b.resolvedAt || b.detectedAt || b.timestamp) >=
        parseIsoMs(a.resolvedAt || a.detectedAt || a.timestamp);
    } else {
      bWins = parseIsoMs(b.feedTimeStamp || b.detectedAt || b.timestamp) >=
        parseIsoMs(a.feedTimeStamp || a.detectedAt || a.timestamp);
    }

    var winner = bWins ? Object.assign({}, a, b) : Object.assign({}, b, a);
    if (a.anchorTimestamp) winner.anchorTimestamp = a.anchorTimestamp;
    if (a.beforeState) winner.beforeState = a.beforeState;
    if (a.firstObservedAt) winner.firstObservedAt = a.firstObservedAt;

    if (winner.category === 'scoring_change' && a.to && b.to &&
      a.to.eventType !== b.to.eventType) {
      var earlier = bWins ? a : b;
      var later = bWins ? b : a;
      var hist = Array.isArray(earlier.history) ? earlier.history.slice() : [];
      if (!hist.length && earlier.from) {
        hist.push({
          event: earlier.from.event || '',
          eventType: earlier.from.eventType || '',
          description: earlier.from.description || '',
          at: earlier.feedTimeStamp || earlier.detectedAt || earlier.timestamp || '',
        });
      }
      var last = hist[hist.length - 1];
      if (!last || last.eventType !== earlier.to.eventType) {
        hist.push({
          event: earlier.to.event || '',
          eventType: earlier.to.eventType || '',
          description: earlier.to.description || '',
          at: earlier.feedTimeStamp || earlier.detectedAt || earlier.timestamp || '',
        });
      }
      hist.push({
        event: later.to.event || '',
        eventType: later.to.eventType || '',
        description: later.to.description || '',
        at: later.feedTimeStamp || later.detectedAt || later.timestamp || '',
      });
      winner.history = hist;
      if (earlier.from) winner.from = earlier.from;
      if (earlier.beforeState) winner.beforeState = earlier.beforeState;
    }
    return winner;
  }

  /**
   * Cross-link resolved pending rulings: if a play previously logged as
   * `os_pending` now has a completed official classification on the same
   * `gamePk:atBatIndex` (either via a `scoring_change` row or snapshot), mark
   * that pending entry `status: 'resolved'` with exact before/after wording.
   */
  function reconcilePending(entries, snapshots) {
    var changeByPlay = {};
    entries.forEach(function (r) {
      if (r.category === 'scoring_change' && r.gamePk !== null && r.atBatIndex !== null) {
        changeByPlay[r.gamePk + ':' + r.atBatIndex] = r;
      }
    });
    return entries.map(function (r) {
      if (r.category !== 'os_pending' || r.status === 'resolved') return r;
      var pKey = r.gamePk + ':' + r.atBatIndex;
      var ch = changeByPlay[pKey];
      var snapPlay = snapshots && snapshots[String(r.gamePk)] && snapshots[String(r.gamePk)].plays
        ? snapshots[String(r.gamePk)].plays[String(r.atBatIndex)] : null;
      if (ch && ch.to && ch.to.eventType) {
        var resolvedCopy = Object.assign({}, r, {
          status: 'resolved',
          inProgress: false,
          outcome: 'Resolved: ' + (ch.to.event || ch.to.eventType),
          to: ch.to,
          afterState: ch.afterState || r.afterState || null,
          resolvedAt: ch.feedTimeStamp || ch.detectedAt || new Date().toISOString(),
        });
        var t0 = parseIsoMs(r.eventTimestamp || r.firstObservedAt);
        var t1 = parseIsoMs(resolvedCopy.resolvedAt);
        if (Number.isFinite(t0) && Number.isFinite(t1) && t1 >= t0) {
          resolvedCopy.pendingDurationSec = Math.round((t1 - t0) / 1000);
        }
        return resolvedCopy;
      }
      if (snapPlay && !snapPlay.hasPendingRuling && snapPlay.eventType) {
        var resolvedSnap = Object.assign({}, r, {
          status: 'resolved',
          inProgress: false,
          outcome: 'Resolved: ' + (snapPlay.event || snapPlay.eventType),
          to: {
            event: snapPlay.event || '',
            eventType: snapPlay.eventType || '',
            isOut: snapPlay.isOut === true,
            description: snapPlay.description || '',
          },
          scoreActual: { away: snapPlay.awayScore, home: snapPlay.homeScore },
          resolvedAt: (snapshots[String(r.gamePk)] && snapshots[String(r.gamePk)].feedTimeStamp) ||
            new Date().toISOString(),
        });
        return resolvedSnap;
      }
      return r;
    });
  }

  function normalize(payload, dateStr) {
    if (!payload || typeof payload !== 'object') return emptyStore(dateStr);
    var rawEntries = Array.isArray(payload.entries) ? payload.entries : [];
    var byId = {};
    rawEntries.forEach(function (row) {
      var clean = normalizeRow(row);
      if (!clean) return;
      byId[clean.id] = byId[clean.id] ? mergeRow(byId[clean.id], clean) : clean;
    });
    var snapshots = (payload.snapshots && typeof payload.snapshots === 'object')
      ? payload.snapshots : {};
    var deduped = reconcilePending(
      Object.keys(byId).map(function (k) { return byId[k]; }),
      snapshots
    );
    deduped.sort(compareByEventTime);
    return {
      v: 1,
      kind: 'scoring_log',
      date: dateStr || payload.date || '',
      savedAt: typeof payload.savedAt === 'number' ? payload.savedAt : Date.now(),
      entries: deduped.slice(0, MAX_ROWS),
      snapshots: snapshots,
      grace: (payload.grace && typeof payload.grace === 'object') ? payload.grace : {},
      lastChangesCheck: typeof payload.lastChangesCheck === 'string' ? payload.lastChangesCheck : '',
    };
  }

  function mergeStores(a, b) {
    var dateStr = (a && a.date) || (b && b.date) || '';
    var base = normalize(a || {}, dateStr);
    var inc = normalize(b || {}, dateStr);
    var byId = {};
    base.entries.forEach(function (r) { byId[r.id] = r; });
    inc.entries.forEach(function (r) {
      byId[r.id] = byId[r.id] ? mergeRow(byId[r.id], r) : r;
    });
    var snapshots = Object.assign({}, base.snapshots, inc.snapshots);
    var entries = reconcilePending(
      Object.keys(byId).map(function (k) { return byId[k]; }),
      snapshots
    );
    entries.sort(compareByEventTime);
    return {
      v: 1,
      kind: 'scoring_log',
      date: dateStr,
      savedAt: Date.now(),
      entries: entries.slice(0, MAX_ROWS),
      snapshots: snapshots,
      grace: Object.assign({}, base.grace, inc.grace),
      lastChangesCheck: inc.lastChangesCheck || base.lastChangesCheck || '',
    };
  }

  /**
   * Slim per-play snapshots (drops `pitchEvents` map since scoring log only
   * needs play-level classification, runner errors, earned/unearned counts,
   * and game state — keeping localStorage footprint tiny for 30-day retention).
   */
  function slimSnapshots(snapshots) {
    var out = {};
    Object.keys(snapshots || {}).forEach(function (pk) {
      var s = snapshots[pk];
      if (!s || !s.plays) return;
      var plays = {};
      Object.keys(s.plays).forEach(function (k) {
        var p = s.plays[k];
        if (!p) return;
        var copy = Object.assign({}, p);
        delete copy.pitchEvents;
        plays[k] = copy;
      });
      out[pk] = Object.assign({}, s, { plays: plays });
    });
    return out;
  }

  function readLocal(dateStr) {
    try {
      var raw = localStorage.getItem(PREFIX + dateStr);
      if (!raw) return null;
      return normalize(JSON.parse(raw), dateStr);
    } catch (err) {
      console.warn('ScoringLog: failed to parse local log for', dateStr, err);
      return null;
    }
  }

  function writeLocal(store) {
    var norm = normalize(store, store.date);
    var compact = Object.assign({}, norm, { snapshots: slimSnapshots(norm.snapshots) });
    try {
      localStorage.setItem(PREFIX + norm.date, JSON.stringify(compact));
      pruneOldDates(MAX_DATES);
      return true;
    } catch (err) {
      try {
        // Drop snapshots before ever dropping logged scoring entries.
        pruneOldDates(Math.max(7, MAX_DATES - 10));
        localStorage.setItem(PREFIX + norm.date, JSON.stringify(Object.assign({}, compact, { snapshots: {} })));
        return true;
      } catch (err2) {
        console.warn('ScoringLog: failed to save local log for', norm.date, err2);
        return false;
      }
    }
  }

  function pruneOldDates(keepCount) {
    var keep = typeof keepCount === 'number' ? keepCount : MAX_DATES;
    try {
      var keys = [];
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (k && k.indexOf(PREFIX) === 0) keys.push(k);
      }
      keys.sort().reverse();
      keys.slice(keep).forEach(function (k) { localStorage.removeItem(k); });
    } catch (_) { /* ignore */ }
  }

  function listStoredDates() {
    var list = [];
    try {
      for (var i = 0; i < localStorage.length; i += 1) {
        var k = localStorage.key(i);
        if (!k || k.indexOf(PREFIX) !== 0) continue;
        var date = k.slice(PREFIX.length);
        try {
          var parsed = JSON.parse(localStorage.getItem(k) || '{}');
          var count = Array.isArray(parsed.entries) ? parsed.entries.length : 0;
          list.push({ date: date, count: count });
        } catch (_) {
          list.push({ date: date, count: 0 });
        }
      }
    } catch (_) { /* ignore */ }
    list.sort(function (a, b) { return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); });
    return list;
  }

  /**
   * Read-only import of any `os_pending` / `scoring_change` rows cached by the
   * Replay Feed in `livpbp_feed_log_<date>`. Never writes to `livpbp_feed_log_*`.
   */
  function readOnlyFromFeedLog(dateStr) {
    try {
      var raw = localStorage.getItem(FEED_LOG_PREFIX + dateStr);
      if (!raw) return [];
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter(function (r) {
        return r && (r.category === 'os_pending' || r.category === 'scoring_change');
      });
    } catch (_) {
      return [];
    }
  }

  function clearDate(dateStr) {
    try { localStorage.removeItem(PREFIX + dateStr); } catch (_) { /* ignore */ }
    return emptyStore(dateStr);
  }

  /* --------------------------------------------------- optional server API */

  function probeServer(dateStr) {
    if (serverAvailable === false) return Promise.resolve(null);
    return fetch('/api/scoring-log?date=' + encodeURIComponent(dateStr), {
      headers: { Accept: 'application/json' },
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).then(function (payload) {
      serverAvailable = !!(payload && payload.v === 1);
      return serverAvailable ? payload : null;
    }).catch(function () {
      serverAvailable = false;
      return null;
    });
  }

  function pushToServer(store) {
    pendingPayload = store;
    if (saveTimer) return;
    saveTimer = setTimeout(function () {
      saveTimer = null;
      var payload = pendingPayload;
      pendingPayload = null;
      if (!payload || serverAvailable !== true) return;
      fetch('/api/scoring-log', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(Object.assign({}, payload, {
          snapshots: slimSnapshots(payload.snapshots),
        })),
      }).catch(function () { /* static hosting: ignore */ });
    }, SAVE_COALESCE_MS);
  }

  function loadDate(dateStr, onMerged, options) {
    var opts = options || {};
    var local = readLocal(dateStr) || emptyStore(dateStr);
    if (opts.syncFeedLog !== false) {
      var fromFeed = readOnlyFromFeedLog(dateStr);
      if (fromFeed.length) {
        local = mergeStores(local, { v: 1, date: dateStr, entries: fromFeed });
        writeLocal(local);
      }
    }
    if (opts.useServer === true && typeof fetch === 'function') {
      probeServer(dateStr).then(function (remote) {
        if (!remote) {
          if (typeof onMerged === 'function') onMerged(local);
          return;
        }
        var merged = mergeStores(local, remote);
        writeLocal(merged);
        if (typeof onMerged === 'function') onMerged(merged);
      });
    } else if (typeof onMerged === 'function') {
      onMerged(local);
    }
    return local;
  }

  function saveDate(dateStr, store, options) {
    var opts = options || {};
    var norm = normalize(store, dateStr);
    norm.savedAt = Date.now();
    writeLocal(norm);
    if (opts.useServer === true) pushToServer(norm);
    return norm;
  }

  /* --------------------------------------------------------- CSV / JSON IO */

  function csvCell(val) {
    var s = val === null || val === undefined ? '' : String(val);
    if (/[",\r\n]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
    return s;
  }

  function scoreStr(s) {
    if (!s || (s.away === null && s.home === null)) return '';
    return (s.away === null ? '' : s.away) + '-' + (s.home === null ? '' : s.home);
  }

  function toCsv(store) {
    var headers = [
      'Date', 'Entry ID', 'Category', 'Status', 'Game PK', 'Matchup',
      'Inning', 'Half', 'AtBatIndex', 'Event Time (UTC)', 'Feed Revision Time (UTC)',
      'Detected At (UTC)', 'Batter', 'Pitcher',
      'Initial Event', 'Initial Wording', 'Updated Event', 'Updated Wording',
      'Score Before', 'Score After', 'Outs Before', 'Outs After', 'Pitch Count',
      'Review Coincided', 'Official Source URL',
    ];
    var rows = (store && Array.isArray(store.entries) ? store.entries : []).map(function (e) {
      var src = e.gamePk
        ? 'https://statsapi.mlb.com/api/v1.1/game/' + encodeURIComponent(e.gamePk) + '/feed/live'
        : '';
      return [
        store.date || '',
        e.id || '',
        e.category || '',
        e.status || '',
        e.gamePk || '',
        (e.awayAbbr && e.homeAbbr) ? e.awayAbbr + ' @ ' + e.homeAbbr : '',
        e.inning === null || e.inning === undefined ? '' : e.inning,
        e.halfInning || '',
        e.atBatIndex === null || e.atBatIndex === undefined ? '' : e.atBatIndex,
        e.eventTimestamp || e.timestamp || '',
        e.feedTimeStamp || '',
        e.detectedAt || e.firstObservedAt || '',
        e.batterName || batterName(e),
        e.pitcherName || pitcherName(e),
        (e.from && (e.from.event || e.from.eventType)) || (e.category === 'os_pending' ? 'Official Scorer Ruling Pending' : ''),
        (e.beforeState && e.beforeState.description) || (e.from && e.from.description) || (e.category === 'os_pending' ? (e.description || e.reason || '') : ''),
        (e.to && (e.to.event || e.to.eventType)) || '',
        (e.afterState && e.afterState.description) || (e.to && e.to.description) || (e.category === 'scoring_change' ? (e.description || '') : ''),
        scoreStr(e.scoreBefore),
        scoreStr(e.scoreActual),
        e.outsBefore === null || e.outsBefore === undefined ? '' : e.outsBefore,
        e.outsAfter === null || e.outsAfter === undefined ? '' : e.outsAfter,
        e.pitchCount === null || e.pitchCount === undefined ? '' : e.pitchCount,
        e.reviewCoincided ? 'Yes' : 'No',
        src,
      ].map(csvCell).join(',');
    });
    return [headers.map(csvCell).join(',')].concat(rows).join('\r\n') + '\r\n';
  }

  function toJson(store) {
    var clean = normalize(store, store && store.date);
    return JSON.stringify({
      v: 1,
      kind: 'scoring_log',
      date: clean.date,
      exportedAt: new Date().toISOString(),
      entries: clean.entries,
    }, null, 2);
  }

  function parseImportJson(rawText, fallbackDate) {
    var parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.entries)) {
      throw new Error('File must contain a JSON object with an "entries" array.');
    }
    return normalize(parsed, parsed.date || fallbackDate);
  }

  global.ScoringLog = {
    PREFIX: PREFIX,
    MAX_DATES: MAX_DATES,
    MAX_ROWS: MAX_ROWS,
    emptyStore: emptyStore,
    normalize: normalize,
    mergeStores: mergeStores,
    compareByEventTime: compareByEventTime,
    compareByDetectedTime: compareByDetectedTime,
    loadDate: loadDate,
    saveDate: saveDate,
    clearDate: clearDate,
    listStoredDates: listStoredDates,
    readOnlyFromFeedLog: readOnlyFromFeedLog,
    toCsv: toCsv,
    toJson: toJson,
    parseImportJson: parseImportJson,
    isServerAvailable: function () { return serverAvailable === true; },
  };
})(window);
