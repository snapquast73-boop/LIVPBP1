/* ============================================================================
 * api.js — MLB StatsAPI client.
 *
 * Every endpoint used here was verified against the live public API
 * (statsapi.mlb.com) on 2026-12-07; the request/response shapes and the source
 * links are recorded in docs/verification-report.md.
 *
 * The API is keyless and sends CORS headers, so a static GitHub Pages site can
 * call it directly from the browser. Requests intentionally stay CORS-simple
 * GETs (no custom headers) to avoid OPTIONS preflight round-trip latency.
 * See docs/api-compliance.md for the terms this client is written to respect.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var BASE_V1 = 'https://statsapi.mlb.com/api/v1';
  var BASE_V11 = 'https://statsapi.mlb.com/api/v1.1';
  var SPORT_ID = 1;
  var DEFAULT_TIMEOUT_MS = 15000;
  var DEFAULT_QUIET_MS = 60000;

  // Set when the API answers HTTP 429. While a quiet period is in effect no
  // request is issued at all, so a host that asked us to slow down never sees
  // a retry storm from this page.
  var quietUntil = 0;
  var lastRttMs = null;
  var memo = new Map();

  function now() {
    return Date.now();
  }

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function quietRemainingMs() {
    return Math.max(0, quietUntil - now());
  }

  function lastLatencyMs() {
    return lastRttMs;
  }

  /**
   * Convert MLB StatsAPI `metaData.timeStamp` (`YYYYMMDD_HHMMSS` UTC) to ISO-8601
   * UTC string (`YYYY-MM-DDTHH:MM:SSZ`), or `''` if malformed.
   */
  function parseTimecodeToIso(tc) {
    var m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(String(tc || '').trim());
    if (!m) return '';
    return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + 'Z';
  }

  /**
   * fetch + parse JSON with a hard timeout, one retry, and 429 backoff.
   * Optional `cacheKey`/`ttl` memoize a response in memory for `ttl` ms
   * (used for the game-status registry and player season stats).
   */
  async function request(url, options) {
    var opts = options || {};
    var timeout = opts.timeout || DEFAULT_TIMEOUT_MS;
    var retries = opts.retries === undefined ? 1 : opts.retries;
    var cacheKey = opts.cacheKey || null;
    var ttl = opts.ttl || 0;

    if (cacheKey && ttl) {
      var hit = memo.get(cacheKey);
      if (hit && now() - hit.at < ttl) return hit.value;
    }
    if (quietRemainingMs() > 0) {
      throw new Error('StatsAPI quiet period after HTTP 429 (' +
        Math.ceil(quietRemainingMs() / 1000) + 's left)');
    }

    var attempt = 0;
    var lastError = null;
    while (attempt <= retries) {
      attempt += 1;
      var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, timeout) : null;
      var startedAt = now();
      try {
        var res = await fetch(url, {
          mode: 'cors',
          cache: 'no-store',
          signal: controller ? controller.signal : undefined,
        });

        if (res.status === 429) {
          var retryAfter = Number(res.headers.get('Retry-After'));
          var waitMs = Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(Math.max(retryAfter * 1000, 1000), 300000)
            : DEFAULT_QUIET_MS;
          quietUntil = now() + waitMs;
          throw new Error('StatsAPI rate limited (HTTP 429); quiet for ' +
            Math.round(waitMs / 1000) + 's');
        }
        if (!res.ok) {
          throw new Error('StatsAPI ' + res.status + ' for ' + url);
        }

        var value = await res.json();
        lastRttMs = Math.max(0, now() - startedAt);
        if (cacheKey) memo.set(cacheKey, { at: now(), value: value });
        return value;
      } catch (err) {
        lastError = err;
        if (quietRemainingMs() > 0) break;
        if (attempt > retries) break;
        await sleep(350 * attempt);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    throw lastError || new Error('StatsAPI request failed for ' + url);
  }

  function getSchedule(dateStr, options) {
    var opts = options || {};
    var params = ['sportId=' + SPORT_ID, 'date=' + encodeURIComponent(dateStr)];
    if (opts.hydrate) params.push('hydrate=' + encodeURIComponent(opts.hydrate));
    if (opts.fields) params.push('fields=' + encodeURIComponent(opts.fields));
    return request(BASE_V1 + '/schedule?' + params.join('&'), opts);
  }

  /**
   * Lean "is anything under review?" sweep for a whole slate.
   * Verified `fields` projection — no hydrations, status only.
   */
  function getScheduleStatus(dateStr) {
    return request(BASE_V1 + '/schedule?sportId=' + SPORT_ID +
      '&date=' + encodeURIComponent(dateStr) +
      '&fields=' + encodeURIComponent(
        'dates,games,gamePk,status,abstractGameState,codedGameState,detailedState,' +
        'statusCode,reason,startTimeTBD,abstractGameCode,teams,away,home,team,id,abbreviation'
      ), { retries: 0, timeout: 10000 });
  }

  function getGameLive(gamePk, options) {
    var opts = options || {};
    var params = [];
    if (opts.timecode) params.push('timecode=' + encodeURIComponent(opts.timecode));
    if (opts.fields) params.push('fields=' + encodeURIComponent(opts.fields));
    var qs = params.length ? '?' + params.join('&') : '';
    return request(BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live' + qs, opts);
  }

  /**
   * Ordered list of second-precision UTC snapshot timecodes (`YYYYMMDD_HHMMSS`)
   * published for a game. Verified against live statsapi.mlb.com on 2026-12-07.
   */
  function getGameTimestamps(gamePk, options) {
    return request(BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live/timestamps',
      options || { retries: 0, timeout: 10000 });
  }

  /**
   * Incremental RFC-6902-style JSON diff from `startTimecode` (optionally up to
   * `options.endTimecode`). When outside the patch window MLB returns a full
   * feed object instead of an array of `{ diff: [...] }` envelopes.
   */
  function getGameDiffPatch(gamePk, startTimecode, options) {
    var opts = options || {};
    var params = ['startTimecode=' + encodeURIComponent(startTimecode)];
    if (opts.endTimecode) params.push('endTimecode=' + encodeURIComponent(opts.endTimecode));
    return request(BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live/diffPatch?' +
      params.join('&'), opts);
  }

  /**
   * Games modified since `updatedSinceIso` (e.g. `2026-06-01T00:00:00Z`).
   * Useful for detecting delayed post-game official scoring revisions without
   * scanning unchanged games.
   */
  function getGameChanges(updatedSinceIso, options) {
    var opts = options || {};
    var params = [
      'sportId=' + SPORT_ID,
      'updatedSince=' + encodeURIComponent(updatedSinceIso),
    ];
    if (opts.fields) params.push('fields=' + encodeURIComponent(opts.fields));
    return request(BASE_V1 + '/game/changes?' + params.join('&'),
      Object.assign({ retries: 0, timeout: 15000 }, opts));
  }

  function decodePointerSegment(seg) {
    return String(seg).replace(/~1/g, '/').replace(/~0/g, '~');
  }

  /**
   * Apply MLB `feed/live/diffPatch` response (`[{ diff: [{op, path, value}] }]`)
   * to a cloned copy of `baseDoc`. If `payload` is already a full feed object,
   * returns it directly. Returns `null` if any patch operation cannot be applied
   * cleanly so the caller can fall back to a full `feed/live` fetch.
   */
  function applyDiffPatch(baseDoc, payload) {
    if (!payload) return null;
    if (!Array.isArray(payload)) {
      return payload && payload.gamePk && payload.liveData ? payload : null;
    }
    if (!payload.length) return baseDoc;
    if (!baseDoc || typeof baseDoc !== 'object') return null;
    var doc;
    try {
      doc = JSON.parse(JSON.stringify(baseDoc));
    } catch (_) {
      return null;
    }
    try {
      for (var i = 0; i < payload.length; i += 1) {
        var ops = (payload[i] && Array.isArray(payload[i].diff)) ? payload[i].diff : [];
        for (var j = 0; j < ops.length; j += 1) {
          var op = ops[j];
          if (!op || typeof op.path !== 'string') continue;
          if (op.path === '' || op.path === '/') {
            if (op.op === 'replace' || op.op === 'add') doc = op.value;
            continue;
          }
          var parts = op.path.replace(/^\//, '').split('/').map(decodePointerSegment);
          var parent = doc;
          for (var k = 0; k < parts.length - 1; k += 1) {
            if (parent === null || parent === undefined) return null;
            parent = parent[parts[k]];
          }
          if (parent === null || parent === undefined) return null;
          var key = parts[parts.length - 1];
          if (Array.isArray(parent)) {
            if (op.op === 'add') {
              if (key === '-') parent.push(op.value);
              else parent.splice(Number(key), 0, op.value);
            } else if (op.op === 'replace') {
              var rIdx = Number(key);
              if (rIdx < 0 || rIdx >= parent.length) return null;
              parent[rIdx] = op.value;
            } else if (op.op === 'remove') {
              var dIdx = Number(key);
              if (dIdx < 0 || dIdx >= parent.length) return null;
              parent.splice(dIdx, 1);
            }
          } else if (typeof parent === 'object') {
            if (op.op === 'add' || op.op === 'replace') parent[key] = op.value;
            else if (op.op === 'remove') delete parent[key];
          } else {
            return null;
          }
        }
      }
      return doc;
    } catch (_) {
      return null;
    }
  }

  function getPlayByPlay(gamePk, options) {
    var opts = options || {};
    var qs = opts.fields ? '?fields=' + encodeURIComponent(opts.fields) : '';
    return request(BASE_V1 + '/game/' + encodeURIComponent(gamePk) + '/playByPlay' + qs, opts);
  }

  function getBoxscore(gamePk, options) {
    return request(BASE_V1 + '/game/' + encodeURIComponent(gamePk) + '/boxscore', options || {});
  }

  function getLinescore(gamePk, options) {
    return request(BASE_V1 + '/game/' + encodeURIComponent(gamePk) + '/linescore', options || {});
  }

  /** Official game-status registry: source of every review statusCode + reason. */
  function getGameStatusRegistry() {
    return request(BASE_V1 + '/gameStatus', {
      cacheKey: 'gameStatus',
      ttl: 24 * 60 * 60 * 1000,
      timeout: 20000,
    });
  }

  /** Official event-type registry (used to confirm ABS / scoring-pending codes). */
  function getEventTypes() {
    return request(BASE_V1 + '/eventTypes', {
      cacheKey: 'eventTypes',
      ttl: 24 * 60 * 60 * 1000,
      timeout: 20000,
    });
  }

  function getPlayerStats(playerId, group, season, stats, sitCodes) {
    var params = [
      'stats=' + encodeURIComponent(stats || 'season'),
      'group=' + encodeURIComponent(group || 'hitting'),
      'season=' + encodeURIComponent(season),
    ];
    if (sitCodes) params.push('sitCodes=' + encodeURIComponent(sitCodes));
    params.push('fields=' + encodeURIComponent(
      'stats,type,displayName,group,splits,season,stat,split,code,description,' +
      'avg,atBats,hits,homeRuns,rbi,baseOnBalls,strikeOuts,plateAppearances,obp,slg,ops,' +
      'gamesPlayed,date,isHome,hitsPerNine,inningsPitched,era,game'
    ));
    var url = BASE_V1 + '/people/' + encodeURIComponent(playerId) + '/stats?' + params.join('&');
    return request(url, {
      cacheKey: 'stats:' + playerId + ':' + (group || 'hitting') + ':' + season + ':' + (stats || 'season') + ':' + (sitCodes || ''),
      ttl: 10 * 60 * 1000,
      timeout: 15000,
    });
  }

  function getVsPlayer(batterId, pitcherId, season) {
    var url = BASE_V1 + '/people/' + encodeURIComponent(batterId) +
      '/stats?stats=vsPlayer&group=hitting&opposingPlayerId=' + encodeURIComponent(pitcherId) +
      '&season=' + encodeURIComponent(season) +
      '&fields=' + encodeURIComponent('stats,type,displayName,splits,season,stat,avg,atBats,hits,homeRuns,strikeOuts');
    return request(url, {
      cacheKey: 'vs:' + batterId + ':' + pitcherId + ':' + season,
      ttl: 30 * 60 * 1000,
      timeout: 15000,
    });
  }

  /** Season of a game date (the API scopes archived games to their own season). */
  function seasonOf(dateStr) {
    var year = Number(String(dateStr || '').slice(0, 4));
    return Number.isFinite(year) && year > 1900 ? year : new Date().getFullYear();
  }

  global.MLBAPI = {
    BASE_V1: BASE_V1,
    BASE_V11: BASE_V11,
    SPORT_ID: SPORT_ID,
    request: request,
    getSchedule: getSchedule,
    getScheduleStatus: getScheduleStatus,
    getGameLive: getGameLive,
    getGameTimestamps: getGameTimestamps,
    getGameDiffPatch: getGameDiffPatch,
    getGameChanges: getGameChanges,
    applyDiffPatch: applyDiffPatch,
    parseTimecodeToIso: parseTimecodeToIso,
    getPlayByPlay: getPlayByPlay,
    getBoxscore: getBoxscore,
    getLinescore: getLinescore,
    getGameStatusRegistry: getGameStatusRegistry,
    getEventTypes: getEventTypes,
    getPlayerStats: getPlayerStats,
    getVsPlayer: getVsPlayer,
    seasonOf: seasonOf,
    quietRemainingMs: quietRemainingMs,
    lastLatencyMs: lastLatencyMs,
  };
})(window);
