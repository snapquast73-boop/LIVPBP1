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

  // Client polling targets (not an MLB upstream delivery SLA).
  // HTTP 429 quiet backoff always takes precedence; hidden tabs stop polling.
  var DEFAULT_LIVE_MS = 2000;
  var ACTIVE_REVIEW_MS = 1500;
  var STATUS_SWEEP_MS = 1500;
  var FINAL_GRACE_MS = 30 * 60 * 1000;
  var IDLE_SCAN_MS = 60000;
  var SOUND_COOLDOWN_MS = 2500;

  // NOTE: the `fields` projection is leaf-name based (deduplicated). Naming
  // `reviewDetails` alone returns `{}` — its children must stay explicitly
  // listed (verified 2026-12-07 on game 824027 and asserted by feed-fields-test).
  var FEED_FIELDS = [
    'gamePk', 'metaData', 'wait', 'timeStamp',
    'gameData', 'game', 'pk', 'season', 'gameDate', 'scheduledInnings',
    'datetime', 'dateTime', 'officialDate',
    'status', 'detailedState', 'abstractGameState', 'codedGameState', 'statusCode', 'reason',
    'teams', 'away', 'home', 'abbreviation', 'teamName', 'clubName', 'shortName', 'name', 'id',
    'review', 'used', 'remaining', 'absChallenges', 'usedSuccessful', 'usedFailed',
    'liveData', 'linescore', 'currentInning', 'inningHalf', 'runs',
    'offense', 'defense', 'first', 'second', 'third',
    'plays', 'allPlays', 'reviewDetails', 'reviewType', 'challengeTeamId',
    'isOverturned', 'inProgress', 'about', 'atBatIndex', 'inning', 'halfInning',
    'startTime', 'endTime', 'isComplete', 'playEndTime',
    'result', 'event', 'eventType', 'description', 'awayScore', 'homeScore', 'isOut', 'rbi',
    'runners', 'details', 'runner', 'isScoringEvent', 'playIndex', 'movementReason',
    'earned', 'teamUnearned',
    'matchup', 'batter', 'pitcher', 'fullName', 'postOnFirst', 'postOnSecond', 'postOnThird',
    'playEvents', 'index', 'count', 'balls', 'strikes', 'outs', 'pitchNumber', 'isPitch',
  ].join(',');

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var log = null;
  var scanTimer = null;
  var sweepTimer = null;
  var ticker = null;
  var countdown = 0;
  var scoringLogTab = 'all';
  var scanning = false;
  var latestScan = 0;
  var baselineReady = false;
  var lastStatusCodes = {};
  var liveStates = {};
  var pollIntervalMs = (function () {
    var saved = Number(localStorage.getItem('livpbp_poll_ms'));
    return (saved === 2000 || saved === 5000 || saved === 10000) ? saved : DEFAULT_LIVE_MS;
  })();
  var soundOn = localStorage.getItem('livpbp_sound') === '1';
  var notifyOn = localStorage.getItem('livpbp_notify') === '1';
  var lastChimeAt = 0;
  var lastAlertAt = 0;
  var lastFeedSignature = '';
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
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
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

  function quietTail() {
    return MLBAPI.quietRemainingMs() > 0 ? ' · API asked us to slow down' : '';
  }

  function showSoundFeedback(msg) {
    var el = document.getElementById('sound-feedback');
    if (!el) return;
    el.textContent = msg;
    if (msg) {
      setTimeout(function () {
        if (el.textContent === msg) el.textContent = '';
      }, 3200);
    }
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
    var testBtn = document.getElementById('sound-test-btn');
    var notifyBtn = document.getElementById('notify-toggle-btn');
    var pollSelect = document.getElementById('poll-rate-select');
    var refreshBtn = document.getElementById('refresh-btn');

    function paintButtons() {
      if (soundBtn) soundBtn.textContent = soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      if (soundBtn) soundBtn.classList.toggle('btn-active', soundOn);
      if (notifyBtn) notifyBtn.textContent = notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      if (notifyBtn) notifyBtn.classList.toggle('btn-active', notifyOn);
      if (soundBtn) soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
      if (notifyBtn) notifyBtn.setAttribute('aria-pressed', notifyOn ? 'true' : 'false');
    }
    paintButtons();

    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        localStorage.setItem('livpbp_sound', soundOn ? '1' : '0');
        if (soundOn) {
          chime(true);
          showSoundFeedback('Playing chime…');
        } else {
          showSoundFeedback('Sound muted');
        }
        paintButtons();
      });
    }
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        var ok = testSound();
        showSoundFeedback(ok ? 'Playing ~3s raindrop chime…' : 'Audio unavailable');
      });
    }
    if (pollSelect) {
      pollSelect.value = String(pollIntervalMs);
      pollSelect.addEventListener('change', function () {
        var next = Number(pollSelect.value);
        if (next === 2000 || next === 5000 || next === 10000) {
          pollIntervalMs = next;
          localStorage.setItem('livpbp_poll_ms', String(next));
          scan();
        }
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
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(true); });
  }

  /* ---------------------------------------------------------------- sound */

  /** Pure Web Audio ~3.0s gentle raindrop pentatonic chime (no audio asset). */
  function playRaindrop(ignoreMute) {
    if (!ignoreMute && !soundOn) return false;
    var now = Date.now();
    if (!ignoreMute && now - lastChimeAt < SOUND_COOLDOWN_MS) return false;
    lastChimeAt = now;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended' && audioCtx.resume) audioCtx.resume();
      var ctx = audioCtx;
      var start = ctx.currentTime + 0.01;
      var master = ctx.createGain();
      master.gain.setValueAtTime(0.0001, start);
      master.gain.linearRampToValueAtTime(0.45, start + 0.05);
      master.gain.setValueAtTime(0.45, start + 2.15);
      master.gain.exponentialRampToValueAtTime(0.0001, start + 3.0);
      master.connect(ctx.destination);

      // Gentle raindrop cascade (D major pentatonic harmonics + bubble bend)
      var drops = [
        { t: 0.00, f0: 1174.66, f1: 1244.51, d: 0.65, a: 0.14 },
        { t: 0.24, f0: 880.00,  f1: 910.00,  d: 0.72, a: 0.13 },
        { t: 0.50, f0: 1479.98, f1: 1525.00, d: 0.80, a: 0.12 },
        { t: 0.82, f0: 739.99,  f1: 755.00,  d: 0.90, a: 0.12 },
        { t: 1.18, f0: 1174.66, f1: 1196.00, d: 0.95, a: 0.11 },
        { t: 1.56, f0: 1760.00, f1: 1790.00, d: 1.05, a: 0.09 },
        { t: 1.98, f0: 587.33,  f1: 587.33,  d: 1.00, a: 0.11 },
      ];
      drops.forEach(function (d) {
        var osc = ctx.createOscillator();
        var g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(d.f0, start + d.t);
        osc.frequency.exponentialRampToValueAtTime(d.f1, start + d.t + 0.09);
        g.gain.setValueAtTime(0.0001, start + d.t);
        g.gain.exponentialRampToValueAtTime(d.a, start + d.t + 0.018);
        g.gain.exponentialRampToValueAtTime(0.0001, start + d.t + d.d);
        osc.connect(g).connect(master);
        osc.start(start + d.t);
        osc.stop(start + d.t + d.d + 0.02);
      });

      // Soft warm rain shimmer bed (bandpass-filtered noise)
      if (ctx.createBuffer && ctx.createBufferSource && ctx.createBiquadFilter) {
        var len = Math.max(1, Math.floor((ctx.sampleRate || 44100) * 2.9));
        var buf = ctx.createBuffer(1, len, ctx.sampleRate || 44100);
        var ch = buf.getChannelData(0);
        for (var i = 0; i < len; i += 1) ch[i] = (Math.random() * 2 - 1) * 0.15;
        var src = ctx.createBufferSource();
        src.buffer = buf;
        var flt = ctx.createBiquadFilter();
        flt.type = 'bandpass';
        flt.frequency.setValueAtTime(1600, start);
        flt.Q.setValueAtTime(0.7, start);
        var ng = ctx.createGain();
        ng.gain.setValueAtTime(0.0001, start);
        ng.gain.linearRampToValueAtTime(0.035, start + 0.35);
        ng.gain.exponentialRampToValueAtTime(0.0001, start + 2.9);
        src.connect(flt).connect(ng).connect(master);
        src.start(start);
        src.stop(start + 2.95);
      }
      return true;
    } catch (err) {
      console.warn('ReplayFeed: chime unavailable', err);
      return false;
    }
  }

  function chime(forcePreview) {
    return playRaindrop(!!forcePreview);
  }

  function testSound() {
    return playRaindrop(true);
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

  function startStatusSweep() {
    if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; }
    if (document.hidden || typeof MLBAPI.getScheduleStatuses !== 'function') return;
    sweepTimer = setInterval(function () {
      if (document.hidden || scanning || MLBAPI.quietRemainingMs() > 0) return;
      MLBAPI.getScheduleStatuses(currentDate).then(function (sched) {
        var dates = (sched && sched.dates) || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var reviewEntered = games.some(function (g) {
          var st = g.status || {};
          var prev = lastStatusCodes[g.gamePk];
          lastStatusCodes[g.gamePk] = st.statusCode || '';
          return prev && prev !== st.statusCode && Reviews.isReviewStatus(st);
        });
        if (reviewEntered && !scanning) scan();
      }).catch(function () { /* sweep fails open */ });
    }, STATUS_SWEEP_MS);
  }

  function scheduleNextScan(games) {
    stopTimers();
    if (document.hidden) return;
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var inReview = (games || []).some(function (g) {
      return g.status && Reviews.isReviewStatus(g.status);
    }) || (log && log.entries || []).some(function (e) {
      return e.inProgress && e.category !== 'os_pending';
    });
    var delay = live ? (inReview ? Math.min(pollIntervalMs, ACTIVE_REVIEW_MS) : pollIntervalMs) : IDLE_SCAN_MS;
    countdown = Math.max(1, Math.round(delay / 1000));
    paintCountdown();
    ticker = setInterval(function () {
      countdown = Math.max(0, countdown - 1);
      paintCountdown();
    }, 1000);
    scanTimer = setTimeout(scan, delay);
    if (live) startStatusSweep();
  }

  function paintCountdown() {
    var el = document.getElementById('countdown');
    if (el) el.textContent = countdown > 0 ? countdown + 's' : '';
  }

  function scan(forceAll) {
    if (scanning) return;
    scanning = true;
    var request = (latestScan += 1);
    var dateAtScan = currentDate;
    var hadBaseline = baselineReady;
    setStatus('Scanning games for reviews & challenges…');

    registryReady.then(function () {
      return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
    })
      .then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var now = Date.now();
        var grace = (log && log.grace) || {};
        games.forEach(function (g) {
          if (g.status && g.status.statusCode) lastStatusCodes[g.gamePk] = g.status.statusCode;
        });
        var scannable = games.filter(function (g) {
          var st = g.status && g.status.abstractGameState;
          if (!st || st === 'Preview') return false;
          if (!hadBaseline || forceAll || st === 'Live') return true;
          var key = 'finalAt:' + g.gamePk;
          if (!grace[key]) return true;
          return (now - grace[key]) < FINAL_GRACE_MS;
        });
        var fastOpts = hadBaseline
          ? { fields: FEED_FIELDS, timeoutMs: 8000, retries: 0 }
          : { fields: FEED_FIELDS };
        return Promise.all(scannable.map(function (g) {
          return MLBAPI.getGameLive(g.gamePk, fastOpts)
            .catch(function () { return null; });
        })).then(function (feeds) {
          return { games: games, scannable: scannable, feeds: feeds, isInitial: !hadBaseline };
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
        scheduleNextScan([]);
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
      var prev = (log.snapshots && log.snapshots[gamePk]) || null;
      var reviews = Reviews.extractGameReviews(feed, prev);
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(reviews, pending);

      // Capture compact live game state snapshot.
      if (typeof Reviews.extractGameState === 'function') {
        var gs = Reviews.extractGameState(feed);
        if (gs && gs.gamePk) liveStates[String(gs.gamePk)] = gs;
      }

      // Track first-seen Final time for 30-min post-final grace tiering.
      log.grace = log.grace || {};
      var absState = feed.gameData && feed.gameData.status && feed.gameData.status.abstractGameState;
      if (absState === 'Final' && !log.grace['finalAt:' + gamePk]) {
        log.grace['finalAt:' + gamePk] = Date.now();
      }

      // Scoring changes: diff against the previous observation.
      var snap = Reviews.snapshotPlays(feed);
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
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
      lastAlertAt = Date.now();
      if (!result.isInitial) {
        chime();
        if (riskNow.length) {
          notify('Runs at risk', riskNow.map(function (r) {
            return r.awayAbbr + ' @ ' + r.homeAbbr + ' — ' + r.runsAtRisk + ' run(s) at risk';
          }).join('\n'));
        }
      }
    }
    baselineReady = true;

    var merged = FeedLog.mergeLogs(log, {
      v: 1,
      date: currentDate,
      entries: collected,
      snapshots: {},
      gameStates: liveStates,
      irregularities: {},
    });
    merged.snapshots = Object.assign({}, log.snapshots || {}, snapshotNext);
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
    var stamp = (typeof UI.formatTimeSeconds === 'function')
      ? UI.formatTimeSeconds(new Date().toISOString())
      : new Date().toLocaleTimeString();
    var rtt = (typeof MLBAPI.lastLatencyMs === 'function' && MLBAPI.lastLatencyMs()) || null;
    setStatus('Updated ' + stamp +
      (rtt !== null ? ' (' + rtt + ' ms)' : '') +
      ' · Scanned ' + scanned + '/' + result.scannable.length + ' game(s)' +
      quietTail());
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

  function renderLiveStates() {
    var el = document.getElementById('live-states-wrap');
    if (!el) return;
    var active = Object.keys(liveStates).map(function (k) { return liveStates[k]; })
      .filter(function (s) { return s && s.abstractState === 'Live'; })
      .sort(function (a, b) {
        if (a.inReview !== b.inReview) return a.inReview ? -1 : 1;
        return Number(a.gamePk) - Number(b.gamePk);
      });
    if (!active.length) { el.innerHTML = ''; return; }
    el.innerHTML = '<div class="live-states-bar">' +
      '<div class="muted small" style="margin-bottom:6px;"><strong>Live game states</strong> (' +
        active.length + ' active · captured each poll for before/after baselines)</div>' +
      '<div class="live-states-grid">' +
        active.map(function (s) {
          var score = (typeof s.awayScore === 'number' ? s.awayScore : '–') + '–' +
            (typeof s.homeScore === 'number' ? s.homeScore : '–');
          var cnt = (typeof s.balls === 'number' && typeof s.strikes === 'number')
            ? s.balls + '-' + s.strikes : '';
          var outs = typeof s.outs === 'number' ? s.outs + ' out' + (s.outs === 1 ? '' : 's') : '';
          var inn = s.inning ? UI.inningLabel(s.inning, s.inningHalf) : '';
          var ts = s.feedTimeStamp && UI.formatTimeSeconds ? UI.formatTimeSeconds(s.feedTimeStamp) : '';
          return '<a class="live-state-chip' + (s.inReview ? ' in-review' : '') + '" href="game.html?gamePk=' +
            encodeURIComponent(s.gamePk) + '">' +
            '<strong>' + UI.esc(s.awayAbbr + ' @ ' + s.homeAbbr) + '</strong> ' +
            UI.esc(score) +
            (inn ? ' · ' + UI.esc(inn) : '') +
            (outs ? ' · ' + UI.esc(outs) : '') +
            (cnt ? ' · ' + UI.esc(cnt) : '') +
            (s.inReview ? ' · <span class="risk-text">IN REVIEW</span>' : '') +
            (s.batter || s.pitcher ? '<div class="muted small">' + UI.esc(s.batter || '') +
              (s.pitcher ? ' vs ' + UI.esc(s.pitcher) : '') +
              (ts ? ' · ' + UI.esc(ts) : '') + '</div>' : '') +
          '</a>';
        }).join('') +
      '</div></div>';
  }

  function renderAlertStatus() {
    var el = document.getElementById('alert-status');
    if (!el) return;
    if (!lastAlertAt) {
      el.innerHTML = '';
      return;
    }
    var ts = typeof UI.formatTimeSeconds === 'function'
      ? UI.formatTimeSeconds(new Date(lastAlertAt).toISOString())
      : UI.formatTime(new Date(lastAlertAt).toISOString());
    el.innerHTML = '<div class="alert-health" role="status">🔔 Last alert ' +
      UI.esc(ts) + (soundOn ? '' : ' · sound is off') + '</div>';
  }

  function renderAll() {
    renderStats();
    renderAlertStatus();
    renderLiveStates();
    renderTabs();
    renderScoringLog();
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
    // Only render prior state when actually captured live on an earlier poll;
    // never fabricate a pre-review baseline from a single historical snapshot.
    var rows = [];
    if (e.beforeState && e.beforeState.observedLive) {
      var bs = e.beforeState;
      var parts = [];
      if (bs.score && hasScore(bs.score)) parts.push(fmtScore(bs.score));
      if (bs.count) parts.push('count ' + Reviews.formatCountShort(bs.count));
      if (typeof bs.outs === 'number') parts.push(bs.outs + ' out' + (bs.outs === 1 ? '' : 's'));
      if (bs.description) parts.push('“' + bs.description + '”');
      if (parts.length) {
        rows.push('<div class="tracker-row tracker-wording"><span class="stat-lbl">Prior call (live)</span><span>' +
          UI.esc(parts.join(' · ')) + '</span></div>');
      }
    }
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
          (e.timestamp && eventTime ? ' <span class="evt-time nowrap">🕒 ' +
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

  function renderFeed() {
    var el = document.getElementById('feed-list');
    if (!el) return;
    var rows = allEntries().filter(matchesTab).sort(newestEventFirst);
    var signature = currentDate + '::' + currentTab + '::' + rows.map(function (r) {
      return r.id + '|' + (r.outcome || '') + '|' + (r.inProgress ? 1 : 0) + '|' +
        (r.runsAtRisk || 0) + '|' + ((r.beforeState && r.beforeState.observedLive) ? 1 : 0);
    }).join(';');
    if (!rows.length) {
      if (lastFeedSignature === signature) return;
      lastFeedSignature = signature;
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
    if (signature === lastFeedSignature) return;
    lastFeedSignature = signature;
    el.innerHTML = rows.map(entryHtml).join('');
  }

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    baselineReady = false;
    liveStates = {};
    lastStatusCodes = {};
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      rebuildSeen();
      renderAll();
    });
    rebuildSeen();
    syncDateUI();
    renderAll();
    scan(true);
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
    testSound: testSound,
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
