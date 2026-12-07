/* ============================================================================
 * scoring-log.js — the Official Scoring page (scoring.html).
 *
 * Deliberately a separate client from the Replay Feed:
 *   - its own storage (assets/js/feed-log-scoring.js, own key prefix);
 *   - its own poll loop, with a wider schedule and no alerting;
 *   - its own rendering, so a change to the alert feed cannot break it and a
 *     bug here cannot stop an alert.
 *
 * What it captures, from the official payload only:
 *   - pending Official Scorer rulings (event types os_ruling_pending_primary /
 *     os_ruling_pending_prior) and their resolution on a later scan;
 *   - official scoring changes, detected by diffing consecutive snapshots of
 *     every completed play's official classification.
 *
 * It also keeps the live game-state snapshot (score, count, outs, batter,
 * pitcher) that was in force at the moment each row was first observed, time
 * stamped to the second from the payload's own play clock.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var SCAN_MS = 15000;
  var IDLE_SCAN_MS = 60000;
  var FEED_FIELDS = [
    'liveData', 'plays', 'allPlays', 'about', 'atBatIndex', 'inning', 'halfInning',
    'startTime', 'endTime', 'result', 'event', 'eventType', 'description', 'isOut',
    'awayScore', 'homeScore', 'count', 'balls', 'strikes', 'outs', 'runners',
    'details', 'isScoringEvent', 'playIndex', 'movementReason', 'matchup', 'batter',
    'pitcher', 'fullName', 'id', 'playEvents', 'reviewDetails', 'reviewType',
    'challengeTeamId', 'isOverturned', 'inProgress',
    'gameData', 'game', 'pk', 'teams', 'away', 'home', 'abbreviation', 'status',
    'detailedState', 'abstractGameState', 'gameDate', 'linescore', 'currentInning',
    'inningState', 'isTopInning',
  ].join(',');

  var currentDate = UI.todayStr();
  var log = null;
  var logKey = '';
  var timer = null;
  var scanning = false;
  var latestScan = 0;
  var snapshot = {};          // gamePk -> snapshotPlays()
  var liveState = {};         // gamePk -> last observed game state

  function init() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('date')) currentDate = params.get('date');
    if (typeof Reviews.buildStatusMap === 'function') {
      MLBAPI.getGameStatusRegistry()
        .then(function (rows) { Reviews.buildStatusMap(rows); })
        .catch(function (err) { console.warn('gameStatus registry unavailable', err); });
    }
    loadLog();
    bindControls();
    scan();
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopTimer();
      else scan();
    });
  }

  function bindControls() {
    var refreshBtn = document.getElementById('refresh-btn');
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });
  }

  function stopTimer() {
    if (timer) { clearTimeout(timer); timer = null; }
  }

  function setStatus(text) {
    var el = document.getElementById('status-line');
    if (el) el.textContent = text;
  }

  function sourceHref(gamePk) {
    return MLBAPI.BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live';
  }

  /* --------------------------------------------------------- persistence */

  function loadLog() {
    log = ScoringLog.loadDate(currentDate, function (merged) {
      if (merged && merged.date === currentDate) {
        log = merged;
        renderAll();
      }
    });
    logKey = currentDate;
    syncDateUI();
    renderAll();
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

  function goToDate(next) {
    currentDate = next;
    snapshot = {};
    loadLog();
    scan();
  }

  function prevDay() { goToDate(UI.shiftDate(currentDate, -1)); }
  function nextDay() { goToDate(UI.shiftDate(currentDate, 1)); }
  function today() { goToDate(UI.todayStr()); }
  function pickDate() {
    var picker = document.getElementById('date-picker');
    if (picker && picker.value) goToDate(picker.value);
  }

  /* ---------------------------------------------------------------- scan */

  function scan() {
    if (scanning) return;
    scanning = true;
    var request = (latestScan += 1);
    var dateAtScan = currentDate;
    setStatus('Scanning every game for official-scoring activity…');

    MLBAPI.getSchedule(currentDate, { hydrate: 'team,linescore' })
      .then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var scannable = games.filter(function (g) {
          return g.status && g.status.abstractGameState !== 'Preview';
        });
        return Promise.all(scannable.map(function (g) {
          return MLBAPI.getGameLive(g.gamePk, { fields: FEED_FIELDS, retries: 0, timeout: 12000 })
            .catch(function () { return null; });
        })).then(function (feeds) {
          return { games: games, scannable: scannable, feeds: feeds };
        });
      })
      .then(function (result) {
        if (request !== latestScan || dateAtScan !== currentDate) return;
        process(result);
        scheduleNext(result.games);
      })
      .catch(function (err) {
        if (request !== latestScan) return;
        console.error(err);
        setStatus('Scan failed: ' + err.message + ' — keeping the logged rows as they are.');
        scheduleNext([{ status: { abstractGameState: 'Live' } }]);
      })
      .then(function () { scanning = false; });
  }

  function scheduleNext(games) {
    stopTimer();
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    timer = setTimeout(scan, live ? SCAN_MS : IDLE_SCAN_MS);
  }

  function gameState(feed) {
    var gd = feed.gameData || {};
    var ls = (feed.liveData && feed.liveData.linescore) || {};
    var plays = (feed.liveData && feed.liveData.plays) || {};
    var current = plays.currentPlay || {};
    var matchup = current.matchup || {};
    return {
      status: (gd.status && gd.status.detailedState) || '',
      inning: ls.currentInning,
      halfInning: ls.inningHalf,
      outs: ls.outs,
      balls: current.count ? current.count.balls : undefined,
      strikes: current.count ? current.count.strikes : undefined,
      awayScore: ls.teams && ls.teams.away ? ls.teams.away.runs : undefined,
      homeScore: ls.teams && ls.teams.home ? ls.teams.home.runs : undefined,
      batter: matchup.batter ? matchup.batter.fullName : '',
      pitcher: matchup.pitcher ? matchup.pitcher.fullName : '',
    };
  }

  /** Compact "score, count, outs, batter vs pitcher" line from payload values. */
  function stateLine(state) {
    if (!state) return '';
    var bits = [];
    if (typeof state.awayScore === 'number' || typeof state.homeScore === 'number') {
      bits.push((state.awayScore === undefined ? '—' : state.awayScore) + '–' +
        (state.homeScore === undefined ? '—' : state.homeScore));
    }
    if (typeof state.balls === 'number' && typeof state.strikes === 'number') {
      bits.push('count ' + state.balls + '-' + state.strikes);
    }
    if (typeof state.outs === 'number') bits.push(state.outs + ' out' + (state.outs === 1 ? '' : 's'));
    if (state.inning) bits.push(UI.inningLabel(state.inning, state.halfInning));
    if (state.batter) bits.push(state.batter + (state.pitcher ? ' vs ' + state.pitcher : ''));
    return bits.join(' · ');
  }

  function process(result) {
    var observedAt = new Date().toISOString();
    var observedMs = Date.parse(observedAt);
    var rows = [];

    result.feeds.forEach(function (feed, idx) {
      if (!feed) return;
      var game = result.scannable[idx];
      var gamePk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (game && game.gamePk) || idx);
      var state = gameState(feed);
      liveState[gamePk] = { state: state, at: observedAt };

      // 1. Pending official-scorer rulings.
      Reviews.extractPendingRulings(feed).forEach(function (row) {
        row.firstSeen = observedMs;
        row.stateAtCapture = stateLine(state);
        row.scoringKind = 'pending';
        rows.push(row);
      });

      // 2. Official scoring changes, from consecutive snapshots.
      var snap = Reviews.snapshotPlays(feed);
      var prev = snapshot[gamePk];
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap, observedAt);
        diff.changes.forEach(function (row) {
          row.firstSeen = observedMs;
          row.stateAtCapture = stateLine(state);
          row.scoringKind = 'change';
          rows.push(row);
        });
        // A play/edit that became inconsistent is logged too: it is review
        // material even though it is not a reclassification.
        diff.irregularities.forEach(function (row) {
          row.firstSeen = observedMs;
          row.stateAtCapture = stateLine(state);
          row.scoringKind = 'irregularity';
          rows.push(row);
        });
      }
      snapshot[gamePk] = snap;
    });

    if (rows.length) {
      log = ScoringLog.record(currentDate, rows);
      logKey = currentDate;
    }
    renderAll();
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · Scanned ' +
      result.scannable.length + ' game(s) · ' + (log.rows || []).length +
      ' scoring row(s) logged for ' + currentDate);
  }

  /* -------------------------------------------------------------- render */

  function whenHtml(row) {
    var t = FeedOrder.eventTime(row);
    if (!t.iso) {
      var seen = Number.isFinite(Number(row.firstSeen)) ? new Date(Number(row.firstSeen)).toISOString() : '';
      if (!seen) return '';
      return '<span class="when when-soft" title="First observed by this page; the payload carries no event time">🕒 logged ' +
        UI.esc(FeedOrder.clockText(seen)) + '</span>';
    }
    return '<span class="when' + (t.basis === 'official' ? '' : ' when-soft') + '" title="' +
      UI.esc(t.basis === 'official' ? 'Official payload play time (' + t.iso + ')'
        : 'Instant the change was reported to the feed') + '">🕒 ' +
      UI.esc(FeedOrder.clockText(t.iso)) + ' · ' + UI.esc(FeedOrder.agoText(t.iso)) + '</span>';
  }

  function rowHtml(row) {
    var head = (row.awayAbbr && row.homeAbbr)
      ? UI.esc(row.awayAbbr) + ' @ ' + UI.esc(row.homeAbbr)
      : 'Game ' + UI.esc(row.gamePk);
    var bits = [];
    if (row.category === 'irregularity') {
      bits.push('<div class="tracker">' +
        '<div class="tracker-row"><span class="stat-lbl">Flagged</span><span>' +
          UI.esc(row.detail || row.label || '') + '</span></div>' +
        '</div>');
    } else if (row.category === 'scoring_change') {
      bits.push('<div class="tracker">' +
        '<div class="tracker-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc((row.from && row.from.event) || '—') + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc((row.to && row.to.event) || '—') + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Score after play</span><span>' +
          UI.esc(row.scoreActual ? (row.scoreActual.away + '–' + row.scoreActual.home) : '—') +
          '</span></div>' +
        '</div>');
    } else {
      bits.push('<div class="tracker">' +
        '<div class="tracker-row"><span class="stat-lbl">Ruling</span><span>Pending</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Charge decides</span><span>' +
          UI.esc(row.reason || 'Official Scorer Ruling Pending') + '</span></div>' +
        '</div>');
    }
    return '<article class="feed-card">' +
      '<div class="feed-card-head">' +
        '<div><strong>' + head + '</strong><span class="muted"> · ' +
          UI.esc(UI.inningLabel(row.inning, row.halfInning)) + ' · ' +
          UI.esc(row.label || '') + '</span>' + whenHtml(row) + '</div>' +
        '<div><span class="pill ' + (row.category === 'os_pending' ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(row.category === 'os_pending' ? 'Pending'
            : row.category === 'irregularity' ? 'Flagged' : 'Changed') + '</span></div>' +
      '</div>' +
      '<div>' + UI.esc(row.description || row.reason || '') + '</div>' +
      (row.batter && row.batter.name ? '<div class="muted small">' + UI.esc(row.batter.name) +
        (row.pitcher && row.pitcher.name ? ' vs ' + UI.esc(row.pitcher.name) : '') + '</div>' : '') +
      (row.stateAtCapture ? '<div class="muted small">Game state when logged: ' +
        UI.esc(row.stateAtCapture) + '</div>' : '') +
      bits.join('') +
      (row.gamePk ? '<div class="muted small"><a href="game.html?gamePk=' +
        encodeURIComponent(row.gamePk) + '">Open Game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(row.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a></div>' : '') +
    '</article>';
  }

  function renderAll() {
    var rows = FeedOrder.sortRows((log && log.rows) || []);
    var pending = rows.filter(function (r) { return r.category === 'os_pending'; });
    var changes = rows.filter(function (r) { return r.category !== 'os_pending'; });

    var stats = document.getElementById('scoring-stats');
    if (stats) {
      var boxes = [
        ['Pending rulings', pending.length],
        ['Scoring changes', changes.length],
        ['Games logged', Object.keys(liveState).length],
        ['Rows kept', rows.length],
      ];
      stats.innerHTML = boxes.map(function (b) {
        return '<div class="stat-box"><div class="stat-val">' + b[1] + '</div>' +
          '<div class="stat-lbl">' + UI.esc(b[0]) + '</div></div>';
      }).join('');
    }

    var live = document.getElementById('scoring-live');
    if (live) {
      var keys = Object.keys(liveState);
      live.innerHTML = keys.length
        ? '<h2 class="section-title">Live game state at the last scan</h2>' +
          keys.sort().map(function (k) {
            return '<div class="active-row"><strong>' + UI.esc(k) + '</strong> · ' +
              UI.esc(stateLine(liveState[k].state)) + '</div>';
          }).join('')
        : '';
    }

    var pendingEl = document.getElementById('scoring-pending');
    if (pendingEl) {
      pendingEl.innerHTML = pending.length
        ? pending.map(rowHtml).join('')
        : '<div class="empty-state">No pending official-scorer rulings logged for this date.</div>';
    }
    var changesEl = document.getElementById('scoring-changes');
    if (changesEl) {
      changesEl.innerHTML = changes.length
        ? changes.map(rowHtml).join('')
        : '<div class="empty-state">No official scoring changes observed for this date yet. ' +
          'A change can only be logged if this page observed the play before the ruling landed.</div>';
    }
  }

  global.ScoringPage = {
    prevDay: prevDay,
    nextDay: nextDay,
    today: today,
    pickDate: pickDate,
    // Test hooks
    _process: process,
    _rows: function () { return FeedOrder.sortRows((log && log.rows) || []); },
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
