/* ============================================================================
 * scoring-page.js — Independent real-time monitor and persistent audit table
 * for scoring.html (Official Scorer Ruling Pending & Official Scoring Changes).
 *
 * Completely decoupled from reviews-feed.js (the Replay Feed alert system):
 *   - Uses its own isolated `ScoringLog` store (`livpbp_scoring_log_<date>`)
 *   - Never writes to `livpbp_feed_log_*` and never plays alert audio
 *   - Independently polls MLB StatsAPI `feed/live?fields=...` for live and
 *     post-final grace games, plus supports on-demand checks against
 *     `/api/v1/game/changes?sportId=1&updatedSince=...` for delayed post-game
 *     official scoring revisions.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var DEFAULT_POLL_MS = 3000;
  var GRACE_POLL_MS = 30000;
  var IDLE_POLL_MS = 60000;
  var POST_FINAL_GRACE_MS = 30 * 60 * 1000;
  var ALLOWED_POLL_MS = [3000, 5000, 15000];

  // Minimal leaf projection scoped strictly to official scoring fields.
  var SCORING_FIELDS = [
    'gamePk', 'metaData', 'wait', 'timeStamp',
    'gameData', 'game', 'pk', 'datetime', 'dateTime', 'officialDate',
    'status', 'detailedState', 'abstractGameState', 'statusCode',
    'teams', 'away', 'home', 'abbreviation', 'name', 'id',
    'liveData', 'plays', 'allPlays',
    'reviewDetails', 'inProgress', 'isOverturned', 'reviewType',
    'about', 'atBatIndex', 'inning', 'halfInning', 'startTime', 'endTime', 'isComplete', 'playEndTime',
    'result', 'event', 'eventType', 'description', 'awayScore', 'homeScore', 'isOut', 'rbi',
    'runners', 'details', 'runner', 'isScoringEvent', 'playIndex', 'movementReason', 'earned', 'teamUnearned',
    'matchup', 'batter', 'pitcher', 'fullName', 'postOnFirst', 'postOnSecond', 'postOnThird',
    'playEvents', 'index', 'count', 'balls', 'strikes', 'outs', 'pitchNumber', 'isPitch',
  ].join(',');

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var sortMode = 'event'; // 'event' | 'detected'
  var searchQuery = '';
  var monitorRunning = true;
  var pollMs = readPollMs();
  var store = null;
  var scanTimer = null;
  var ticker = null;
  var countdown = 0;
  var scanning = false;
  var latestScan = 0;
  var hasBaseline = false;
  var lastFinalScanAt = {};

  function readPollMs() {
    try {
      var v = Number(localStorage.getItem('livpbp_scoring_poll_ms'));
      if (ALLOWED_POLL_MS.indexOf(v) !== -1) return v;
    } catch (_) { /* ignore */ }
    return DEFAULT_POLL_MS;
  }

  function feedHref(gamePk) {
    return MLBAPI.BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live';
  }

  function init() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('date')) currentDate = params.get('date');
    store = ScoringLog.loadDate(currentDate, function (merged) {
      store = merged;
      renderAll();
    }, { useServer: true, syncFeedLog: true });
    syncDateUI();
    bindControls();
    renderAll();
    scan({ full: true });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopTimers();
      else if (monitorRunning) scan({ full: false });
    });
  }

  function stopTimers() {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function syncDateUI() {
    var picker = document.getElementById('scoring-date-picker');
    var label = document.getElementById('scoring-date-label');
    if (picker) picker.value = currentDate;
    if (label) label.textContent = UI.formatDateLabel(currentDate);
    var url = new URL(window.location.href);
    url.searchParams.set('date', currentDate);
    try { window.history.replaceState({}, '', url.toString()); } catch (_) { /* ignore */ }
  }

  function setStatus(text) {
    var el = document.getElementById('status-line') || document.getElementById('scoring-status-line');
    if (el) el.textContent = text;
  }

  function setActionNotice(text) {
    var el = document.getElementById('scoring-action-notice');
    if (!el) return;
    el.textContent = text || '';
    el.style.display = text ? 'block' : 'none';
  }

  function bindControls() {
    var monitorBtn = document.getElementById('monitor-toggle-btn');
    var scanBtn = document.getElementById('scoring-refresh-btn');
    var changesBtn = document.getElementById('check-changes-btn');
    var pollSel = document.getElementById('scoring-poll-select');
    var sortSel = document.getElementById('scoring-sort-select');
    var searchInput = document.getElementById('scoring-search-input');
    var exportCsvBtn = document.getElementById('export-csv-btn');
    var exportJsonBtn = document.getElementById('export-json-btn');
    var importInput = document.getElementById('import-json-input');
    var syncFeedBtn = document.getElementById('sync-feed-btn');
    var clearBtn = document.getElementById('clear-date-btn');

    function paintMonitorBtn() {
      if (!monitorBtn) return;
      monitorBtn.textContent = monitorRunning ? '⏸ Pause Monitor' : '▶ Resume Monitor';
      monitorBtn.setAttribute('aria-pressed', monitorRunning ? 'true' : 'false');
      monitorBtn.classList.toggle('btn-active', monitorRunning);
    }
    paintMonitorBtn();
    if (pollSel) pollSel.value = String(pollMs);
    if (sortSel) sortSel.value = sortMode;

    if (monitorBtn) {
      monitorBtn.addEventListener('click', function () {
        monitorRunning = !monitorRunning;
        paintMonitorBtn();
        if (monitorRunning) scan({ full: false });
        else {
          stopTimers();
          var cd = document.getElementById('scoring-countdown');
          if (cd) cd.textContent = 'paused';
        }
      });
    }
    if (scanBtn) scanBtn.addEventListener('click', function () { scan({ full: true }); });
    if (changesBtn) changesBtn.addEventListener('click', checkGameChangesApi);
    if (pollSel) {
      pollSel.addEventListener('change', function () {
        var v = Number(pollSel.value);
        if (ALLOWED_POLL_MS.indexOf(v) !== -1) {
          pollMs = v;
          try { localStorage.setItem('livpbp_scoring_poll_ms', String(pollMs)); } catch (_) { /* ignore */ }
        }
      });
    }
    if (sortSel) {
      sortSel.addEventListener('change', function () {
        sortMode = sortSel.value === 'detected' ? 'detected' : 'event';
        renderTable();
      });
    }
    if (searchInput) {
      searchInput.addEventListener('input', function () {
        searchQuery = String(searchInput.value || '').trim().toLowerCase();
        renderTable();
      });
    }
    if (exportCsvBtn) {
      exportCsvBtn.addEventListener('click', function () {
        downloadFile('mlb-scoring-log-' + currentDate + '.csv',
          ScoringLog.toCsv(store), 'text/csv;charset=utf-8');
        setActionNotice('Exported ' + (store.entries || []).length +
          ' row(s) to mlb-scoring-log-' + currentDate + '.csv.');
      });
    }
    if (exportJsonBtn) {
      exportJsonBtn.addEventListener('click', function () {
        downloadFile('mlb-scoring-log-' + currentDate + '.json',
          ScoringLog.toJson(store), 'application/json;charset=utf-8');
        setActionNotice('Exported ' + (store.entries || []).length +
          ' row(s) to mlb-scoring-log-' + currentDate + '.json.');
      });
    }
    if (importInput) {
      importInput.addEventListener('change', function () {
        var file = importInput.files && importInput.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            var imported = ScoringLog.parseImportJson(String(reader.result || ''), currentDate);
            store = ScoringLog.mergeStores(store, imported);
            store = ScoringLog.saveDate(currentDate, store, { useServer: true });
            renderAll();
            setActionNotice('Imported & merged ' + imported.entries.length + ' row(s) into ' + currentDate + '.');
          } catch (err) {
            setActionNotice('Import failed: ' + err.message);
          }
          importInput.value = '';
        };
        reader.readAsText(file);
      });
    }
    if (syncFeedBtn) {
      syncFeedBtn.addEventListener('click', function () {
        var rows = ScoringLog.readOnlyFromFeedLog(currentDate);
        if (!rows.length) {
          setActionNotice('No pending rulings or scoring changes cached from Replay Feed for ' + currentDate + '.');
          return;
        }
        store = ScoringLog.mergeStores(store, { v: 1, date: currentDate, entries: rows });
        store = ScoringLog.saveDate(currentDate, store, { useServer: true });
        renderAll();
        setActionNotice('Synced ' + rows.length + ' row(s) (read-only copy; Replay Feed log untouched).');
      });
    }
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        if (typeof window.confirm === 'function' &&
          !window.confirm('Clear saved scoring log for ' + currentDate + '? (Replay Feed alerts will NOT be affected.)')) {
          return;
        }
        store = ScoringLog.clearDate(currentDate);
        hasBaseline = false;
        renderAll();
        setActionNotice('Cleared scoring log for ' + currentDate + '. Replay Feed alert log untouched.');
      });
    }
  }

  function downloadFile(filename, content, mime) {
    var blob = new Blob([content], { type: mime });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  /* ------------------------------------------------ game/changes API check */

  function checkGameChangesApi() {
    var box = document.getElementById('changes-api-result');
    var since = currentDate + 'T00:00:00Z';
    var url = MLBAPI.BASE_V1 + '/game/changes?sportId=1&updatedSince=' + encodeURIComponent(since);
    if (box) box.innerHTML = '<div class="muted small">Querying official MLB game/changes API…</div>';
    MLBAPI.getGameChanges(since, {
      fields: 'totalItems,dates,date,games,gamePk,officialDate,status,detailedState,teams,away,home,team,abbreviation',
    })
      .then(function (data) {
        var matching = [];
        (data.dates || []).forEach(function (d) {
          (d.games || []).forEach(function (g) {
            if (g.officialDate === currentDate || d.date === currentDate) matching.push(g);
          });
        });
        store.lastChangesCheck = new Date().toISOString();
        store = ScoringLog.saveDate(currentDate, store, { useServer: true });
        if (!box) return;
        if (!matching.length) {
          box.innerHTML = '<div class="muted small">Checked ' +
            UI.formatTimeTag(store.lastChangesCheck) +
            ' — 0 games with <code>officialDate=' + UI.esc(currentDate) +
            '</code> reported modified since <code>' + UI.esc(since) + '</code> ' +
            '(total across sportId=1: ' + UI.esc(data.totalItems || 0) + '). ' +
            '<a href="' + UI.esc(url) + '" target="_blank" rel="noopener">Official game/changes response</a></div>';
          return;
        }
        var links = matching.slice(0, 15).map(function (g) {
          var aw = (g.teams && g.teams.away && g.teams.away.team && g.teams.away.team.abbreviation) || 'AWY';
          var hm = (g.teams && g.teams.home && g.teams.home.team && g.teams.home.team.abbreviation) || 'HOM';
          return '<a href="' + UI.esc(feedHref(g.gamePk)) + '" target="_blank" rel="noopener">' +
            UI.esc(aw + '@' + hm) + ' (' + UI.esc(g.gamePk) + ')</a>';
        }).join(' · ');
        box.innerHTML = '<div class="small">Checked ' + UI.formatTimeTag(store.lastChangesCheck) +
          ' — <strong>' + matching.length + '</strong> game(s) for ' + UI.esc(currentDate) +
          ' updated since <code>' + UI.esc(since) + '</code>: ' + links +
          ' · <a href="' + UI.esc(url) + '" target="_blank" rel="noopener">Official API JSON</a></div>';
        // Immediately re-scan the slate to diff against any stored snapshots.
        scan({ full: true });
      })
      .catch(function (err) {
        if (box) {
          box.innerHTML = '<div class="muted small">game/changes check failed: ' +
            UI.esc(err.message) + '</div>';
        }
      });
  }

  /* --------------------------------------------------- independent scanner */

  function shouldFetchGame(game, fullScan, nowMs) {
    if (fullScan || !hasBaseline) return true;
    var state = game.status && game.status.abstractGameState;
    if (state === 'Live') return true;
    var pk = String(game.gamePk);
    if (!store.snapshots || !store.snapshots[pk]) return true;
    var finalAt = store.grace && store.grace['finalAt:' + pk];
    if (typeof finalAt === 'number' && (nowMs - finalAt) < POST_FINAL_GRACE_MS) {
      return (nowMs - (lastFinalScanAt[pk] || 0)) >= GRACE_POLL_MS;
    }
    return false;
  }

  function scheduleNextScan(games) {
    stopTimers();
    if (!monitorRunning || document.hidden) return;
    var anyLive = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var nowMs = Date.now();
    var inGrace = !anyLive && Object.keys((store && store.grace) || {}).some(function (k) {
      return k.indexOf('finalAt:') === 0 && (nowMs - store.grace[k]) < POST_FINAL_GRACE_MS;
    });
    var delay = anyLive ? pollMs : (inGrace ? GRACE_POLL_MS : IDLE_POLL_MS);
    countdown = Math.max(1, Math.round(delay / 1000));
    paintCountdown();
    ticker = setInterval(function () {
      countdown = Math.max(0, countdown - 1);
      paintCountdown();
    }, 1000);
    scanTimer = setTimeout(function () { scan({ full: false }); }, delay);
  }

  function paintCountdown() {
    var el = document.getElementById('scoring-countdown');
    if (el) el.textContent = countdown > 0 ? countdown + 's' : '';
  }

  function scan(options) {
    if (scanning) return;
    var fullScan = !options || options.full !== false;
    scanning = true;
    var reqId = (latestScan += 1);
    var dateAtScan = currentDate;
    var tStart = Date.now();
    if (!hasBaseline || fullScan) {
      setStatus('Scanning MLB games for official scorer rulings & scoring changes…');
    }

    MLBAPI.getSchedule(dateAtScan, { hydrate: 'team' })
      .then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var scannable = games.filter(function (g) {
          return g.status && g.status.abstractGameState !== 'Preview';
        });
        var nowMs = Date.now();
        var anyLive = games.some(function (g) {
          return g.status && g.status.abstractGameState === 'Live';
        });
        return Promise.all(scannable.map(function (g) {
          if (!shouldFetchGame(g, fullScan, nowMs)) {
            return { skipped: true, game: g, feed: null };
          }
          return MLBAPI.getGameLive(g.gamePk, {
            fields: SCORING_FIELDS,
            retries: anyLive && !fullScan ? 0 : 1,
            timeout: anyLive && !fullScan ? 8000 : 15000,
          })
            .then(function (feed) { return { skipped: false, game: g, feed: feed }; })
            .catch(function () { return { skipped: false, game: g, feed: null }; });
        })).then(function (results) {
          return { games: games, scannable: scannable, results: results, elapsedMs: Date.now() - tStart };
        });
      })
      .then(function (res) {
        if (reqId !== latestScan || dateAtScan !== currentDate) return;
        ingestScan(res);
        scheduleNextScan(res.games);
      })
      .catch(function (err) {
        if (reqId !== latestScan) return;
        setStatus('Scan error: ' + err.message);
        scheduleNextScan([]);
      })
      .then(function () { scanning = false; });
  }

  function ingestScan(res) {
    var collected = [];
    var nextSnaps = Object.assign({}, (store && store.snapshots) || {});
    var nextGrace = Object.assign({}, (store && store.grace) || {});
    var nowMs = Date.now();
    var failed = 0;

    res.results.forEach(function (item) {
      if (item.skipped) return;
      if (!item.feed) { failed += 1; return; }
      var feed = item.feed;
      var pk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (item.game && item.game.gamePk) || '');
      if (!pk) return;

      var pending = Reviews.extractPendingRulings(feed);
      pending.forEach(function (p) {
        p.firstObservedAt = p.firstObservedAt || new Date().toISOString();
      });
      collected = collected.concat(pending);

      var snap = Reviews.snapshotPlays(feed);
      var prev = nextSnaps[pk] || null;
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes);
      }
      var stObj = (feed.gameData && feed.gameData.status) || {};
      if (stObj.abstractGameState === 'Final') {
        lastFinalScanAt[pk] = nowMs;
        if (prev && prev.detailedState && !/Final|Game Over|Completed/i.test(prev.detailedState)) {
          nextGrace['finalAt:' + pk] = nowMs;
        }
      }
      nextSnaps[pk] = snap;
    });

    hasBaseline = true;
    store = ScoringLog.mergeStores(store, {
      v: 1,
      date: currentDate,
      entries: collected,
      snapshots: nextSnaps,
      grace: nextGrace,
    });
    store = ScoringLog.saveDate(currentDate, store, { useServer: true });
    renderAll();

    var okCount = res.scannable.length - failed;
    var storageNote = ScoringLog.isServerAvailable() ? 'local + server' : 'browser localStorage';
    setStatus('Updated ' + UI.formatTimeSeconds(new Date().toISOString()) +
      ' · Scanned ' + okCount + '/' + res.scannable.length + ' game(s) · ' +
      res.elapsedMs + ' ms · Persisted in ' + storageNote +
      (MLBAPI.quietRemainingMs() > 0 ? ' · API asked us to slow down' : ''));
  }

  /* --------------------------------------------------------------- render */

  function renderAll() {
    renderStats();
    renderTabs();
    renderSavedDates();
    renderTable();
  }

  function renderStats() {
    var el = document.getElementById('scoring-stats');
    if (!el) return;
    var rows = (store && store.entries) || [];
    var pendingNow = rows.filter(function (r) { return r.category === 'os_pending' && r.status !== 'resolved'; }).length;
    var resolvedPending = rows.filter(function (r) {
      return (r.category === 'os_pending' && r.status === 'resolved') ||
        (r.category === 'scoring_change' && r.fromPending);
    }).length;
    var changes = rows.filter(function (r) { return r.category === 'scoring_change'; }).length;
    var boxes = [
      ['Total Logged', rows.length],
      ['Pending Rulings', pendingNow],
      ['Resolved Pending', resolvedPending],
      ['Scoring Changes', changes],
    ];
    el.innerHTML = boxes.map(function (b) {
      return '<div class="stat-box"><div class="stat-val">' + b[1] + '</div>' +
        '<div class="stat-lbl">' + UI.esc(b[0]) + '</div></div>';
    }).join('');
  }

  var TABS = [
    { id: 'all', label: 'All Logged' },
    { id: 'pending', label: '⏳ Pending Rulings' },
    { id: 'resolved', label: '✅ Resolved Pending' },
    { id: 'scoring_change', label: '✏️ Scoring Changes' },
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
        renderTable();
      });
    });
  }

  function renderSavedDates() {
    var el = document.getElementById('saved-dates-wrap');
    if (!el) return;
    var dates = ScoringLog.listStoredDates().filter(function (d) { return d.count > 0; });
    if (!dates.length) {
      el.innerHTML = '<span class="muted small">Saved dates (30-day browser storage): none with logged scoring entries yet.</span>';
      return;
    }
    el.innerHTML = '<span class="muted small">Saved dates: </span>' +
      dates.map(function (d) {
        return '<button class="date-chip' + (d.date === currentDate ? ' active' : '') +
          '" data-date="' + UI.esc(d.date) + '">' + UI.esc(d.date) +
          ' <span class="badge">' + d.count + '</span></button>';
      }).join(' ');
    Array.prototype.forEach.call(el.querySelectorAll('.date-chip'), function (btn) {
      btn.addEventListener('click', function () {
        goToDate(btn.dataset.date);
      });
    });
  }

  function matchesFilter(r) {
    if (currentTab === 'pending' && !(r.category === 'os_pending' && r.status !== 'resolved')) return false;
    if (currentTab === 'resolved' &&
      !((r.category === 'os_pending' && r.status === 'resolved') ||
        (r.category === 'scoring_change' && r.fromPending))) return false;
    if (currentTab === 'scoring_change' && r.category !== 'scoring_change') return false;
    if (searchQuery) {
      var hay = [
        r.awayAbbr, r.homeAbbr, r.batterName, r.pitcherName,
        r.description, r.reason,
        r.from && r.from.event, r.to && r.to.event,
        r.beforeState && r.beforeState.description,
        r.afterState && r.afterState.description,
        String(r.gamePk || ''),
      ].join(' ').toLowerCase();
      if (hay.indexOf(searchQuery) === -1) return false;
    }
    return true;
  }

  function fmtScore(s) {
    if (!s || (s.away === null && s.home === null)) return '—';
    return (s.away === null ? '—' : s.away) + '–' + (s.home === null ? '—' : s.home);
  }

  function renderTable() {
    var tbody = document.getElementById('scoring-table-body');
    var countEl = document.getElementById('scoring-row-count');
    if (!tbody) return;
    var cmp = sortMode === 'detected'
      ? ScoringLog.compareByDetectedTime
      : ScoringLog.compareByEventTime;
    var rows = ((store && store.entries) || []).filter(matchesFilter).sort(cmp);
    if (countEl) {
      countEl.textContent = 'Showing ' + rows.length + ' of ' +
        ((store && store.entries) || []).length + ' persisted row(s) for ' + currentDate;
    }
    if (!rows.length) {
      var schedUrl = MLBAPI.BASE_V1 + '/schedule?sportId=1&date=' +
        encodeURIComponent(currentDate) + '&hydrate=team';
      tbody.innerHTML = '<tr><td colspan="7" class="muted">No official scorer pending rulings or ' +
        'scoring changes logged for this date/filter yet. Keep this page open during live games ' +
        '(and up to 30 minutes after Final) to capture reclassifications in real time, or use ' +
        '<strong>Check game/changes API</strong> / <strong>Import JSON</strong>.</td>' +
        '<td><a href="' + UI.esc(schedUrl) + '" target="_blank" rel="noopener">MLB schedule</a></td></tr>';
      return;
    }

    tbody.innerHTML = rows.map(function (r) {
      var evTime = UI.formatTimeTag(r.eventTimestamp || r.timestamp);
      var feedTime = r.feedTimeStamp ? UI.formatTimeTag(r.feedTimeStamp, 'Feed') : '';
      var pillClass = r.category === 'os_pending'
        ? (r.status === 'resolved' ? 'pill-final' : 'pill-review')
        : 'pill-change';
      var typeText = r.category === 'os_pending'
        ? (r.status === 'resolved' ? 'Pending → Resolved' : 'Pending Ruling')
        : (r.fromPending ? 'Pending → Scored' : (r.earnedChanged ? 'Earned/Unearned Change' : 'Scoring Change'));

      var initialCall = r.category === 'os_pending'
        ? 'Official Scorer Ruling Pending'
        : ((r.from && (r.from.event || r.from.eventType)) || '');
      var initialDesc = (r.beforeState && r.beforeState.description) ||
        (r.from && r.from.description) ||
        (r.category === 'os_pending' ? (r.description || r.reason || '') : '');

      var updatedCall = (r.to && (r.to.event || r.to.eventType)) ||
        (r.category === 'os_pending' && r.status !== 'resolved' ? '' : '');
      var updatedDesc = (r.afterState && r.afterState.description) ||
        (r.to && r.to.description) ||
        (r.category === 'scoring_change' ? (r.description || '') : '');

      var stateBits = [];
      if (r.scoreBefore && r.scoreActual && fmtScore(r.scoreBefore) !== fmtScore(r.scoreActual)) {
        stateBits.push('Score ' + fmtScore(r.scoreBefore) + ' → ' + fmtScore(r.scoreActual));
      } else if (r.scoreActual) {
        stateBits.push('Score ' + fmtScore(r.scoreActual));
      }
      if (typeof r.outsBefore === 'number' && typeof r.outsAfter === 'number' && r.outsBefore !== r.outsAfter) {
        stateBits.push('Outs ' + r.outsBefore + ' → ' + r.outsAfter);
      } else if (typeof r.outsAfter === 'number') {
        stateBits.push(r.outsAfter + ' out' + (r.outsAfter === 1 ? '' : 's'));
      }
      if (r.pitchCount) stateBits.push('Pitch ' + r.pitchCount);
      if (typeof r.pendingDurationSec === 'number') {
        stateBits.push('Pending ' + r.pendingDurationSec + 's');
      }
      if (r.reviewCoincided) stateBits.push('Coincided with replay review');
      if (Array.isArray(r.history) && r.history.length > 2) {
        stateBits.push('Trail: ' + r.history.map(function (h) { return h.event || h.eventType; }).join(' → '));
      }

      var srcCell = r.gamePk
        ? '<a href="game.html?gamePk=' + encodeURIComponent(r.gamePk) + '">Game</a> · ' +
          '<a href="' + UI.esc(feedHref(r.gamePk)) + '" target="_blank" rel="noopener">MLB feed</a>'
        : '<a href="https://statsapi.mlb.com/api/v1/eventTypes" target="_blank" rel="noopener">MLB API</a>';

      return '<tr>' +
        '<td>' + (evTime || '<span class="muted">—</span>') +
          (feedTime ? '<div class="muted small">' + feedTime + '</div>' : '') + '</td>' +
        '<td><strong>' + UI.esc(r.awayAbbr || '') + ' @ ' + UI.esc(r.homeAbbr || '') + '</strong>' +
          '<div class="muted small">' + UI.esc(UI.inningLabel(r.inning, r.halfInning)) + '</div></td>' +
        '<td><span class="pill ' + pillClass + '">' + UI.esc(typeText) + '</span></td>' +
        '<td>' + (r.batterName ? '<div>' + UI.esc(r.batterName) + '</div>' : '<span class="muted">—</span>') +
          (r.pitcherName ? '<div class="muted small">vs ' + UI.esc(r.pitcherName) + '</div>' : '') + '</td>' +
        '<td>' + (initialCall ? '<strong>' + UI.esc(initialCall) + '</strong>' : '') +
          (initialDesc ? '<div class="small muted">' + UI.esc(initialDesc) + '</div>' : '') + '</td>' +
        '<td>' + (updatedCall ? '<strong>' + UI.esc(updatedCall) + '</strong>' : '<span class="muted">Awaiting official call</span>') +
          (updatedDesc ? '<div class="small">' + UI.esc(updatedDesc) + '</div>' : '') + '</td>' +
        '<td class="small muted">' + UI.esc(stateBits.join(' · ') || '—') + '</td>' +
        '<td class="small">' + srcCell + '</td>' +
      '</tr>';
    }).join('');
  }

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    hasBaseline = false;
    lastFinalScanAt = {};
    stopTimers();
    store = ScoringLog.loadDate(currentDate, function (merged) {
      store = merged;
      renderAll();
    }, { useServer: true, syncFeedLog: true });
    syncDateUI();
    renderAll();
    if (monitorRunning) scan({ full: true });
  }

  function prevDay() { goToDate(UI.shiftDate(currentDate, -1)); }
  function nextDay() { goToDate(UI.shiftDate(currentDate, 1)); }
  function today() { goToDate(UI.todayStr()); }
  function pickDate() {
    var picker = document.getElementById('scoring-date-picker');
    if (picker && picker.value) goToDate(picker.value);
  }

  global.ScoringPage = {
    prevDay: prevDay,
    nextDay: nextDay,
    today: today,
    pickDate: pickDate,
    scan: scan,
    checkGameChangesApi: checkGameChangesApi,
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
