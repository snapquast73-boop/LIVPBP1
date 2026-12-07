/* ============================================================================
 * scoring-log.js — the separate Official Scoring Log page (scoring.html).
 *
 * This page is deliberately DISCONNECTED from the live alert feed:
 *   - it scans the same public MLB StatsAPI for official-scorer pending rulings
 *     and scoring changes,
 *   - it keeps its own per-date diff baseline (localStorage) so its change
 *     detection never reads or clobbers the alert feed's snapshot store,
 *   - it writes only scoring entries into the shared FeedLog envelope, so the
 *     rows persist across refresh, but it never triggers the alert sound, the
 *     replay-feed banner, or the under-review strip.
 *
 * Everything shown is read from the official payload. Scoring changes are
 * observed by snapshotting every completed play's official classification on each
 * poll and diffing it against the previous one — the StatsAPI carries no
 * scoring-change marker, so only a real reclassification is recorded.
 * ==========================================================================*/
(function (global) {
  'use strict';

  // Lean projection: enough to (a) read official-scorer pending event types from
  // playEvents, and (b) snapshot every play's official classification for diffing.
  var SCORING_FIELDS = [
    'liveData', 'plays', 'allPlays', 'about', 'atBatIndex', 'inning', 'halfInning',
    'startTime', 'endTime', 'result', 'eventType', 'event', 'isOut', 'description',
    'awayScore', 'homeScore', 'rbi', 'runners', 'details', 'isScoringEvent',
    'movementReason', 'playEvents', 'count', 'outs', 'balls', 'strikes', 'pitchNumber',
    'isPitch', 'index', 'matchup', 'batter', 'pitcher', 'fullName', 'id',
    'gameData', 'game', 'pk', 'season', 'gameDate', 'scheduledInnings', 'status',
    'detailedState', 'abstractGameState', 'teams', 'away', 'home', 'abbreviation', 'id',
  ].join(',');

  var LIVE_SCAN_MS = 10000;
  var IDLE_SCAN_MS = 30000;
  var SNAP_PREFIX = 'livpbp_scoring_snap_';

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var log = null;
  var baseline = {};
  var scanTimer = null;
  var ticker = null;
  var countdown = 0;
  var scanning = false;
  var latestScan = 0;
  var registryReady = Promise.resolve();
  var quietTail = '';

  /* --------------------------------------------------------------- baseline */

  // Deterministic ordering: newest event first, with an id tiebreaker so equal
  // timestamps never shuffle between renders (mirrors the alert feed's contract).
  function cmpEntries(a, b) {
    var sa = String((a && a.timestamp) || '');
    var sb = String((b && b.timestamp) || '');
    if (sb !== sa) return sb < sa ? 1 : -1;
    var ia = (a && a.id) || '';
    var ib = (b && b.id) || '';
    if (ia < ib) return -1;
    if (ia > ib) return 1;
    return 0;
  }

  function loadBaseline(dateStr) {
    try {
      var raw = localStorage.getItem(SNAP_PREFIX + dateStr);
      return raw ? JSON.parse(raw) : {};
    } catch (err) {
      console.warn('ScoringLog: baseline parse failed', err);
      return {};
    }
  }

  function saveBaseline(dateStr, snap) {
    try {
      localStorage.setItem(SNAP_PREFIX + dateStr, JSON.stringify(snap));
    } catch (err) {
      console.warn('ScoringLog: baseline save failed', err);
    }
  }

  /* ----------------------------------------------------------------- init */

  function init() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('date')) currentDate = params.get('date');
    registryReady = MLBAPI.getGameStatusRegistry()
      .then(function (rows) { Reviews.buildStatusMap(rows); })
      .catch(function (err) { console.warn('gameStatus registry unavailable', err); });
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      baseline = loadBaseline(currentDate);
      renderAll();
    });
    baseline = loadBaseline(currentDate);
    syncDateUI();
    bindControls();
    renderAll();
    scan();
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopTimers();
      else { baseline = loadBaseline(currentDate); scan(); }
    });
  }

  function bindControls() {
    var refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });
  }

  function syncDateUI() {
    var picker = document.getElementById('date-picker');
    var label = document.getElementById('date-label');
    if (picker) picker.value = currentDate;
    if (label) label.textContent = UI.formatDateLabel(currentDate);
    var url = new URL(window.location.href);
    url.searchParams.set('date', currentDate);
    try { window.history.replaceState({}, '', url.toString()); } catch (err) { /* ignore */ }
  }

  function sourceHref(gamePk) {
    return MLBAPI.BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live';
  }

  function setStatus(text) {
    var el = document.getElementById('status-line');
    if (el) el.textContent = text;
  }

  /* ----------------------------------------------------------------- scan */

  function stopTimers() {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function scheduleNextScan(games) {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var delay = live ? LIVE_SCAN_MS : IDLE_SCAN_MS;
    countdown = Math.round(delay / 1000);
    paintCountdown();
    ticker = setInterval(function () {
      countdown -= 1;
      paintCountdown();
    }, 1000);
    scanTimer = setTimeout(scan, delay);
  }

  function paintCountdown() {
    var el = document.getElementById('countdown');
    if (el) el.textContent = countdown > 0 ? 'next in ' + countdown + 's' : '';
  }

  function scan() {
    if (scanning) return;
    scanning = true;
    var request = (latestScan += 1);
    var dateAtScan = currentDate;
    setStatus('Scanning official scoring for pending rulings & changes…');
    registryReady.then(function () {
      return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
    }).then(function (sched) {
      var dates = sched.dates || [];
      var games = dates.length ? (dates[0].games || []) : [];
      var scannable = games.filter(function (g) {
        return g.status && g.status.abstractGameState !== 'Preview';
      });
      return Promise.all(scannable.map(function (g) {
        return MLBAPI.getGameLive(g.gamePk, { fields: SCORING_FIELDS })
          .catch(function () { return null; });
      })).then(function (feeds) {
        return { games: games, scannable: scannable, feeds: feeds };
      });
    }).then(function (result) {
      if (request !== latestScan || dateAtScan !== currentDate) return;
      process(result);
      scheduleNextScan(result.games);
    }).catch(function (err) {
      if (request !== latestScan) return;
      console.error(err);
      setStatus('Error scanning schedule: ' + err.message);
      scheduleNextScan([]);
    }).then(function () { scanning = false; });
  }

  function process(result) {
    var collected = [];
    var unscanned = result.feeds.filter(function (f) { return !f; }).length;

    result.feeds.forEach(function (feed, idx) {
      if (!feed) return;
      var game = result.scannable[idx];
      var gamePk = String(
        (feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (game && game.gamePk) || idx
      );

      // Official-scorer pending rulings (event-type registry driven).
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(pending);

      // Scoring changes: diff this poll's play snapshots against our own baseline.
      var snap = Reviews.snapshotPlays(feed);
      var prev = baseline[gamePk] || null;
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes, diff.irregularities);
      }
      baseline[gamePk] = snap;
    });
    saveBaseline(currentDate, baseline);

    // Persist only the scoring entries into the shared log. Review/challenge
    // entries from the alert feed are left untouched (their ids never collide).
    var merged = FeedLog.mergeLogs(log, {
      v: 1, date: currentDate, entries: collected, snapshots: {},
    });
    log = FeedLog.saveDate(currentDate, merged);

    var scanned = result.scannable.length - unscanned;
    quietTail = MLBAPI.quietRemainingMs() > 0 ? ' · API asked us to slow down' : '';
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · Scanned ' +
      scanned + '/' + result.scannable.length + ' game(s)' + quietTail);

    renderAll();
  }

  /* --------------------------------------------------------------- render */

  function allEntries() {
    return (log.entries || []).slice();
  }

  // Only scoring-relevant rows belong in this log.
  function isScoringRow(e) {
    if (!e || typeof e !== 'object') return false;
    if (e.category === 'os_pending' || e.category === 'scoring_change') return true;
    if (e.category === 'irregularity' && e.id && /:(edit|gone)$/.test(e.id)) return true;
    return false;
  }

  function matchesTab(e) {
    if (currentTab === 'all') return true;
    if (currentTab === 'pending') return e.category === 'os_pending';
    if (currentTab === 'changes') return e.category === 'scoring_change';
    if (currentTab === 'irregularity') return e.category === 'irregularity' && /:(edit|gone)$/.test(e.id || '');
    return true;
  }

  var TABS = [
    { id: 'all', label: 'All' },
    { id: 'pending', label: '⏳ Pending Rulings' },
    { id: 'changes', label: '✏️ Scoring Changes' },
    { id: 'irregularity', label: '⚠️ Irregularities' },
  ];

  function renderTabs() {
    var el = document.getElementById('scoring-tabs');
    if (!el) return;
    el.innerHTML = TABS.map(function (t) {
      return '<button class="tab-btn' + (currentTab === t.id ? ' tab-on' : '') +
        '" data-tab="' + t.id + '">' + UI.esc(t.label) + '</button>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('.tab-btn'), function (btn) {
      btn.addEventListener('click', function () {
        currentTab = btn.dataset.tab;
        renderTabs();
        renderLog();
      });
    });
  }

  function renderStats() {
    var el = document.getElementById('scoring-stats');
    if (!el) return;
    var rows = allEntries().filter(isScoringRow);
    var pending = rows.filter(function (e) { return e.category === 'os_pending'; }).length;
    var changes = rows.filter(function (e) { return e.category === 'scoring_change'; }).length;
    var irr = rows.filter(function (e) { return e.category === 'irregularity'; }).length;
    var boxes = [
      ['Pending Rulings', pending],
      ['Scoring Changes', changes],
      ['Irregularities', irr],
    ];
    el.innerHTML = boxes.map(function (b) {
      return '<div class="stat-box"><div class="stat-val">' + b[1] +
        '</div><div class="stat-lbl">' + UI.esc(b[0]) + '</div></div>';
    }).join('');
  }

  function fmtScore(score) {
    if (!score || (score.away === null && score.home === null)) return '—';
    return (score.away === null ? '—' : score.away) + '–' + (score.home === null ? '—' : score.home);
  }

  function trackerHtml(e) {
    if (e.category === 'scoring_change') {
      return '<div class="tracker">' +
        '<div class="tracker-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc(e.from && e.from.event) + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc(e.to && e.to.event) + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Score after play</span><span>' +
          UI.esc(fmtScore(e.scoreActual)) + '</span></div>' +
        '</div>';
    }
    if (e.category === 'irregularity') {
      return '<div class="tracker"><div class="tracker-row">' + UI.esc(e.detail || '') + '</div></div>';
    }
    return '<div class="tracker"><div class="tracker-row">' +
      UI.esc(e.note || 'Official-scorer ruling pending — decides how this play is charged; it never removes a run.') +
      '</div></div>';
  }

  function entryHtml(e) {
    var bits = [];
    if (e.inning) bits.push(UI.esc(UI.inningLabel(e.inning, e.halfInning)));
    if (e.batter && e.batter.name) bits.push('batter ' + e.batter.name);

    var pillClass = e.category === 'scoring_change' ? 'pill-review'
      : e.category === 'irregularity' ? 'pill-risk' : 'pill-preview';

    return '<article class="feed-card scoring-card' + (e.category === 'irregularity' ? ' flagged' : '') + '">' +
      '<div class="feed-card-head">' +
        '<div><strong>' + (e.awayAbbr && e.homeAbbr
          ? UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr)
          : 'Game ' + UI.esc(e.gamePk === undefined || e.gamePk === null ? '?' : e.gamePk)) + '</strong>' +
          '<span class="muted"> · ' + UI.esc(e.label || '') + '</span></div>' +
        '<div>' +
          '<span class="pill ' + pillClass + '">' + UI.esc(e.outcome || e.label || '') + '</span>' +
          (e.timestamp ? ' <span class="evt-time" title="Event time (when it happened, per the official feed)">' +
            UI.esc(UI.formatTime(e.timestamp)) + '</span>' : '') +
        '</div>' +
      '</div>' +
      (e.description ? '<div>' + UI.esc(e.description) + '</div>' : '') +
      (bits.length ? '<div class="muted small">' + UI.esc(bits.join(' · ')) + '</div>' : '') +
      trackerHtml(e) +
      (e.gamePk ? '<div class="muted small"><a href="game.html?gamePk=' +
        encodeURIComponent(e.gamePk) + '">Open Game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a></div>' : '') +
    '</article>';
  }

  function renderLog() {
    var el = document.getElementById('scoring-list');
    if (!el) return;
    var rows = allEntries().filter(isScoringRow).filter(matchesTab).sort(cmpEntries);
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state">No official-scorer pending rulings or scoring ' +
        'changes captured for this date yet.</div>';
      return;
    }
    el.innerHTML = rows.map(entryHtml).join('');
  }

  function renderAll() {
    renderStats();
    renderTabs();
    renderLog();
    var pill = document.getElementById('live-dot');
    if (pill) pill.classList.toggle('stale', MLBAPI.quietRemainingMs() > 0);
  }

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    baseline = loadBaseline(currentDate);
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      baseline = loadBaseline(currentDate);
      renderAll();
    });
    syncDateUI();
    renderAll();
    scan();
  }

  function prevDay() { goToDate(UI.shiftDate(currentDate, -1)); }
  function nextDay() { goToDate(UI.shiftDate(currentDate, 1)); }
  function today() { goToDate(UI.todayStr()); }
  function pickDate() {
    var picker = document.getElementById('date-picker');
    if (picker && picker.value) goToDate(picker.value);
  }

  global.ScoringLog = {
    prevDay: prevDay,
    nextDay: nextDay,
    today: today,
    pickDate: pickDate,
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
