/* ============================================================================
 * reviews-feed.js — the all-games Replay Feed page (reviews.html).
 *
 * One scan:
 *   1. GET /api/v1/schedule  (hydrate=team,review)   → slate + manager counters
 *   2. for every game that is not Preview:
 *        GET /api/v1.1/game/{gamePk}/feed/live?fields=…
 *      (the `fields` projection keeps the per-game payload small while still
 *       carrying reviewDetails, absChallenges and the play list)
 *   3. parse reviews + pending rulings, diff play snapshots for scoring changes
 *   4. merge into the persistent feed log and re-render
 *
 * Everything shown is read from the official payload. Anything the payload does
 * not support is marked "not observed" / "pending" or surfaced as an
 * irregularity — never inferred.
 * ==========================================================================*/
(function (global) {
  'use strict';

  // Five-second live cadence is an app polling target, not an MLB delivery SLA.
  // MLB's HTTP 429 quiet window always overrides it.
  // 4 s while any game is live: the fastest cadence this client asks for. It is
  // a polling target, not a claim about MLB's own delivery speed; the HTTP 429
  // quiet window always overrides it. Final games are re-read every 2 min so a
  // post-game official scoring change is still seen; 30 s is the idle pace.
  var LIVE_SCAN_MS = 4000;
  var FINAL_SCAN_MS = 120000;
  var MAX_IN_FLIGHT = 4;
  var IDLE_SCAN_MS = 30000;
  var SOUND_COOLDOWN_MS = 2500;

  // NOTE: the `fields` projection is leaf-name based. Naming `reviewDetails` alone
  // returns `"reviewDetails": {}` — the object arrives empty and every row collapses
  // to "Replay Review / Unknown". The four leaf names below must stay in the list;
  // tools/review-test.mjs asserts it, and docs/verification-report.md records the
  // before/after payloads.
  var FEED_FIELDS = [
    'liveData', 'plays', 'allPlays', 'reviewDetails', 'reviewType',
    'challengeTeamId', 'isOverturned', 'inProgress', 'about', 'atBatIndex', 'inning',
    'halfInning', 'startTime', 'endTime', 'result', 'event', 'eventType', 'description',
    'awayScore', 'homeScore', 'isOut', 'rbi', 'runners', 'details', 'isScoringEvent',
    'playIndex',
    'movementReason', 'matchup', 'batter', 'pitcher', 'fullName', 'id', 'playEvents',
    'count', 'balls', 'strikes', 'outs', 'pitchNumber', 'isPitch', 'gameData', 'game',
    'pk', 'season', 'gameDate', 'scheduledInnings', 'status', 'detailedState',
    'abstractGameState', 'teams', 'away', 'home', 'abbreviation', 'review', 'used',
    'remaining', 'absChallenges', 'usedSuccessful', 'usedFailed', 'linescore',
    // StatsAPI `fields` keeps only the keys it is given, at every depth:
    // `reviewDetails` alone comes back as `{}`. Its children, the pitch-event
    // position (`playEvents[].index`) and the team names used by the challenger
    // fallback must be listed explicitly. Verified 2026-11-20:
    // https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=liveData,plays,allPlays,about,atBatIndex,reviewDetails
    'isOverturned', 'inProgress', 'reviewType', 'challengeTeamId', 'index',
    'teamName', 'clubName', 'shortName', 'name',
  ].join(',');

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var log = null;
  var snapshot = {};
  var scanTimer = null;
  var ticker = null;
  var countdown = 0;
  var scoringLogTab = 'all';
  var scanning = false;
  var latestScan = 0;
  var soundOn = localStorage.getItem('livpbp_sound') === '1';
  var notifyOn = localStorage.getItem('livpbp_notify') === '1';
  var lastChimeAt = 0;
  var lastAlertAt = 0;
  var seenEntries = {};
  var audioCtx = null;
  var registryReady = Promise.resolve();

  function init() {
    var params = new URLSearchParams(window.location.search);
    if (params.get('date')) currentDate = params.get('date');
    // The official status registry supplies review reasons and boundary labels;
    // the first scan waits for it so labels are right from the first render.
    registryReady = MLBAPI.getGameStatusRegistry()
      .then(function (rows) { Reviews.buildStatusMap(rows); })
      .catch(function (err) { console.warn('gameStatus registry unavailable', err); });
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      rebuildSeen();
      renderAll();
      // Subscribe to the optional server push only once we know it is there.
      if (FeedLog.isServerAvailable()) attachStream();
    });
    rebuildSeen();
    syncDateUI();
    bindControls();
    renderAll();
    if (FeedLog.isServerAvailable()) attachStream();
    scan();
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopTimers();
      else { scan(); }
    });
  }

  function attachStream() {
    FeedLog.subscribe(currentDate, function (incoming) {
      if (incoming.date && incoming.date !== currentDate) return;
      log = FeedLog.mergeLogs(log, incoming);
      rebuildSeen();
      renderAll();
    });
  }

  function stopTimers() {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function rebuildSeen() {
    seenEntries = {};
    (log.entries || []).forEach(function (row) { seenEntries[row.id] = row; });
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

  /**
   * Health of the most recent scan, so a failed refresh can never leave old
   * totals looking current. `reason` is shown on the page; the totals are kept
   * but explicitly labelled, never silently presented as up to date.
   */
  var scanHealth = { stale: false, reason: '', failedGames: 0, scanned: 0 };

  function setScanHealth(health) {
    scanHealth = health;
  }

  function MBLAPI_QUIET_TAIL() {
    return MLBAPI.quietRemainingMs() > 0 ? ' · API asked us to slow down' : '';
  }

  function setStatus(text) {
    var el = document.getElementById('status-line');
    if (el) el.textContent = text;
  }

  /** The official StatsAPI feed URL every rendered row is sourced from. */
  function sourceHref(gamePk) {
    return MLBAPI.BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live';
  }

  /* -------------------------------------------------------------- controls */

  function bindControls() {
    var soundBtn = document.getElementById('sound-toggle-btn');
    var notifyBtn = document.getElementById('notify-toggle-btn');
    var refreshBtn = document.getElementById('refresh-btn');

    function paintButtons() {
      if (soundBtn) soundBtn.textContent = soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      if (notifyBtn) notifyBtn.textContent = notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      if (soundBtn) soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
      if (notifyBtn) notifyBtn.setAttribute('aria-pressed', notifyOn ? 'true' : 'false');
    }
    paintButtons();

    var testBtn = document.getElementById('sound-test-btn');
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        chime(true); // force a preview, independent of the on/off state
        setStatus('Alert sound test — this is the sound every new feed event plays.');
      });
    }
    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        localStorage.setItem('livpbp_sound', soundOn ? '1' : '0');
        if (soundOn) chime(true); // user gesture: preview and unlock the audio context
        paintButtons();
      });
    }
    if (notifyBtn) {
      notifyBtn.addEventListener('click', function () {
        if (!notifyOn && typeof Notification !== 'undefined' &&
          Notification.permission === 'default') {
          Notification.requestPermission();
        }
        notifyOn = !notifyOn;
        localStorage.setItem('livpbp_notify', notifyOn ? '1' : '0');
        paintButtons();
      });
    }
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });
  }

  /* ---------------------------------------------------------------- sound */

  /** A soft three-second rain-drop chime made with WebAudio, no audio asset. */
  function chime(forcePreview) {
    if (!soundOn) return;
    var now = Date.now();
    if (!forcePreview && now - lastChimeAt < SOUND_COOLDOWN_MS) return;
    lastChimeAt = now;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var ctx = audioCtx;
      var start = ctx.currentTime;
      [0, 0.32, 0.68].forEach(function (offset, i) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1046 - i * 92, start + offset);
        osc.frequency.exponentialRampToValueAtTime(740 - i * 48, start + offset + 0.3);
        gain.gain.setValueAtTime(0.0001, start + offset);
        gain.gain.exponentialRampToValueAtTime(0.045, start + offset + 0.04);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.85);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start + offset);
        osc.stop(start + offset + 0.9);
      });
      [659.25, 880].forEach(function (freq, i) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        var at = start + 1.05 + i * 0.25;
        gain.gain.setValueAtTime(0.0001, at);
        gain.gain.exponentialRampToValueAtTime(0.055, at + 0.08);
        gain.gain.exponentialRampToValueAtTime(0.0001, at + 1.75);
        osc.connect(gain).connect(ctx.destination);
        osc.start(at);
        osc.stop(at + 1.8);
      });
    } catch (err) {
      console.warn('ReplayFeed: chime unavailable', err);
    }
  }

  function notify(title, body) {
    if (!notifyOn) return;
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      new Notification(title, { body: body, tag: 'livpbp-run-risk' });
    } catch (err) {
      console.warn('ReplayFeed: notification failed', err);
    }
  }

  /* ------------------------------------------------------------------ scan */

  var SCHEDULE_TTL_MS = 12000;
  var cachedSlate = [];
  var cachedSlateAt = 0;
  var cachedSlateDate = '';

  function slateIsFresh() {
    return cachedSlateDate === currentDate && cachedSlate.length > 0 &&
      (Date.now() - cachedSlateAt) < SCHEDULE_TTL_MS;
  }

  /**
   * Fetch the scanned game feeds inside a small concurrency window: a 15-game
   * slate neither fires 15 simultaneous requests (which the API may throttle)
   * nor serialises into one slow round trip per game. Recent round trips are
   * kept so the status line can report the fastest one.
   */
  var feedLatency = [];

  function fetchFeeds(gamePks) {
    var results = new Array(gamePks.length);
    var next = 0;
    function worker() {
      if (next >= gamePks.length) return Promise.resolve();
      var i = next;
      next += 1;
      var startedAt = Date.now();
      return MLBAPI.getGameLive(gamePks[i], { fields: FEED_FIELDS, retries: 0, timeout: 8000 })
        .then(function (feed) {
          results[i] = feed;
          feedLatency.push(Date.now() - startedAt);
          if (feedLatency.length > 40) feedLatency.shift();
        })
        .catch(function () { results[i] = null; })
        .then(worker);
    }
    var workers = [];
    for (var w = 0; w < Math.min(MAX_IN_FLIGHT, gamePks.length); w += 1) workers.push(worker());
    return Promise.all(workers).then(function () { return results; });
  }

  function fastestFeedMs() {
    if (!feedLatency.length) return NaN;
    return Math.min.apply(null, feedLatency);
  }

  function scheduleNextScan(games) {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var finished = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Final';
    });
    // A finished game is still re-read: MLB edits official scoring after the
    // final out, which is exactly the change the scoring log must capture.
    var delay = live ? LIVE_SCAN_MS : (finished ? FINAL_SCAN_MS : IDLE_SCAN_MS);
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
    if (el) el.textContent = countdown > 0 ? countdown + 's' : '';
  }

  function scan() {
    if (scanning) return;
    scanning = true;
    var request = (latestScan += 1);
    var dateAtScan = currentDate;
    setStatus('Scanning games for reviews & challenges…');

    // The slate changes state rarely (Preview → Live → Final), so it is cached
    // for 12 s: between those requests the loop goes straight to the game
    // feeds, which is where alert latency actually lives.
    var slate = slateIsFresh()
      ? Promise.resolve(cachedSlate)
      : registryReady.then(function () {
        return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
      }).then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        cachedSlate = games;
        cachedSlateAt = Date.now();
        cachedSlateDate = currentDate;
        return games;
      });

    slate
      .then(function (games) {
        var scannable = games.filter(function (g) {
          return g.status && g.status.abstractGameState !== 'Preview';
        });
        return fetchFeeds(scannable.map(function (g) { return g.gamePk; }))
          .then(function (feeds) {
            return { games: games, scannable: scannable, feeds: feeds };
          });
      })
      .then(function (result) {
        if (request !== latestScan || dateAtScan !== currentDate) return;
        process(result);
        scheduleNextScan(result.games);
      })
      .catch(function (err) {
        if (request !== latestScan) return;
        console.error(err);
        // Keep whatever was already collected, but say plainly that it is old.
        setScanHealth({
          stale: true,
          reason: 'Latest update failed: ' + err.message,
          failedGames: 0,
          scanned: 0,
        });
        renderAll();
        setStatus('Error scanning schedule: ' + err.message);
        // Retry soon, but not in a tight loop against a failing API.
        scheduleNextScan([{ status: { abstractGameState: 'Live' } }], 15000);
      })
      .then(function () { scanning = false; });
  }

  function process(result) {
    var collected = [];
    var irregularities = [];
    var snapshotNext = {};
    var ripples = [];

    // A feed that could not be fetched is *not* evidence that the game had no
    // reviews, so the totals below cannot be presented as complete.
    var unscanned = result.feeds.filter(function (f) { return !f; }).length;

    result.feeds.forEach(function (feed, idx) {
      if (!feed) return;
      var game = result.scannable[idx];
      var gamePk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (game && game.gamePk) || idx);
      var reviews = Reviews.extractGameReviews(feed);
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(reviews, pending);

      // Scoring changes: diff against the previous observation.
      var snap = Reviews.snapshotPlays(feed);
      var prev = (log.snapshots && log.snapshots[gamePk]) || null;
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap, new Date().toISOString());
        collected = collected.concat(diff.changes);
        irregularities = irregularities.concat(diff.irregularities);
      }
      snapshotNext[gamePk] = snap;

      // Counter irregularities (a used counter moving backwards).
      var counters = Reviews.counterSnapshot(feed);
      var prevCounters = (log.grace && log.grace['counters:' + gamePk]) || null;
      if (prevCounters) {
        Reviews.diffCounters(prevCounters, counters).forEach(function (row) {
          row.gamePk = Number(gamePk);
          row.awayAbbr = snap.awayAbbr;
          row.homeAbbr = snap.homeAbbr;
          irregularities.push(row);
        });
      }
      log.grace = log.grace || {};
      log.grace['counters:' + gamePk] = counters;

      reviews.forEach(function (r) {
        if (r.inProgress && r.runsAtRisk > 0) ripples.push(r);
      });
    });

    // New events and official review-state transitions are alertable. Poll-only
    // field changes such as challenge counters do not repeatedly chime.
    var fresh = collected.filter(function (row) {
      if (!row || !row.id) return false;
      var previous = seenEntries[row.id];
      if (!previous) return true;
      return row.category !== 'scoring_change' && row.category !== 'os_pending' &&
        (previous.inProgress !== row.inProgress || previous.isOverturned !== row.isOverturned ||
          previous.outcome !== row.outcome || previous.runsAtRisk !== row.runsAtRisk ||
          JSON.stringify(previous.scoreActual) !== JSON.stringify(row.scoreActual) ||
          JSON.stringify(previous.possibleAfter) !== JSON.stringify(row.possibleAfter));
    });
    collected.forEach(function (row) {
      if (row && row.id) seenEntries[row.id] = row;
    });

    var alertable = fresh.filter(function (row) {
      // Sound covers the alert categories (including ABS challenges), but the
      // official-scoring log and data-quality notes remain deliberately quiet.
      return row.category !== 'scoring_change' && row.category !== 'os_pending' &&
        row.category !== 'irregularity';
    });
    var riskNow = fresh.filter(function (row) { return row.inProgress && row.runsAtRisk > 0; });
    if (alertable.length || riskNow.length) {
      chime();
      lastAlertAt = Date.now();
      if (riskNow.length) {
        notify('Runs at risk', riskNow.map(function (r) {
          return r.awayAbbr + ' @ ' + r.homeAbbr + ' — ' + r.runsAtRisk + ' run(s) at risk';
        }).join('\n'));
      }
    }

    var merged = FeedLog.mergeLogs(log, {
      v: 1,
      date: currentDate,
      entries: collected,
      snapshots: {},
      irregularities: {},
    });
    merged.snapshots = snapshotNext;
    irregularities.forEach(function (row) {
      if (row && row.id) merged.irregularities[row.id] = row;
    });
    merged.savedAt = Date.now();
    log = FeedLog.saveDate(currentDate, merged);

    var scanned = result.scannable.length - unscanned;
    setScanHealth({
      stale: false,
      reason: unscanned
        ? 'Totals incomplete: ' + unscanned + ' of ' + result.scannable.length +
          ' scanned game feed(s) were unavailable, so reviews in those games are unknown, not absent.'
        : '',
      failedGames: unscanned,
      scanned: scanned,
    });

    renderAll();
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · Scanned ' +
      scanned + '/' + result.scannable.length + ' game(s)' +
      (MBLAPI_QUIET_TAIL()));
  }

  /* --------------------------------------------------------------- render */

  function allEntries() {
    var entries = (log.entries || []).slice();
    var irregular = Object.keys(log.irregularities || {}).map(function (k) {
      return log.irregularities[k];
    });
    return entries.concat(irregular.filter(function (row) {
      return row && row.category === 'irregularity';
    }));
  }

  function eventSortValue(row) {
    if (!row || (row.timestampSource !== 'about.endTime' &&
      row.timestampSource !== 'about.startTime')) return null;
    var eventTime = row.timestamp ? Date.parse(row.timestamp) : NaN;
    return Number.isFinite(eventTime) ? eventTime : null;
  }

  function newestEventFirst(a, b) {
    var at = eventSortValue(a);
    var bt = eventSortValue(b);
    if (at !== bt) {
      if (at === null) return 1;
      if (bt === null) return -1;
      return bt - at;
    }
    // Keep equal-second records in a stable order through refreshes and rescans.
    return String(a.id || '').localeCompare(String(b.id || ''));
  }

  /**
   * "Last alert" status. Deliberately outside #feed-stats: that region is read
   * as label+number stat boxes, and a sentence there is misread as a count.
   */
  function renderAlertStatus() {
    var el = document.getElementById('alert-status');
    if (!el) return;
    if (!lastAlertAt) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<div class="alert-health" role="status">🔔 Last alert ' +
      UI.esc(UI.formatTime(new Date(lastAlertAt).toISOString())) +
      (soundOn ? '' : ' · sound is off') + '</div>';
  }

  function renderAll() {
    renderStats();
    renderTabs();
    renderScoringLog();
    renderAlertStatus();
    renderActiveStrip();
    renderBanner();
    renderFeed();
    var pill = document.getElementById('live-dot');
    if (pill) pill.classList.toggle('stale', MLBAPI.quietRemainingMs() > 0);
  }

  function renderStats() {
    var el = document.getElementById('feed-stats');
    if (!el) return;
    var entries = allEntries().filter(function (e) { return e.category !== 'irregularity'; });
    var nonAbs = entries.filter(function (e) {
      return e.category !== 'abs' && e.category !== 'scoring_change' &&
        e.category !== 'os_pending';
    });
    var abs = entries.filter(function (e) { return e.category === 'abs'; });
    var active = entries.filter(function (e) {
      return e.inProgress && e.category !== 'os_pending' && e.category !== 'scoring_change';
    });
    var risk = entries.filter(function (e) { return e.runsAtRisk > 0; });
    var changes = entries.filter(function (e) { return e.category === 'scoring_change'; });
    var pending = entries.filter(function (e) { return e.category === 'os_pending'; });
    var flagged = allEntries().filter(function (e) { return e.category === 'irregularity'; });

    var boxes = [
      ['Reviews & Challenges', nonAbs.length],
      ['ABS Challenges', abs.length],
      ['Under Review', active.length],
      ['Runs at Risk', risk.length],
      ['Official Scoring Pending', pending.length],
      ['✏️ Scoring Changes', changes.length],
      ['Flagged', flagged.length],
    ];
    var notice = scanHealth.stale || scanHealth.reason
      ? '<div class="scan-health">' +
        (scanHealth.stale ? '⚠️ Stale data — ' : '⚠️ Incomplete data — ') +
        UI.esc(scanHealth.reason.replace(/^(Latest update failed: |Totals incomplete: )/, '')) +
        '</div>'
      : '';
    el.innerHTML = notice + boxes.map(function (b) {
      return '<div class="stat-box"><div class="stat-val">' + b[1] + '</div>' +
        '<div class="stat-lbl">' + UI.esc(b[0]) + '</div></div>';
    }).join('');
  }

  function eventTimeCell(entry) {
    if (!entry || !entry.timestamp || (entry.timestampSource !== 'about.endTime' &&
      entry.timestampSource !== 'about.startTime')) return '';
    var date = new Date(entry.timestamp);
    if (Number.isNaN(date.getTime())) return '';
    return '<time datetime="' + UI.esc(date.toISOString()) + '" title="Official event time from MLB feed">' +
      UI.esc(date.toLocaleString(undefined, {
        year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric',
        minute: '2-digit', second: '2-digit', timeZoneName: 'short',
      })) + '</time>';
  }

  function scoringLogDetail(entry) {
    if (entry.category === 'os_pending') return UI.esc(entry.reason || entry.label || '');
    var from = entry.from && entry.from.event;
    var to = entry.to && entry.to.event;
    var detail = (from || '') + (from && to ? ' → ' : '') + (to || '');
    if (hasScore(entry.scoreActual)) {
      detail += (detail ? ' · ' : '') + 'Score after play ' + fmtScore(entry.scoreActual);
    }
    return UI.esc(detail);
  }

  function renderScoringLog() {
    var tabs = document.getElementById('scoring-log-tabs');
    var list = document.getElementById('scoring-log-list');
    if (!tabs || !list) return;
    var pending = allEntries().filter(function (e) { return e.category === 'os_pending'; });
    var changes = allEntries().filter(function (e) { return e.category === 'scoring_change'; });
    var selected = scoringLogTab === 'pending' ? pending
      : (scoringLogTab === 'changes' ? changes : pending.concat(changes));
    var counts = { all: pending.length + changes.length, pending: pending.length, changes: changes.length };
    var choices = [
      { id: 'all', label: 'All scoring records' },
      { id: 'pending', label: 'Official scoring pending' },
      { id: 'changes', label: 'Scoring changes' },
    ];
    tabs.innerHTML = choices.map(function (item) {
      return '<button class="tab-btn' + (scoringLogTab === item.id ? ' tab-on' : '') +
        '" data-scoring-tab="' + item.id + '">' + UI.esc(item.label) +
        ' <span class="muted">' + counts[item.id] + '</span></button>';
    }).join('');
    Array.prototype.forEach.call(tabs.querySelectorAll('[data-scoring-tab]'), function (btn) {
      btn.addEventListener('click', function () {
        scoringLogTab = btn.dataset.scoringTab;
        renderScoringLog();
      });
    });
    selected.sort(newestEventFirst);
    if (!selected.length) {
      list.innerHTML = '<div class="empty-state">No official scoring records observed for this date. A record is added only when it appears in the MLB live feed.</div>';
      return;
    }
    list.innerHTML = '<div class="scoring-table-wrap"><table class="scoring-table">' +
      '<thead><tr><th>Event time</th><th>Game / inning</th><th>Record</th><th>Official detail</th><th>Source</th></tr></thead><tbody>' +
      selected.map(function (entry) {
        var type = entry.category === 'os_pending' ? 'Pending ruling' : 'Scoring change';
        var href = entry.gamePk ? '<a href="' + UI.esc(sourceHref(entry.gamePk)) +
          '" target="_blank" rel="noopener">MLB feed</a>' : '';
        var inning = UI.inningLabel(entry.inning, entry.halfInning);
        return '<tr><td>' + eventTimeCell(entry) + '</td><td>' +
          UI.esc((entry.awayAbbr || '') + (entry.awayAbbr && entry.homeAbbr ? ' @ ' : '') +
            (entry.homeAbbr || '')) + (inning ? '<div class="muted small">' + UI.esc(inning) + '</div>' : '') +
          '</td><td>' + UI.esc(type) + '</td><td>' + scoringLogDetail(entry) +
          '</td><td>' + href + '</td></tr>';
      }).join('') + '</tbody></table></div>';
  }

  var TABS = [
    { id: 'all', label: 'All' },
    { id: 'abs', label: 'ABS' },
    { id: 'challenge', label: 'Challenges' },
    { id: 'review', label: 'Reviews' },
    { id: 'boundary', label: 'Boundary Calls' },
    { id: 'active', label: 'Under Review' },
    { id: 'risk', label: '⚠️ Runs at Risk' },
    { id: 'irregularity', label: 'Flagged' },
  ];

  function renderTabs() {
    var el = document.getElementById('feed-tabs');
    if (!el) return;
    el.innerHTML = TABS.map(function (t) {
      return '<button class="tab-btn' + (currentTab === t.id ? ' tab-on' : '') +
        '" data-tab="' + t.id + '">' + UI.esc(t.label) + '</button>';
    }).join('');
    Array.prototype.forEach.call(el.querySelectorAll('.tab-btn'), function (btn) {
      btn.addEventListener('click', function () {
        currentTab = btn.dataset.tab;
        renderTabs();
        renderFeed();
      });
    });
  }

  function renderActiveStrip() {
    var el = document.getElementById('active-strip');
    if (!el) return;
    var active = allEntries().filter(function (e) {
      return e.inProgress && e.category !== 'os_pending' && e.category !== 'scoring_change';
    }).sort(newestEventFirst);
    if (!active.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<div class="active-strip">' +
      '<div class="active-strip-head">🚨 Under review now</div>' +
      active.map(function (e) {
        return '<div class="active-row">' +
          '<strong>' + UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr) + '</strong> · ' +
          UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' + UI.esc(e.label) +
          (e.countersSummary ? ' <span class="muted">(' + UI.esc(e.countersSummary) + ')</span>' : '') +
          ' · <a href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '">Open game →</a>' +
          (e.gamePk ? ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
            '" target="_blank" rel="noopener">MLB feed</a>' : '') +
        '</div>';
      }).join('') + '</div>';
  }

  function renderBanner() {
    var el = document.getElementById('banner');
    if (!el) return;
    var atRisk = allEntries().filter(function (e) {
      return e.inProgress && e.runsAtRisk > 0;
    });
    if (!atRisk.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<div class="banner-box">⚠️ <strong>Runs at risk:</strong> ' +
      atRisk.map(function (e) {
        var bits = [e.awayAbbr + ' @ ' + e.homeAbbr + ' — ' + e.runsAtRisk + ' run(s)'];
        if (e.possibleAfter) {
          bits.push('call stands ' + fmtScore(e.scoreActual) + ', possible ' + fmtScore(e.possibleAfter));
        }
        return UI.esc(bits.join(' · '));
      }).join(' | ') + '</div>';
  }

  function hasScore(score) {
    return !!score && (typeof score.away === 'number' || typeof score.home === 'number');
  }

  function fmtScore(score) {
    if (!hasScore(score)) return '—';
    return (typeof score.away === 'number' ? score.away : '—') + '–' +
      (typeof score.home === 'number' ? score.home : '—');
  }

  function matchesTab(e) {
    if (currentTab === 'all') {
      // ABS, official-scoring records, and data-quality notes each have their
      // own section; keep the main alert stream focused on review/challenge rows.
      return e.category !== 'abs' && e.category !== 'scoring_change' &&
        e.category !== 'os_pending' && e.category !== 'irregularity';
    }
    if (currentTab === 'active') return e.inProgress === true &&
      e.category !== 'os_pending' && e.category !== 'scoring_change';
    if (currentTab === 'risk') return e.runsAtRisk > 0 &&
      e.category !== 'os_pending' && e.category !== 'scoring_change';
    if (currentTab === 'irregularity') return e.category === 'irregularity';
    return e.category === currentTab;
  }

  function trackerHtml(e) {
    if (e.category === 'scoring_change') {
      var changeRows = [
        '<div class="tracker-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc(e.from && e.from.event) + '</span></div>',
        '<div class="tracker-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc(e.to && e.to.event) + '</span></div>',
      ];
      if (hasScore(e.scoreActual)) {
        changeRows.push('<div class="tracker-row"><span class="stat-lbl">Score after play</span><span>' +
          UI.esc(fmtScore(e.scoreActual)) + '</span></div>');
      }
      return '<div class="tracker">' + changeRows.join('') + '</div>';
    }
    if (e.category === 'irregularity') {
      return '<div class="tracker"><div class="tracker-row">' + UI.esc(e.detail || '') + '</div></div>';
    }
    // A current snapshot cannot establish that the pre-review score was
    // captured before the ruling, so omit it rather than imply observation.
    var rows = [];
    if (e.possibleAfter) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span><span>' +
        UI.esc(fmtScore(e.possibleAfter)) + ' <span class="muted">(if the reviewed run(s) come off)</span></span></div>');
    } else if (e.runsAtRisk) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span>' +
        '<span class="muted">score impact pending</span></div>');
    }
    if (hasScore(e.scoreActual)) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Actual after</span><span>' +
        UI.esc(fmtScore(e.scoreActual)) + ' <span class="muted">(official score after the reviewed play)</span></span></div>');
    }
    return rows.length ? '<div class="tracker">' + rows.join('') + '</div>' : '';
  }

  function entryHtml(e) {
    var bits = [];
    var eventTime = eventTimeCell(e);
    if (e.challengerAbbr) {
      bits.push(e.challengerAbbr + ' ' + (e.category === 'abs' ? 'ABS challenge' : 'challenge'));
    }
    if (e.pitchNumber) bits.push('pitch ' + e.pitchNumber + (e.pitchCountBefore ? ' (' + e.pitchCountBefore + ' before)' : ''));
    if (e.countAfter) bits.push('count after ' + e.countAfter.balls + '-' + e.countAfter.strikes);
    if (typeof e.outsAfter === 'number') bits.push(e.outsAfter + ' out(s) after event');
    if (e.batter && e.batter.name) bits.push(e.batter.name + ' vs ' + (e.pitcher && e.pitcher.name ? e.pitcher.name : ''));

    return '<article class="feed-card' + (e.runsAtRisk > 0 ? ' risk' : '') +
      (e.category === 'irregularity' ? ' flagged' : '') + '">' +
      '<div class="feed-card-head">' +
        '<div><strong>' + (e.awayAbbr && e.homeAbbr
          ? UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr)
          : 'Game ' + UI.esc(e.gamePk === undefined || e.gamePk === null ? '?' : e.gamePk)) + '</strong>' +
          '<span class="muted"> · ' + UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' +
          UI.esc(e.label || '') + '</span>' +
          (e.timestamp && eventTime ? '<span class="evt-time nowrap">🕒 ' +
            UI.esc(new Date(e.timestamp).toLocaleTimeString(undefined, {
              hour: 'numeric', minute: '2-digit', second: '2-digit',
            })) + '</span>' : '') + '</div>' +
        '<div>' + (e.runsAtRisk > 0
          ? '<span class="pill pill-risk">⚠️ ' + e.runsAtRisk + ' run(s) at risk</span> ' : '') +
          '<span class="pill ' + (e.inProgress ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(e.outcome || e.label || '') + '</span></div>' +
      '</div>' +
      '<div>' + UI.esc(e.description || e.reason || '') + '</div>' +
      (eventTime ? '<div class="muted small event-time">Event time · ' + eventTime + '</div>' : '') +
      (bits.length ? '<div class="muted small">' + UI.esc(bits.join(' · ')) + '</div>' : '') +
      trackerHtml(e) +
      (e.counterLine ? '<div class="counter-line">' + UI.esc(e.counterLine) + '</div>' : '') +
      (e.countersSummary ? '<div class="muted small">' + UI.esc(e.countersSummary) + '</div>' : '') +
      (e.gamePk ? '<div class="muted small"><a href="game.html?gamePk=' +
        encodeURIComponent(e.gamePk) + '">Open Game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a></div>' : '') +
    '</article>';
  }

  var lastFeedSignature = '';

  function renderFeed() {
    var el = document.getElementById('feed-list');
    if (!el) return;
    var rows = allEntries().filter(matchesTab).sort(newestEventFirst);
    // Scoped to the tab: an empty tab writes its own signature so that
    // switching back to a populated tab is never skipped.
    var signature = currentTab + '::' + rows.map(function (r) {
      return r.id + '|' + (r.outcome || '') + '|' + (r.inProgress ? 1 : 0) + '|' + (r.runsAtRisk || 0);
    }).join(';');
    if (!rows.length) {
      if (lastFeedSignature === signature) return;
      lastFeedSignature = signature;
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
    if (signature === lastFeedSignature) return; // nothing changed: leave the DOM and the scroll alone
    lastFeedSignature = signature;
    el.innerHTML = rows.map(entryHtml).join('');
  }

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      rebuildSeen();
      renderAll();
    });
    rebuildSeen();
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

  global.ReplayFeed = {
    prevDay: prevDay,
    nextDay: nextDay,
    today: today,
    pickDate: pickDate,
    chime: chime,
    // Read-only diagnostics used by the verifiers when a render assertion
    // fails: which tab is selected, what the log holds, what is on screen.
    _debug: function () {
      return {
        tab: currentTab,
        scoringLogTab: scoringLogTab,
        categories: (log.entries || []).map(function (e) { return e.category; }),
        irregularities: Object.keys(log.irregularities || {}),
        rendered: document.querySelectorAll('#feed-list .feed-card').length,
      };
    },
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
