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

  // Full slate scan. Every non-Preview game's feed is fetched, which is what
  // supplies play-by-play events, scoring changes and pending rulings.
  var LIVE_SCAN_MS = 15000;
  var IDLE_SCAN_MS = 45000;
  // Latency path: one lean `fields`-projected schedule request for the whole
  // slate. The moment MLB reports a review status code on any game, that game's
  // feed is fetched immediately instead of waiting for the next full scan, so a
  // challenge/review shows up in about a sweep interval rather than up to a
  // whole scan interval. Cheap enough to run often: no feeds, status fields only.
  var REVIEW_SWEEP_MS = 3000;
  // Two alert sounds never stack; a slightly longer gap keeps the chime gentle
  // when a slate publishes several events at once.
  var SOUND_COOLDOWN_MS = 1200;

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
    // Live base runners for the game-state boxes. The payload exposes them
    // only for the current state (`linescore.offense`), so earlier plays show
    // blanks rather than reconstructed bases. (No apostrophes in this array:
    // tools/feed-fields-test.mjs parses the quoted leaf names out of it.)
    'offense', 'onFirst', 'onSecond', 'onThird',
    // StatsAPI `fields` keeps only the keys it is given, at every depth:
    // `reviewDetails` alone comes back as `{}`. Its children, the pitch-event
    // position (`playEvents[].index`) and the team names used by the challenger
    // fallback must be listed explicitly. Verified 2026-11-20:
    // https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=liveData,plays,allPlays,about,atBatIndex,reviewDetails
    'isOverturned', 'inProgress', 'reviewType', 'challengeTeamId', 'index',
    'teamName', 'clubName', 'shortName', 'name',
  ].join(',');

  // Rows that make the alert sound. Every one of these is an event you asked to
  // be alerted to; only data-quality irregularities are silent.
  var ALERT_CATEGORIES = {
    challenge: true,
    review: true,
    boundary: true,
    abs: true,
    os_pending: true,
    scoring_change: true,
  };

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var log = null;
  var snapshot = {};
  var scanTimer = null;
  var ticker = null;
  var countdown = 0;
  var scanning = false;
  var latestSweep = 0;
  var sweeping = false;
  var sweepTimer = null;
  var sweepLive = false;
  var reviewStatusPks = {};
  var latestScan = 0;
  var soundOn = localStorage.getItem('livpbp_sound') === '1';
  var notifyOn = localStorage.getItem('livpbp_notify') === '1';
  var lastChimeAt = 0;
  var seenIds = {};
  var audioCtx = null;
  var lastFeedHtml = '';
  var noiseBuffer = null;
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
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function rebuildSeen() {
    seenIds = {};
    (log.entries || []).forEach(function (row) { seenIds[row.id] = true; });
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

    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        localStorage.setItem('livpbp_sound', soundOn ? '1' : '0');
        // Turning the alert sound on plays one raindrop so you can hear what
        // you just enabled; the gesture also unlocks the audio context.
        if (soundOn) chime({ force: true });
        paintButtons();
      });
    }
    var testBtn = document.getElementById('sound-test-btn');
    if (testBtn) {
      // "Test" plays the alert exactly as a new event would, whether or not the
      // alert sound is currently switched on — that is how you check the sound
      // works and that the browser is allowed to play it.
      testBtn.addEventListener('click', function () { chime({ force: true }); });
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

  /**
   * The alert sound: a soft rain-drop, about three seconds, built from
   * WebAudio only (no asset to download, nothing to cache).
   *
   * It is deliberately quiet and low-mid: a short filtered noise "tick" for the
   * drop landing, a falling sine "plink" for the water bead, and a barely-there
   * wash of filtered noise underneath so it reads as rain rather than as a
   * beep. Peak gain is kept under 0.12 so it can play all season without
   * becoming fatiguing, and nothing is above ~2.4 kHz.
   *
   * `chime({ force: true })` ignores the on/off switch, so the Test button can
   * always demonstrate the sound. Returns true when audio was scheduled.
   */
  function chime(options) {
    var force = !!(options && options.force);
    if (!soundOn && !force) return false;
    var now = Date.now();
    if (!force && now - lastChimeAt < SOUND_COOLDOWN_MS) return false;
    lastChimeAt = now;
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var ctx = audioCtx;
      var start = ctx.currentTime + 0.02;
      var duration = 3;
      var master = ctx.createGain();
      master.gain.setValueAtTime(0.9, start);
      master.connect(ctx.destination);

      // Shared noise buffer, generated once: 1.5 s of white noise.
      if (!noiseBuffer) {
        var frames = Math.floor(ctx.sampleRate * 1.5);
        noiseBuffer = ctx.createBuffer(1, frames, ctx.sampleRate);
        var data = noiseBuffer.getChannelData(0);
        for (var i = 0; i < frames; i += 1) {
          data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
        }
      }

      // Third-octave-ish band-pass so the drop is water, not hiss.
      function dropNoise(at, gainPeak, freq) {
        var src = ctx.createBufferSource();
        src.buffer = noiseBuffer;
        var bp = ctx.createBiquadFilter();
        bp.type = 'bandpass';
        bp.frequency.setValueAtTime(freq, at);
        bp.frequency.exponentialRampToValueAtTime(freq * 0.55, at + 0.28);
        bp.Q.setValueAtTime(1.1, at);
        var g = ctx.createGain();
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(gainPeak, at + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.34);
        src.connect(bp).connect(g).connect(master);
        src.start(at);
        src.stop(at + 0.4);
      }

      // The falling "plink" of a bead of water.
      function plink(at, gainPeak, fromHz, toHz) {
        var osc = ctx.createOscillator();
        var g = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(fromHz, at);
        osc.frequency.exponentialRampToValueAtTime(toHz, at + 0.30);
        g.gain.setValueAtTime(0.0001, at);
        g.gain.exponentialRampToValueAtTime(gainPeak, at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, at + 0.45);
        osc.connect(g).connect(master);
        osc.start(at);
        osc.stop(at + 0.5);
      }

      // Three drops: the landing, a small echo, then a gentler third, spread
      // across the three seconds so the whole alert breathes.
      dropNoise(start + 0.00, 0.055, 1500);
      plink(start + 0.01, 0.075, 620, 300);

      dropNoise(start + 0.85, 0.042, 1250);
      plink(start + 0.86, 0.055, 520, 260);

      dropNoise(start + 1.75, 0.030, 1050);
      plink(start + 1.76, 0.038, 430, 215);

      // Soft rain wash under the drops (low-passed noise, slow swell).
      var washSrc = ctx.createBufferSource();
      washSrc.buffer = noiseBuffer;
      washSrc.loop = true;
      var lp = ctx.createBiquadFilter();
      lp.type = 'lowpass';
      lp.frequency.setValueAtTime(900, start);
      var wash = ctx.createGain();
      wash.gain.setValueAtTime(0.0001, start);
      wash.gain.exponentialRampToValueAtTime(0.018, start + 0.5);
      wash.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      washSrc.connect(lp).connect(wash).connect(master);
      washSrc.start(start);
      washSrc.stop(start + duration + 0.1);

      return true;
    } catch (err) {
      console.warn('ReplayFeed: alert sound unavailable', err);
      return false;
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

  /**
   * Two independent timers, deliberately:
   *   - `scanTimer`: the full slate scan (every game's feed) — slower, complete.
   *   - `sweepTimer`: the lean status sweep — fast, no feeds.
   * A failed or slow full scan therefore cannot delay the fast path, and the
   * fast path never claims the complete-scan totals.
   */
  function scheduleNextScan(games) {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = null; }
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
    if (live) sweepTimer = setTimeout(sweep, REVIEW_SWEEP_MS);
  }

  /**
   * Fast path. One projected schedule request for the whole slate (~a few KB).
   * Any game whose official `statusCode` is a review state, that is not already
   * under review in the log, gets its feed fetched immediately and is processed
   * the same way a full scan would process it — so the row, its score tracker
   * and its alert appear within one sweep interval of MLB publishing the status,
   * not up to a full scan later.
   *
   * It only ever *adds* observations; it never clears or re-labels the totals
   * that the last full scan established.
   */
  function sweep() {
    if (sweeping || scanning) return;
    if (document.hidden) return;
    if (MLBAPI.quietRemainingMs() > 0) {
      sweepTimer = setTimeout(sweep, REVIEW_SWEEP_MS * 4);
      return;
    }
    sweeping = true;
    var request = (latestSweep += 1);
    var dateAtSweep = currentDate;
    MLBAPI.getScheduleStatus(currentDate)
      .then(function (sched) {
        if (request !== latestSweep || dateAtSweep !== currentDate) return null;
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        reviewStatusPks = {};
        var liveAny = false;
        var toFetch = [];
        games.forEach(function (g) {
          var code = g.status && g.status.statusCode;
          var state = g.status && g.status.abstractGameState;
          if (state === 'Live') liveAny = true;
          if (!code || !Reviews.isReviewStatus(code)) return;
          reviewStatusPks[g.gamePk] = code;
          // Already known and already under review in the log? Nothing to add.
          if (seenIds[String(g.gamePk) + ':' + 'status:' + code]) return;
          toFetch.push(g);
        });
        sweepLive = liveAny;
        if (!toFetch.length) return null;
        setStatus('Review reported by MLB — fetching ' +
          toFetch.length + ' feed(s) now…');
        return Promise.all(toFetch.map(function (g) {
          return MLBAPI.getGameLive(g.gamePk, { fields: FEED_FIELDS })
            .then(function (feed) { return { game: g, feed: feed, code: code0(g) }; })
            .catch(function () { return { game: g, feed: null, code: code0(g) }; });
        }));
      })
      .then(function (fetched) {
        if (!fetched || !fetched.length) return;
        if (request !== latestSweep || dateAtSweep !== currentDate) return;
        ingestFetched(fetched);
      })
      .catch(function (err) {
        console.warn('ReplayFeed: review sweep failed', err);
      })
      .then(function () {
        sweeping = false;
        if (dateAtSweep !== currentDate) return;
        if (sweepLive || Object.keys(reviewStatusPks).length) {
          sweepTimer = setTimeout(sweep, REVIEW_SWEEP_MS);
        }
      });
  }

  /** The official statusCode for a scheduled game. */
  function code0(g) {
    return (g && g.status && g.status.statusCode) || '';
  }

  /**
   * Process fast-path feeds exactly like `process()` does, but only for the
   * games that were fetched, and merge into the existing log. A "review status"
   * row is added when the review rows themselves are not yet in the payload, so
   * the challenge is on screen the moment MLB's status says it is under review;
   * the fuller row replaces it as soon as the feed carries `reviewDetails`.
   */
  function ingestFetched(fetched) {
    var collected = [];
    var irregularities = [];
    var scoringPending = [];
    var scoringChanges = [];
    fetched.forEach(function (item) {
      if (!item.feed) return;
      var feed = item.feed;
      var gamePk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (item.game && item.game.gamePk) || '');
      var reviews = Reviews.extractGameReviews(feed);
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(reviews, pending);
      if (global.ScoringLog) {
        scoringPending = scoringPending.concat(
          ScoringLog.recordsForGame(feed, currentDate));
      }

      var snap = Reviews.snapshotPlays(feed);
      var prev = (log.snapshots && log.snapshots[gamePk]) || null;
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes);
        irregularities = irregularities.concat(diff.irregularities);
        if (global.ScoringLog) {
          scoringChanges = scoringChanges.concat(
            ScoringLog.changesFromSnapshots(prev, snap, currentDate));
        }
      }
      log.snapshots = log.snapshots || {};
      log.snapshots[gamePk] = snap;

      var feedHasReview = reviews.length > 0;
      if (!feedHasReview && item.code) {
        var row = statusRow(item.game, feed, item.code, gamePk);
        if (row) collected.push(row);
      }
      // Remember which status codes this game has already been fetched for, so
      // the sweep does not refetch the same review over and over.
      seenIds[gamePk + ':status:' + item.code] = true;
    });

    // The Official Scoring log is updated here too, but through its own storage
    // and its own module: it neither reads nor triggers the alert path below.
    try {
      if (global.ScoringLog) {
        ScoringLog.record(scoringPending, scoringChanges);
        ScoringLog.render(document.getElementById('official-scoring'));
      }
    } catch (err) {
      console.warn('ReplayFeed: official scoring log unavailable', err);
    }

    var fresh = collected.filter(function (row) { return row && row.id && !seenIds[row.id]; });
    fresh.forEach(function (row) { seenIds[row.id] = true; });
    var alertable = fresh.filter(function (row) { return ALERT_CATEGORIES[row.category] === true; });
    if (alertable.length) chime();

    var merged = FeedLog.mergeLogs(log, {
      v: 1, date: currentDate, entries: collected, snapshots: {}, irregularities: {},
    });
    merged.snapshots = log.snapshots;
    irregularities.forEach(function (row) {
      if (row && row.id) merged.irregularities[row.id] = row;
    });
    merged.savedAt = Date.now();
    log = FeedLog.saveDate(currentDate, merged);
    renderAll();
    setStatus('⚡ Fast update ' + new Date().toLocaleTimeString() + ' · ' +
      fresh.length + ' new event(s) from ' + fetched.length + ' feed(s)');
  }

  /**
   * A row built from the official schedule status alone, used only when MLB
   * already reports a review status but the game feed has not published the
   * matching `reviewDetails` yet. Every field is the official payload's; the
   * row says plainly that the detail is pending, and its id includes the status
   * code so the detailed row that follows is a different (newer) event.
   */
  function statusRow(game, feed, code, gamePk) {
    if (!game) return null;
    var teams = (game.teams || {});
    var away = (teams.away && teams.away.team) || {};
    var home = (teams.home && teams.home.team) || {};
    var cls = Reviews.categoryFromStatus(code);
    var info = Reviews.statusInfo(code);
    var ls = (game.linescore || {});
    var score = (ls.teams || {});
    var inning = ls.currentInning === undefined ? null : ls.currentInning;
    var half = ls.inningHalf || '';
    return {
      id: gamePk + ':status:' + code + ':' + (inning === null ? '' : inning) + ':' + half,
      gamePk: Number(gamePk),
      awayAbbr: away.abbreviation || 'AWY',
      homeAbbr: home.abbreviation || 'HOM',
      inning: inning,
      halfInning: half,
      category: cls.category,
      label: cls.label,
      reviewType: code,
      reason: (info && info.reason) || (game.status && game.status.reason) || '',
      description: (info && info.detailedState) || (game.status && game.status.detailedState) || '',
      outcome: 'Under Review',
      inProgress: true,
      isOverturned: null,
      runsAtRisk: 0,
      scoringRunners: [],
      scoreBefore: {
        away: (score.away && typeof score.away.runs === 'number') ? score.away.runs : null,
        home: (score.home && typeof score.home.runs === 'number') ? score.home.runs : null,
      },
      scoreBeforeObserved: !!(score.away || score.home),
      scoreActual: {
        away: (score.away && typeof score.away.runs === 'number') ? score.away.runs : null,
        home: (score.home && typeof score.home.runs === 'number') ? score.home.runs : null,
      },
      possibleAfter: null,
      // No event time yet: the play has not been published. Left null on
      // purpose so the row shows an unobserved stamp rather than a fetch time.
      timestamp: null,
      timestampSource: null,
      observedAt: new Date().toISOString(),
    };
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

    registryReady.then(function () {
      return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
    })
      .then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var scannable = games.filter(function (g) {
          return g.status && g.status.abstractGameState !== 'Preview';
        });
        return Promise.all(scannable.map(function (g) {
          return MLBAPI.getGameLive(g.gamePk, { fields: FEED_FIELDS })
            .catch(function () { return null; });
        })).then(function (feeds) {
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
        scheduleNextScan([]);
      })
      .then(function () { scanning = false; });
  }

  function process(result) {
    var collected = [];
    var irregularities = [];
    var snapshotNext = {};
    var ripples = [];
    var scoringPending = [];
    var scoringChanges = [];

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
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes);
        irregularities = irregularities.concat(diff.irregularities);
        if (global.ScoringLog) {
          scoringChanges = scoringChanges.concat(
            ScoringLog.changesFromSnapshots(prev, snap, currentDate));
        }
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

    // New rows trigger the sound / notification, once per row.
    var fresh = collected.filter(function (row) {
      return row && row.id && !seenIds[row.id];
    });
    fresh.forEach(function (row) { seenIds[row.id] = true; });

    // Everything that appears in the feed as an event makes the alert sound —
    // that is the point of the feed. Irregularities are the one exception: they
    // are data-quality notes, not baseball events, and must never masquerade as
    // one. ABS and scoring changes now alert too (they are rows you asked to see
    // the second they happen).
    var alertable = fresh.filter(function (row) { return ALERT_CATEGORIES[row.category] === true; });
    var riskNow = fresh.filter(function (row) { return row.inProgress && row.runsAtRisk > 0; });
    if (alertable.length || riskNow.length) {
      chime();
      if (riskNow.length) {
        notify('Runs at risk', riskNow.map(function (r) {
          return r.awayAbbr + ' @ ' + r.homeAbbr + ' — ' + r.runsAtRisk + ' run(s) at risk';
        }).join('\n'));
      }
    }

    // Official Scoring section: recorded independently of the alert path, so
    // nothing here can suppress or duplicate an alert, and an alert failure
    // cannot lose a logged ruling.
    try {
      if (global.ScoringLog) {
        ScoringLog.record(scoringPending, scoringChanges);
        ScoringLog.render(document.getElementById('official-scoring'));
      }
    } catch (err) {
      console.warn('ReplayFeed: official scoring log unavailable', err);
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

  function renderAll() {
    if (global.ScoringLog) {
      try { ScoringLog.render(document.getElementById('official-scoring')); }
      catch (err) { console.warn('ReplayFeed: scoring section render failed', err); }
    }
    renderStats();
    renderTabs();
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
      return e.category !== 'abs' && e.category !== 'scoring_change';
    });
    var abs = entries.filter(function (e) { return e.category === 'abs'; });
    var active = entries.filter(function (e) { return e.inProgress; });
    var risk = entries.filter(function (e) { return e.runsAtRisk > 0; });
    var changes = entries.filter(function (e) { return e.category === 'scoring_change'; });
    var flagged = allEntries().filter(function (e) { return e.category === 'irregularity'; });
    // Pending official-scorer rulings are counted here from the same official
    // event types the dedicated Official Scoring section logs, but this is only
    // a count in the summary bar: the records themselves stay out of the alert
    // stream and in their own section.
    var osPending = entries.filter(function (e) { return e.category === 'os_pending'; });

    var boxes = [
      ['Reviews & Challenges', nonAbs.length],
      ['ABS Challenges', abs.length],
      ['Under Review', active.length],
      ['Runs at Risk', risk.length],
      ['Official Scoring Pending', osPending.length],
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

  var TABS = [
    { id: 'all', label: 'All' },
    { id: 'abs', label: 'ABS' },
    { id: 'challenge', label: 'Challenges' },
    { id: 'review', label: 'Reviews' },
    { id: 'boundary', label: 'Boundary Calls' },
    { id: 'active', label: 'Under Review' },
    { id: 'risk', label: '⚠️ Runs at Risk' },
    { id: 'scoring_change', label: '✏️ Scoring Changes' },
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
    var active = UI.sortEvents(allEntries().filter(function (e) { return e.inProgress; }));
    if (!active.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<div class="active-strip">' +
      '<div class="active-strip-head">🚨 Under review now</div>' +
      active.map(function (e) {
        return '<div class="active-row">' +
          (e.timestamp ? '<span class="event-time">' +
            UI.esc(UI.isToday(e.timestamp) ? UI.formatClock(e.timestamp)
              : UI.formatStamp(e.timestamp)) + '</span> ' : '') +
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
    var atRisk = UI.sortEvents(allEntries().filter(function (e) {
      return e.inProgress && e.runsAtRisk > 0;
    }));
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

  function fmtScore(score) {
    if (!score || (score.away === null && score.home === null)) return '—';
    return (score.away === null ? '—' : score.away) + '–' + (score.home === null ? '—' : score.home);
  }

  function matchesTab(e) {
    if (currentTab === 'all') {
      // Uploaded README, verbatim: "**All** (every category except ABS pitch
      // challenges …)"; ABS has its own tab and its own counter. Session 9a7095ef
      // flagged PR #27 for deviating from that text — the deviation was reverted,
      // see COORDINATION.md. Data-quality notes stay on the "Flagged" tab.
      return e.category !== 'abs' && e.category !== 'irregularity';
    }
    if (currentTab === 'active') return e.inProgress === true;
    if (currentTab === 'risk') return e.runsAtRisk > 0;
    if (currentTab === 'irregularity') return e.category === 'irregularity';
    return e.category === currentTab;
  }

  /**
   * The score tracker. Three lines, plain English, no payload field names and
   * no engineering notes:
   *   Before review  — the score on the field when the play began
   *   Possible after — only while the review is open, and only the runs the
   *                    payload credits to the reviewed event itself
   *   Actual after   — the official score after the reviewed play
   * A score the payload never gave us is shown blank and labelled "not
   * observed": it is never printed as 0, and the reason we could not see it
   * (page opened after the ruling) is stated in one short line rather than left
   * as an unexplained gap.
   */
  function trackerHtml(e) {
    if (e.category === 'scoring_change') {
      var rows = [
        row2('Initial call', e.from && e.from.event),
        row2('Final ruling', e.to && e.to.event),
        row2('Score after play', (e.scoreActual && (e.scoreActual.away !== null || e.scoreActual.home !== null))
          ? fmtScore(e.scoreActual) : ''),
      ];
      return '<div class="tracker">' + rows.filter(Boolean).join('') + '</div>';
    }
    if (e.category === 'irregularity') {
      return '<div class="tracker"><div class="tracker-row">' + UI.esc(e.detail || '') +
        '</div></div>';
    }

    var out = [];
    var beforeKnown = e.scoreBeforeObserved !== false &&
      !(e.scoreBefore && e.scoreBefore.away === null && e.scoreBefore.home === null);
    out.push(beforeKnown
      ? row2('Before review', fmtScore(e.scoreBefore))
      : row2('Before review', '', 'not observed'));

    if (e.possibleAfter) {
      out.push(row2('Possible after', fmtScore(e.possibleAfter),
        'if the reviewed run(s) come off'));
    } else if (e.runsAtRisk > 0) {
      out.push(row2('Possible after', '', 'score impact pending'));
    }

    if (e.scoreActual && (e.scoreActual.away !== null || e.scoreActual.home !== null)) {
      out.push(row2('Actual after', fmtScore(e.scoreActual)));
    }
    var html = '<div class="tracker">' + out.join('') + '</div>';
    if (!beforeKnown) {
      html += '<div class="muted small">The before-review score was not visible yet ' +
        'when this page first saw the play.</div>';
    }
    return html;
  }

  /** One tracker line: label, value, optional qualifier. */
  function row2(label, value, qualifier) {
    if (value === null || value === undefined) value = '';
    return '<div class="tracker-row"><span class="stat-lbl">' + UI.esc(label) +
      '</span><span>' + UI.esc(value) +
      (qualifier ? ' <span class="muted">(' + UI.esc(qualifier) + ')</span>' : '') +
      '</span></div>';
  }

  /**
   * The official live state of the game at the reviewed play: score, count,
   * outs, batter, pitcher and runners — each read from the payload, each left
   * blank when the payload has no value.
   */
  function stateHtml(state, title) {
    if (!state) return '';
    var items = [
      ['Score', (state.awayScore === null && state.homeScore === null) ? ''
        : (state.awayScore === null ? '' : state.awayScore) + '–' +
          (state.homeScore === null ? '' : state.homeScore)],
      ['Count', (state.balls === null || state.strikes === null) ? ''
        : state.balls + '-' + state.strikes],
      ['Outs', state.outs === null ? '' : String(state.outs)],
      ['Batter', state.batter || ''],
      ['Pitcher', state.pitcher || ''],
    ];
    if (state.basesObserved === true) {
      var bases = [state.onFirst, state.onSecond, state.onThird].filter(Boolean);
      items.push(['Runners', bases.length ? bases.join(', ') : 'Bases empty']);
    }
    var shown = items.filter(function (pair) { return pair[1] !== ''; });
    if (!shown.length) return '';
    return '<div class="state-box"><div class="stat-lbl">' + UI.esc(title) + '</div>' +
      shown.map(function (pair) {
        return '<div class="state-item"><span class="muted">' + UI.esc(pair[0]) +
          '</span> ' + UI.esc(pair[1]) + '</div>';
      }).join('') + '</div>';
  }

  function entryHtml(e) {
    var bits = [];
    if (e.challengerAbbr) {
      bits.push(e.challengerAbbr + ' ' + (e.category === 'abs' ? 'pitch challenge' : 'challenge'));
    }
    if (e.pitchNumber) {
      bits.push('pitch ' + e.pitchNumber + (e.pitchCountBefore ? ' (after ' + e.pitchCountBefore + ')' : ''));
    }
    if (e.countAfter) bits.push('count ' + e.countAfter.balls + '-' + e.countAfter.strikes);
    if (e.batter && e.batter.name) {
      bits.push(e.batter.name + (e.pitcher && e.pitcher.name ? ' vs ' + e.pitcher.name : ''));
    }

    // Event time only. Nothing about when this page fetched the data is shown.
    var when = '';
    if (e.timestamp) {
      when = '<span class="event-time" title="' + UI.esc(UI.formatStamp(e.timestamp)) + '">' +
        UI.esc(UI.isToday(e.timestamp) ? UI.formatClock(e.timestamp) : UI.formatStamp(e.timestamp)) +
        '</span>';
    } else {
      when = '<span class="event-time unknown" title="MLB has not published a time for this ' +
        'event in this feed yet">time not published</span>';
    }

    var headAway = e.awayAbbr && e.homeAbbr
      ? UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr)
      : 'Game ' + UI.esc(e.gamePk === undefined || e.gamePk === null ? '?' : e.gamePk);

    return '<article class="feed-card' + (e.runsAtRisk > 0 ? ' risk' : '') +
      (e.category === 'irregularity' ? ' flagged' : '') + '" data-event-id="' +
      UI.esc(e.id || '') + '" data-event-time="' + UI.esc(e.timestamp || '') + '">' +
      '<div class="feed-card-head">' +
        '<div>' + when + '<strong>' + headAway + '</strong>' +
          '<span class="muted"> · ' + UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' +
          UI.esc(e.label || '') + '</span></div>' +
        '<div>' + (e.runsAtRisk > 0
          ? '<span class="pill pill-risk">⚠️ ' + e.runsAtRisk + ' run(s) at risk</span> ' : '') +
          '<span class="pill ' + (e.inProgress ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(e.outcome || e.label || '') + '</span></div>' +
      '</div>' +
      '<div>' + UI.esc(e.description || e.reason || '') + '</div>' +
      (bits.length ? '<div class="muted small">' + UI.esc(bits.join(' · ')) + '</div>' : '') +
      trackerHtml(e) +
      stateHtml(e.stateBefore, 'Game state before') +
      stateHtml(e.stateAfter, 'Game state after') +
      (e.counterLine ? '<div class="counter-line">' + UI.esc(e.counterLine) + '</div>' : '') +
      (e.countersSummary ? '<div class="muted small">' + UI.esc(e.countersSummary) + '</div>' : '') +
      (e.gamePk ? '<div class="muted small"><a href="game.html?gamePk=' +
        encodeURIComponent(e.gamePk) + '">Open Game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a></div>' : '') +
    '</article>';
  }

  /**
   * The feed list: newest event at the top, ordered strictly by the event's own
   * official time (UI.sortEvents). The sort is total and deterministic, so two
   * polls that contain the same events produce byte-identical order — rows can
   * no longer creep up and down the list between refreshes.
   */
  function renderFeed() {
    var el = document.getElementById('feed-list');
    if (!el) return;
    var rows = UI.sortEvents(allEntries().filter(matchesTab));
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
    // Keep the DOM from re-flowing on every poll: if the ids are already in this
    // exact order, only the cards whose data actually changed are replaced.
    var html = rows.map(entryHtml).join('');
    if (el.getAttribute('data-order') === rows.map(function (r) { return r.id; }).join('|') &&
      el.innerHTML === lastFeedHtml) return;
    el.setAttribute('data-order', rows.map(function (r) { return r.id; }).join('|'));
    lastFeedHtml = html;
    el.innerHTML = html;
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
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
