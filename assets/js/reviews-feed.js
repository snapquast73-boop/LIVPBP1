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
  var LIVE_SCAN_MS = 5000;
  var IDLE_SCAN_MS = 60000;
  var SOUND_COOLDOWN_MS = 2500;
  // Latency path. A lean status-only request for the whole slate; the moment the
  // official status code says a review is under way on any game, that game's
  // feed is fetched immediately instead of waiting for the next full scan. This
  // is a polling target for this browser, not an MLB delivery SLA: the API's
  // HTTP 429 quiet window always overrides it, and how fast MLB publishes a
  // ruling is not something this page can measure or promise.
  var REVIEW_SWEEP_MS = 3000;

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
  var latestSweep = 0;
  var sweeping = false;
  var sweepTimer = null;
  var sweepLive = false;
  var sweptStatus = {};
  var soundOn = localStorage.getItem('livpbp_sound') === '1';
  var notifyOn = localStorage.getItem('livpbp_notify') === '1';
  var lastChimeAt = 0;
  var seenEntries = {};
  var audioCtx = null;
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

    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        localStorage.setItem('livpbp_sound', soundOn ? '1' : '0');
        // Turning it on plays one rain-drop so you can hear what you enabled;
        // the gesture also unlocks the audio context for later alerts.
        if (soundOn) chime(true);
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
    var testBtn = document.getElementById('sound-test-btn');
    if (testBtn) {
      // Plays the alert exactly as a new event would, whether or not the sound is
      // currently switched on: that is how you check it works and that the browser
      // allows this page to play audio.
      testBtn.addEventListener('click', function () { chime(true); });
    }
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan(); });
  }

  /* ---------------------------------------------------------------- sound */

  /**
   * The alert sound: a soft rain-drop, about three seconds, built from WebAudio
   * only — no audio asset is downloaded and no request leaves the page.
   *
   * A short band-passed noise "tick" is the drop landing, a falling sine "plink"
   * is the bead of water, and a low-passed noise wash underneath reads as rain
   * rather than a beep. Peak gain stays under 0.12 and nothing is above ~2.4 kHz,
   * so it can play all day for a season without becoming tiring.
   *
   * `forcePreview` ignores the on/off switch and the cooldown, so the Test button
   * can always demonstrate the sound. Returns true when audio was scheduled.
   */
  function chime(forcePreview) {
    if (!soundOn && !forcePreview) return false;
    var now = Date.now();
    if (!forcePreview && now - lastChimeAt < SOUND_COOLDOWN_MS) return false;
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

      // One 1.5 s noise buffer, generated once and reused by every drop.
      if (!noiseBuffer) {
        var frames = Math.floor(ctx.sampleRate * 1.5);
        noiseBuffer = ctx.createBuffer(1, frames, ctx.sampleRate);
        var data = noiseBuffer.getChannelData(0);
        for (var i = 0; i < frames; i += 1) {
          data[i] = (Math.random() * 2 - 1) * (1 - i / frames);
        }
      }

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

      // Three drops spread across the three seconds, each softer than the last.
      dropNoise(start + 0.00, 0.055, 1500);
      plink(start + 0.01, 0.075, 620, 300);
      dropNoise(start + 0.85, 0.042, 1250);
      plink(start + 0.86, 0.055, 520, 260);
      dropNoise(start + 1.75, 0.030, 1050);
      plink(start + 1.76, 0.038, 430, 215);

      // The rain wash under the drops.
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
    // Independent timer: a slow or failed full scan cannot delay the fast path,
    // and the fast path never claims the full scan's completeness.
    if (live) sweepTimer = setTimeout(sweepForReviews, REVIEW_SWEEP_MS);
  }

  /**
   * Fast path. One projected schedule request for the whole slate (a few KB, no
   * game feeds). Any game whose official `statusCode` is a review state gets its
   * feed fetched immediately and folded into the feed, so a challenge appears
   * within one sweep interval of MLB publishing the status rather than up to a
   * full scan later. It only adds observations; it never clears or re-labels the
   * totals the last full scan established.
   */
  function sweepForReviews() {
    if (sweeping) return;
    if (document.hidden) return;
    if (scanning) {
      sweepTimer = setTimeout(sweepForReviews, REVIEW_SWEEP_MS);
      return;
    }
    if (MLBAPI.quietRemainingMs() > 0) {
      sweepTimer = setTimeout(sweepForReviews, REVIEW_SWEEP_MS * 4);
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
        var liveAny = false;
        var wanted = [];
        games.forEach(function (g) {
          var status = g.status || {};
          if (status.abstractGameState === 'Live') liveAny = true;
          var code = status.statusCode;
          if (!code || !Reviews.isReviewStatus(code)) return;
          if (sweptStatus[g.gamePk] === code) return; // already fetched for this review
          wanted.push(g);
        });
        sweepLive = liveAny;
        if (!wanted.length) return null;
        setStatus('MLB reports a review — fetching ' + wanted.length + ' feed(s) now…');
        return Promise.all(wanted.map(function (g) {
          return MLBAPI.getGameLive(g.gamePk, { fields: FEED_FIELDS })
            .then(function (feed) { return { game: g, feed: feed }; })
            .catch(function () { return { game: g, feed: null }; });
        }));
      })
      .then(function (fetched) {
        if (!fetched || !fetched.length) return;
        if (request !== latestSweep || dateAtSweep !== currentDate) return;
        ingestSweep(fetched);
      })
      .catch(function (err) {
        console.warn('ReplayFeed: review sweep failed', err);
      })
      .then(function () {
        sweeping = false;
        if (dateAtSweep === currentDate && (sweepLive || Object.keys(sweptStatus).length)) {
          sweepTimer = setTimeout(sweepForReviews, REVIEW_SWEEP_MS);
        }
      });
  }

  /**
   * Fold the fast path's feeds into the feed exactly as a full scan would, for
   * just those games. A row is built from the schedule status alone when the feed
   * has not published the matching `reviewDetails` yet, so the challenge is on
   * screen the second MLB's status says it is under review; the fuller row
   * replaces it as soon as the feed carries the detail.
   */
  function ingestSweep(fetched) {
    var collected = [];
    var irregularities = [];
    fetched.forEach(function (item) {
      if (!item.feed) return;
      var feed = item.feed;
      var game = item.game || {};
      var gamePk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        game.gamePk || '');
      var reviews = Reviews.extractGameReviews(feed);
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(reviews, pending);

      var snap = Reviews.snapshotPlays(feed);
      var prev = (log.snapshots && log.snapshots[gamePk]) || null;
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes);
        irregularities = irregularities.concat(diff.irregularities);
      }
      log.snapshots = log.snapshots || {};
      log.snapshots[gamePk] = snap;

      var code = (game.status && game.status.statusCode) || '';
      if (!reviews.length && code) {
        var row = statusRow(game, code, gamePk);
        if (row) collected.push(row);
      }
      if (code) sweptStatus[gamePk] = code;
    });

    var fresh = collected.filter(function (row) {
      return row && row.id && !seenEntries[row.id];
    });
    collected.forEach(function (row) { if (row && row.id) seenEntries[row.id] = row; });
    var alertable = fresh.filter(function (row) {
      return row.category !== 'scoring_change' && row.category !== 'os_pending' &&
        row.category !== 'irregularity';
    });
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
    // Written through its own key so the section survives a refresh; wrapped so
    // a storage failure there can never stop an alert that already fired.
    try {
      FeedLog.saveScoring(currentDate, collected.filter(FeedLog.isScoringRow));
    } catch (err) {
      console.warn('ReplayFeed: official scoring log unavailable', err);
    }
    renderAll();
    setStatus('⚡ Fast update ' + new Date().toLocaleTimeString() + ' · ' +
      fresh.length + ' new event(s) from ' + fetched.length + ' reviewed game(s)');
  }

  /**
   * A row built from the official schedule status alone, used only when MLB
   * already reports a review status but the game feed has not published the
   * matching detail yet. Every field is the official payload's. The event time
   * is left null on purpose: the play has not been published, so there is no
   * event time, and the retrieval time is never shown in its place.
   */
  function statusRow(game, code, gamePk) {
    if (!game) return null;
    var teams = game.teams || {};
    var away = (teams.away && teams.away.team) || {};
    var home = (teams.home && teams.home.team) || {};
    var cls = Reviews.categoryFromStatus(code);
    var info = Reviews.statusInfo(code);
    var ls = game.linescore || {};
    var scores = ls.teams || {};
    function runs(side) {
      var t = scores[side] || {};
      return typeof t.runs === 'number' ? t.runs : null;
    }
    var inning = ls.currentInning === undefined ? null : ls.currentInning;
    var half = ls.inningHalf || '';
    return {
      id: gamePk + ':status:' + code + ':' + (inning === null ? '' : inning) + ':' + half,
      gamePk: Number(gamePk),
      awayAbbr: away.abbreviation || 'AWY',
      homeAbbr: home.abbreviation || 'HOM',
      inning: inning,
      halfInning: half,
      atBatIndex: null,
      category: cls.category,
      label: cls.label,
      reviewType: code,
      reason: (info && info.reason) || (game.status && game.status.reason) || '',
      description: (info && info.detailedState) ||
        (game.status && game.status.detailedState) || '',
      outcome: 'Under Review',
      inProgress: true,
      isOverturned: null,
      runsAtRisk: 0,
      scoringRunners: [],
      scoreBefore: { away: runs('away'), home: runs('home') },
      scoreBeforeObserved: runs('away') !== null || runs('home') !== null,
      scoreActual: { away: runs('away'), home: runs('home') },
      possibleAfter: null,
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
    try {
      FeedLog.saveScoring(currentDate, collected.filter(FeedLog.isScoringRow));
    } catch (err) {
      console.warn('ReplayFeed: official scoring log unavailable', err);
    }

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

  function renderAll() {
    renderStats();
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

  /**
   * The Official Scoring section reads its OWN persisted log (its own storage
   * key), not the replay alert envelope: a cleared, pruned or malformed alert log
   * cannot empty this section, and this section cannot alter the alert feed.
   */
  function scoringEntries() {
    var stored = FeedLog.readScoring(currentDate);
    var seen = {};
    stored.forEach(function (row) { seen[row.id] = true; });
    allEntries().forEach(function (row) {
      if (!row || seen[row.id]) return;
      if (row.category !== 'os_pending' && row.category !== 'scoring_change') return;
      stored.push(row);
    });
    return stored;
  }

  function renderScoringLog() {
    var tabs = document.getElementById('scoring-log-tabs');
    var list = document.getElementById('scoring-log-list');
    if (!tabs || !list) return;
    var scoring = scoringEntries();
    var pending = scoring.filter(function (e) { return e.category === 'os_pending'; });
    var changes = scoring.filter(function (e) { return e.category === 'scoring_change'; });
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
          UI.esc(e.label || '') + '</span></div>' +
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
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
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
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
