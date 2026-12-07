/* ============================================================================
 * reviews-feed.js — the all-games Replay Feed alert page (reviews.html).
 *
 * One scan:
 *   1. GET /api/v1/schedule  (hydrate=team,review,linescore) -> slate + counters
 *   2. for every game that is not Preview (two-tier live polling on repeat ticks):
 *        GET /api/v1.1/game/{gamePk}/feed/live?fields=...
 *      While any game is Live, a parallel lean status-code sweep also watches
 *      /api/v1/schedule?fields=... every 1.5 s and triggers an immediate
 *      single-game fetch whenever any statusCode enters a review state.
 *   3. parse reviews + pending rulings (with live-captured before/after state),
 *      diff play snapshots for scoring changes, using official MLB event
 *      timestamps (never retrieval time)
 *   4. merge into the persistent feed log (preserving immutable event anchors
 *      and live beforeState) and render newest-event-first with deterministic
 *      tie-breaking so rows never jump across updates
 *
 * Official Scoring Pending / Scoring Changes also have a completely separate,
 * decoupled persistent log on scoring.html (assets/js/scoring-log.js) so
 * scoring-log work never disrupts this alert feed.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var DEFAULT_LIVE_SCAN_MS = 2000;
  var ACTIVE_REVIEW_SCAN_MS = 1500;
  var STATUS_SWEEP_MS = 1500;
  var GRACE_RESCAN_MS = 30000;
  var POST_FINAL_GRACE_MS = 30 * 60 * 1000;
  var IDLE_SCAN_MS = 60000;
  var SOUND_COOLDOWN_MS = 3200;
  var ALLOWED_POLL_MS = [2000, 5000, 10000];

  // NOTE: StatsAPI `fields` keeps only the leaf keys listed, at every depth.
  // Naming `reviewDetails` alone returns `"reviewDetails": {}`. Verified live
  // on 2026-12-07 against game 824027 and 825078 (deduplicated).
  var FEED_FIELDS = [
    'gamePk', 'metaData', 'wait', 'timeStamp',
    'gameData', 'game', 'pk', 'season', 'gameDate', 'scheduledInnings',
    'datetime', 'dateTime', 'officialDate',
    'status', 'detailedState', 'abstractGameState', 'codedGameState', 'statusCode', 'reason',
    'teams', 'away', 'home', 'abbreviation', 'teamName', 'clubName', 'shortName', 'name', 'id',
    'review', 'used', 'remaining',
    'absChallenges', 'usedSuccessful', 'usedFailed',
    'liveData', 'linescore', 'currentInning', 'currentInningOrdinal',
    'inningHalf', 'inningState', 'isTopInning', 'runs', 'offense', 'first', 'second', 'third',
    'plays', 'allPlays',
    'reviewDetails', 'reviewType', 'challengeTeamId', 'isOverturned', 'inProgress',
    'about', 'atBatIndex', 'inning', 'halfInning', 'startTime', 'endTime', 'isComplete', 'playEndTime',
    'result', 'event', 'eventType', 'description', 'awayScore', 'homeScore', 'isOut', 'rbi',
    'runners', 'details', 'runner', 'isScoringEvent', 'playIndex', 'movementReason', 'earned', 'teamUnearned',
    'matchup', 'batter', 'pitcher', 'fullName', 'postOnFirst', 'postOnSecond', 'postOnThird',
    'playEvents', 'index', 'count', 'balls', 'strikes', 'outs', 'pitchNumber', 'isPitch',
  ].join(',');

  var currentDate = UI.todayStr();
  var currentTab = 'all';
  var log = null;
  var scanTimer = null;
  var statusSweepTimer = null;
  var ticker = null;
  var countdown = 0;
  var scanning = false;
  var sweeping = false;
  var latestScan = 0;
  var hasCompletedBaseline = false;
  var lastFinalScanAt = {}; // gamePk -> epoch ms when last scanned in post-final grace
  var statusOnlyReviews = {}; // gamePk -> status alert before reviewDetails attaches
  var seenStatusReviews = {}; // gamePk:statusCode -> true
  var seenStates = {}; // entry.id -> state signature string
  var singleGameBusy = {};

  var soundOn = readBool('livpbp_sound', false);
  var includeAbsSound = readBool('livpbp_sound_abs', false);
  var notifyOn = readBool('livpbp_notify', false);
  var livePollMs = readPollMs();
  var lastChimeAt = 0;
  var audioCtx = null;
  var activeMasterGain = null;
  var feedbackTimer = null;
  var registryReady = Promise.resolve();

  function readBool(key, fallback) {
    try {
      var v = localStorage.getItem(key);
      if (v === '1') return true;
      if (v === '0') return false;
    } catch (_) { /* ignore */ }
    return fallback;
  }

  function writeStorage(key, val) {
    try { localStorage.setItem(key, val); } catch (_) { /* ignore */ }
  }

  function readPollMs() {
    try {
      var v = Number(localStorage.getItem('livpbp_poll_ms'));
      if (ALLOWED_POLL_MS.indexOf(v) !== -1) return v;
    } catch (_) { /* ignore */ }
    return DEFAULT_LIVE_SCAN_MS;
  }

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
      if (FeedLog.isServerAvailable()) attachStream();
    });
    rebuildSeen();
    syncDateUI();
    bindControls();
    renderAll();
    if (FeedLog.isServerAvailable()) attachStream();
    scan({ full: true });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopTimers();
      else scan({ full: false });
    });
  }

  function attachStream() {
    FeedLog.subscribe(currentDate, function (incoming) {
      if (incoming.date && incoming.date !== currentDate) return;
      var beforeSigs = Object.assign({}, seenStates);
      log = FeedLog.mergeLogs(log, incoming);
      rebuildSeen();
      var fresh = (log.entries || []).filter(function (row) {
        return row && row.id && beforeSigs[row.id] !== stateSignature(row);
      });
      if (hasCompletedBaseline && fresh.length) triggerAlertsFor(fresh);
      renderAll();
    });
  }

  function stopTimers() {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (statusSweepTimer) { clearInterval(statusSweepTimer); statusSweepTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
  }

  function stateSignature(row) {
    if (!row) return '';
    return [
      row.outcome || '',
      row.inProgress ? '1' : '0',
      row.isOverturned ? '1' : '0',
      row.runsAtRisk || 0,
      row.to && row.to.eventType ? row.to.eventType : '',
    ].join('|');
  }

  function rebuildSeen() {
    seenStates = {};
    (log.entries || []).forEach(function (row) {
      if (row && row.id) seenStates[row.id] = stateSignature(row);
    });
  }

  function syncDateUI() {
    var picker = document.getElementById('date-picker');
    var label = document.getElementById('date-label');
    if (picker) picker.value = currentDate;
    if (label) label.textContent = UI.formatDateLabel(currentDate);
    var url = new URL(window.location.href);
    url.searchParams.set('date', currentDate);
    try { window.history.replaceState({}, '', url.toString()); } catch (_) { /* ignore */ }
  }

  /**
   * Health of the most recent scan, so a failed refresh can never leave old
   * totals looking current.
   */
  var scanHealth = { stale: false, reason: '', failedGames: 0, scanned: 0 };

  function setScanHealth(health) {
    scanHealth = health;
  }

  function mlbApiQuietTail() {
    return MLBAPI.quietRemainingMs() > 0 ? ' · API asked us to slow down' : '';
  }

  function setStatus(text) {
    var el = document.getElementById('status-line');
    if (el) el.textContent = text;
  }

  function showSoundFeedback(msg) {
    var el = document.getElementById('sound-feedback');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('visible', !!msg);
    if (feedbackTimer) clearTimeout(feedbackTimer);
    if (msg) {
      feedbackTimer = setTimeout(function () {
        el.textContent = '';
        el.classList.remove('visible');
      }, 3400);
    }
  }

  /** The official StatsAPI feed URL every rendered row is sourced from. */
  function sourceHref(gamePk) {
    return MLBAPI.BASE_V11 + '/game/' + encodeURIComponent(gamePk) + '/feed/live';
  }

  /* -------------------------------------------------------------- controls */

  function bindControls() {
    var soundBtn = document.getElementById('sound-toggle-btn');
    var testBtn = document.getElementById('sound-test-btn');
    var absSoundInput = document.getElementById('abs-sound-toggle');
    var notifyBtn = document.getElementById('notify-toggle-btn');
    var refreshBtn = document.getElementById('refresh-btn');
    var pollSelect = document.getElementById('poll-rate-select');

    function paintButtons() {
      if (soundBtn) {
        soundBtn.textContent = soundOn ? '🔊 Sound On' : '🔇 Sound Off';
        soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
        soundBtn.classList.toggle('btn-active', soundOn);
      }
      if (notifyBtn) {
        notifyBtn.textContent = notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
        notifyBtn.setAttribute('aria-pressed', notifyOn ? 'true' : 'false');
        notifyBtn.classList.toggle('btn-active', notifyOn);
      }
      if (absSoundInput) absSoundInput.checked = includeAbsSound;
      if (pollSelect) pollSelect.value = String(livePollMs);
    }
    paintButtons();

    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        soundOn = !soundOn;
        writeStorage('livpbp_sound', soundOn ? '1' : '0');
        paintButtons();
        if (soundOn) {
          var ok = chime({ force: true });
          showSoundFeedback(ok
            ? '💧 Sound On — playing 3s raindrop alert chime'
            : 'Sound On (Web Audio unavailable in this browser)');
        } else {
          stopChime();
          showSoundFeedback('🔇 Alert sound muted');
        }
      });
    }
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        testSound();
      });
    }
    if (absSoundInput) {
      absSoundInput.addEventListener('change', function () {
        includeAbsSound = !!absSoundInput.checked;
        writeStorage('livpbp_sound_abs', includeAbsSound ? '1' : '0');
      });
    }
    if (notifyBtn) {
      notifyBtn.addEventListener('click', function () {
        if (!notifyOn && typeof Notification !== 'undefined' &&
          Notification.permission === 'default') {
          Notification.requestPermission();
        }
        notifyOn = !notifyOn;
        writeStorage('livpbp_notify', notifyOn ? '1' : '0');
        paintButtons();
      });
    }
    if (pollSelect) {
      pollSelect.addEventListener('change', function () {
        var next = Number(pollSelect.value);
        if (ALLOWED_POLL_MS.indexOf(next) !== -1) {
          livePollMs = next;
          writeStorage('livpbp_poll_ms', String(livePollMs));
        }
      });
    }
    if (refreshBtn) refreshBtn.addEventListener('click', function () { scan({ full: true }); });
  }

  /* ---------------------------------------------------------------- sound */

  function stopChime() {
    if (!activeMasterGain || !audioCtx) return;
    try {
      var now = audioCtx.currentTime;
      activeMasterGain.gain.cancelScheduledValues(now);
      activeMasterGain.gain.setValueAtTime(Math.max(activeMasterGain.gain.value, 0.0001), now);
      activeMasterGain.gain.exponentialRampToValueAtTime(0.0001, now + 0.08);
    } catch (_) { /* ignore */ }
    activeMasterGain = null;
  }

  /**
   * Pleasant ~3.0-second synthesized raindrop chime suitable for all-day,
   * full-season listening. Pure Web Audio API (no external audio assets):
   *   - Soft low-pass filtered ambient rain shimmer (0.0s -> 3.0s)
   *   - 7 staggered water-droplet plips using Minnaert-style gentle upward
   *     pitch glides in a calm D-major pentatonic register (D5-D6)
   *   - Warm soft resonant tail fading smoothly to silence at 3.0s
   */
  function chime(options) {
    var opts = options || {};
    var force = opts.force === true;
    if (!soundOn && !force) return false;
    var nowMs = Date.now();
    if (!force && nowMs - lastChimeAt < SOUND_COOLDOWN_MS) return false;
    lastChimeAt = nowMs;

    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return false;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();
      var ctx = audioCtx;
      stopChime();

      var start = ctx.currentTime + 0.01;
      var duration = 3.0;

      // Soft master volume + gentle low-pass warmth filter so repeated chimes
      // stay easy on the ears across an entire MLB slate.
      var master = ctx.createGain();
      var warmth = ctx.createBiquadFilter();
      warmth.type = 'lowpass';
      warmth.frequency.setValueAtTime(2200, start);
      warmth.Q.setValueAtTime(0.7, start);
      master.gain.setValueAtTime(0.0001, start);
      master.gain.linearRampToValueAtTime(0.85, start + 0.06);
      master.gain.setValueAtTime(0.85, start + duration - 0.55);
      master.gain.exponentialRampToValueAtTime(0.0001, start + duration);
      warmth.connect(master).connect(ctx.destination);
      activeMasterGain = master;

      // 1. Subtle soft raindrop shimmer (gentle pink-ish filtered noise bed).
      if (typeof ctx.createBuffer === 'function' && ctx.sampleRate) {
        var sampleCount = Math.floor(ctx.sampleRate * duration);
        var buf = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
        var data = buf.getChannelData(0);
        var b0 = 0; var b1 = 0; var b2 = 0;
        for (var i = 0; i < sampleCount; i += 1) {
          var white = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + white * 0.029;
          b1 = 0.985 * b1 + white * 0.032;
          b2 = 0.950 * b2 + white * 0.048;
          data[i] = (b0 + b1 + b2 + white * 0.02) * 0.6;
        }
        var noise = ctx.createBufferSource();
        noise.buffer = buf;
        var band = ctx.createBiquadFilter();
        band.type = 'bandpass';
        band.frequency.setValueAtTime(1150, start);
        band.Q.setValueAtTime(0.8, start);
        var nGain = ctx.createGain();
        nGain.gain.setValueAtTime(0.0001, start);
        nGain.gain.linearRampToValueAtTime(0.016, start + 0.35);
        nGain.gain.setValueAtTime(0.014, start + 2.05);
        nGain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
        noise.connect(band).connect(nGain).connect(warmth);
        noise.start(start);
        noise.stop(start + duration + 0.02);
      }

      // 2. Staggered natural water-droplet plips (D major pentatonic, subtle
      //    upward bubble glide like real raindrops landing on calm water).
      var droplets = [
        { at: 0.02, from: 493.88, to: 587.33, peak: 0.085, decay: 0.55 }, // B4 -> D5
        { at: 0.34, from: 659.25, to: 739.99, peak: 0.075, decay: 0.58 }, // E5 -> F#5
        { at: 0.68, from: 783.99, to: 880.00, peak: 0.080, decay: 0.62 }, // G5 -> A5
        { at: 1.08, from: 523.25, to: 587.33, peak: 0.060, decay: 0.60 }, // C5 -> D5
        { at: 1.42, from: 880.00, to: 987.77, peak: 0.068, decay: 0.68 }, // A5 -> B5
        { at: 1.78, from: 1046.5, to: 1174.66, peak: 0.055, decay: 0.78 }, // C6 -> D6
        { at: 2.18, from: 739.99, to: 880.00, peak: 0.045, decay: 0.76 }, // F#5 -> A5
      ];
      droplets.forEach(function (d) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        var t0 = start + d.at;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(d.from, t0);
        osc.frequency.exponentialRampToValueAtTime(d.to, t0 + 0.065);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.linearRampToValueAtTime(d.peak, t0 + 0.016);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + d.decay);
        osc.connect(gain).connect(warmth);
        osc.start(t0);
        osc.stop(t0 + d.decay + 0.03);
      });

      // 3. Soft warm harmonic ripple underneath (D4 + A4, fading cleanly at 3.0s).
      [
        { freq: 293.66, at: 0.12, peak: 0.028, tail: 2.70 },
        { freq: 440.00, at: 0.72, peak: 0.022, tail: 2.15 },
      ].forEach(function (pad) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        var t0 = start + pad.at;
        osc.type = 'sine';
        osc.frequency.setValueAtTime(pad.freq, t0);
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.linearRampToValueAtTime(pad.peak, t0 + 0.18);
        gain.gain.exponentialRampToValueAtTime(0.0001, Math.min(start + duration, t0 + pad.tail));
        osc.connect(gain).connect(warmth);
        osc.start(t0);
        osc.stop(Math.min(start + duration + 0.02, t0 + pad.tail + 0.03));
      });

      return true;
    } catch (err) {
      console.warn('ReplayFeed: chime unavailable', err);
      return false;
    }
  }

  function testSound() {
    var ok = chime({ force: true });
    var stateNote = soundOn ? 'alerts are On' : 'alerts are currently Off — toggle Sound On for live chimes';
    showSoundFeedback(ok
      ? '💧 Playing 3s raindrop test (' + stateNote + ')'
      : 'Web Audio unavailable in this browser');
    return ok;
  }

  function isRowAlertable(row) {
    if (!row) return false;
    if (row.category === 'irregularity') return false;
    if (row.category === 'abs') return includeAbsSound || currentTab === 'abs';
    // Fire for EVERY alert-worthy event shown in the alert feed:
    // challenge, review, boundary, os_pending, scoring_change, and runsAtRisk.
    return true;
  }

  function triggerAlertsFor(changedRows) {
    var alertable = (changedRows || []).filter(isRowAlertable);
    var riskNow = alertable.filter(function (row) { return row.inProgress && row.runsAtRisk > 0; });
    if (!alertable.length && !riskNow.length) return false;
    var played = chime();
    if (riskNow.length) {
      notify('Runs at risk', riskNow.map(function (r) {
        return r.awayAbbr + ' @ ' + r.homeAbbr + ' — ' + r.runsAtRisk + ' run(s) at risk';
      }).join('\n'));
    } else if (alertable.length) {
      var top = alertable[0];
      notify(top.label || 'Replay Feed Alert',
        top.awayAbbr + ' @ ' + top.homeAbbr + ' — ' + (top.outcome || top.reason || 'Updated'));
    }
    return played;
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

  function hasActiveReview() {
    if (Object.keys(statusOnlyReviews).length > 0) return true;
    return (log && log.entries || []).some(function (e) { return e && e.inProgress === true; });
  }

  function startStatusSweep() {
    if (statusSweepTimer) return;
    statusSweepTimer = setInterval(function () {
      if (document.hidden || sweeping || MLBAPI.quietRemainingMs() > 0) return;
      sweeping = true;
      var sweepDate = currentDate;
      MLBAPI.getScheduleStatus(sweepDate)
        .then(function (data) {
          if (sweepDate !== currentDate) return;
          var games = (data && data.dates && data.dates[0] && data.dates[0].games) || [];
          var anyLive = false;
          var triggered = [];
          games.forEach(function (g) {
            var st = g && g.status;
            if (!st) return;
            var pk = String(g.gamePk);
            if (st.abstractGameState === 'Live') {
              anyLive = true;
              if (Reviews.isReviewStatus(st.statusCode)) {
                var alreadyHasDetail = (log.entries || []).some(function (e) {
                  return String(e.gamePk) === pk && e.inProgress === true;
                });
                var awayAbbr = (g.teams && g.teams.away && g.teams.away.team && g.teams.away.team.abbreviation) || '';
                var homeAbbr = (g.teams && g.teams.home && g.teams.home.team && g.teams.home.abbreviation) || '';
                var cls = Reviews.categoryFromStatus(st.statusCode);
                if (!alreadyHasDetail) {
                  statusOnlyReviews[pk] = {
                    gamePk: g.gamePk,
                    awayAbbr: awayAbbr,
                    homeAbbr: homeAbbr,
                    statusCode: st.statusCode,
                    label: cls.label,
                    reason: st.reason || st.detailedState || '',
                    timestamp: new Date().toISOString(),
                  };
                  var sKey = pk + ':' + st.statusCode;
                  if (!seenStatusReviews[sKey]) {
                    seenStatusReviews[sKey] = true;
                    if (cls.category !== 'abs' || includeAbsSound) chime();
                  }
                }
                triggered.push(g.gamePk);
              } else {
                delete statusOnlyReviews[pk];
              }
            } else {
              delete statusOnlyReviews[pk];
            }
          });
          if (!anyLive && statusSweepTimer) {
            clearInterval(statusSweepTimer);
            statusSweepTimer = null;
          }
          renderActiveStrip();
          triggered.forEach(function (pk) { scanSingleGame(pk); });
        })
        .catch(function () { /* sweep fails silently; full scan handles errors */ })
        .then(function () { sweeping = false; });
    }, STATUS_SWEEP_MS);
  }

  function scanSingleGame(gamePk) {
    var pk = String(gamePk);
    if (singleGameBusy[pk] || MLBAPI.quietRemainingMs() > 0) return;
    singleGameBusy[pk] = true;
    var dateAtScan = currentDate;
    MLBAPI.getGameLive(gamePk, { fields: FEED_FIELDS, retries: 0, timeout: 8000 })
      .then(function (feed) {
        if (!feed || dateAtScan !== currentDate) return;
        ingestSingleFeed(feed);
      })
      .catch(function () { /* ignore transient single-game error */ })
      .then(function () { delete singleGameBusy[pk]; });
  }

  function ingestSingleFeed(feed) {
    var pk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) || feed.gamePk || '');
    if (!pk) return;
    var prev = (log.snapshots && log.snapshots[pk]) || null;
    var reviews = Reviews.extractGameReviews(feed, prev);
    var pending = Reviews.extractPendingRulings(feed);
    var collected = reviews.concat(pending);
    var irregularities = [];

    if (reviews.some(function (r) { return r.inProgress; })) {
      delete statusOnlyReviews[pk];
    }

    var snap = Reviews.snapshotPlays(feed);
    if (prev) {
      var diff = Reviews.diffSnapshots(prev, snap);
      collected = collected.concat(diff.changes);
      irregularities = irregularities.concat(diff.irregularities);
    }
    var state = Reviews.extractGameState(feed);

    var changed = collected.filter(function (row) {
      return row && row.id && seenStates[row.id] !== stateSignature(row);
    });
    changed.forEach(function (row) {
      if (!row.firstObservedAt) row.firstObservedAt = new Date().toISOString();
      seenStates[row.id] = stateSignature(row);
    });

    var merged = FeedLog.mergeLogs(log, {
      v: 1,
      date: currentDate,
      entries: collected,
    });
    merged.snapshots = Object.assign({}, log.snapshots || {});
    merged.snapshots[pk] = snap;
    merged.gameStates = Object.assign({}, log.gameStates || {});
    if (state) merged.gameStates[pk] = state;
    irregularities.forEach(function (row) {
      if (row && row.id) merged.irregularities[row.id] = row;
    });
    log = FeedLog.saveDate(currentDate, merged);

    if (hasCompletedBaseline && changed.length) triggerAlertsFor(changed);
    renderAll();
  }

  function scheduleNextScan(games) {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var nowMs = Date.now();
    var inGrace = !live && Object.keys(log && log.grace || {}).some(function (k) {
      return k.indexOf('finalAt:') === 0 && (nowMs - log.grace[k]) < POST_FINAL_GRACE_MS;
    });

    var delay;
    if (live) {
      delay = (livePollMs <= DEFAULT_LIVE_SCAN_MS && hasActiveReview())
        ? ACTIVE_REVIEW_SCAN_MS : livePollMs;
      startStatusSweep();
    } else {
      if (statusSweepTimer) { clearInterval(statusSweepTimer); statusSweepTimer = null; }
      delay = inGrace ? GRACE_RESCAN_MS : IDLE_SCAN_MS;
    }

    countdown = Math.max(1, Math.round(delay / 1000));
    paintCountdown();
    ticker = setInterval(function () {
      countdown -= 1;
      paintCountdown();
    }, 1000);
    scanTimer = setTimeout(function () { scan({ full: false }); }, delay);
  }

  function paintCountdown() {
    var el = document.getElementById('countdown');
    if (el) el.textContent = countdown > 0 ? countdown + 's' : '';
  }

  function shouldFetchGame(game, fullScan, nowMs) {
    if (fullScan || !hasCompletedBaseline) return true;
    var state = game.status && game.status.abstractGameState;
    if (state === 'Live') return true;
    var pk = String(game.gamePk);
    if (!log.snapshots || !log.snapshots[pk]) return true;
    // Post-final 30-minute grace window: rescan every 30s to catch late scoring changes.
    var finalAt = log.grace && log.grace['finalAt:' + pk];
    if (typeof finalAt === 'number' && (nowMs - finalAt) < POST_FINAL_GRACE_MS) {
      var last = lastFinalScanAt[pk] || 0;
      return (nowMs - last) >= GRACE_RESCAN_MS;
    }
    return false;
  }

  function scan(options) {
    if (scanning) return;
    var fullScan = !options || options.full !== false;
    scanning = true;
    var request = (latestScan += 1);
    var dateAtScan = currentDate;
    var scanStartMs = Date.now();
    if (!hasCompletedBaseline || fullScan) {
      setStatus('Scanning games for reviews & challenges…');
    }

    registryReady.then(function () {
      return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
    })
      .then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        var scannable = games.filter(function (g) {
          return g.status && g.status.abstractGameState !== 'Preview';
        });
        var anyLive = games.some(function (g) {
          return g.status && g.status.abstractGameState === 'Live';
        });
        var nowMs = Date.now();
        var settledSkipped = 0;
        return Promise.all(scannable.map(function (g) {
          if (!shouldFetchGame(g, fullScan, nowMs)) {
            settledSkipped += 1;
            return { skipped: true, game: g, feed: null };
          }
          var isFastLive = anyLive && !fullScan;
          return MLBAPI.getGameLive(g.gamePk, {
            fields: FEED_FIELDS,
            retries: isFastLive ? 0 : 1,
            timeout: isFastLive ? 8000 : 15000,
          })
            .then(function (feed) { return { skipped: false, game: g, feed: feed }; })
            .catch(function () { return { skipped: false, game: g, feed: null }; });
        })).then(function (results) {
          return {
            games: games,
            scannable: scannable,
            results: results,
            settledSkipped: settledSkipped,
            elapsedMs: Date.now() - scanStartMs,
            anyLive: anyLive,
          };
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
    var snapshotNext = Object.assign({}, (log && log.snapshots) || {});
    var gameStatesNext = Object.assign({}, (log && log.gameStates) || {});
    var nowMs = Date.now();
    var unscanned = 0;
    log.grace = log.grace || {};
    var settledSet = {};
    (log.settled || []).forEach(function (pk) { settledSet[String(pk)] = true; });

    result.results.forEach(function (item, idx) {
      if (item.skipped) return;
      var feed = item.feed;
      if (!feed) {
        unscanned += 1;
        return;
      }
      var game = item.game;
      var gamePk = String((feed.gameData && feed.gameData.game && feed.gameData.game.pk) ||
        (game && game.gamePk) || idx);
      var prev = (log.snapshots && log.snapshots[gamePk]) || null;
      var reviews = Reviews.extractGameReviews(feed, prev);
      var pending = Reviews.extractPendingRulings(feed);
      collected = collected.concat(reviews, pending);

      // Clear status-only placeholder once reviewDetails is present or game exited review.
      var stObj = (feed.gameData && feed.gameData.status) || (game && game.status) || {};
      if (stObj.abstractGameState === 'Live' && Reviews.isReviewStatus(stObj.statusCode)) {
        if (reviews.some(function (r) { return r.inProgress; })) {
          delete statusOnlyReviews[gamePk];
        } else {
          var cls = Reviews.categoryFromStatus(stObj.statusCode);
          statusOnlyReviews[gamePk] = {
            gamePk: Number(gamePk),
            awayAbbr: (feed.gameData && feed.gameData.teams && feed.gameData.teams.away && feed.gameData.teams.away.abbreviation) || '',
            homeAbbr: (feed.gameData && feed.gameData.teams && feed.gameData.teams.home && feed.gameData.teams.home.abbreviation) || '',
            statusCode: stObj.statusCode,
            label: cls.label,
            reason: stObj.reason || stObj.detailedState || '',
            timestamp: Reviews.feedTimeStampIso(feed) || new Date().toISOString(),
          };
        }
      } else {
        delete statusOnlyReviews[gamePk];
      }

      // Track post-final 30-minute grace window for catching late scoring changes.
      if (stObj.abstractGameState === 'Final') {
        lastFinalScanAt[gamePk] = nowMs;
        if (prev && prev.detailedState && !/Final|Game Over|Completed/i.test(prev.detailedState)) {
          log.grace['finalAt:' + gamePk] = nowMs;
        } else if (!log.grace['finalAt:' + gamePk]) {
          // Opened already Final: mark settled after this initial full scan.
          settledSet[gamePk] = true;
        } else if ((nowMs - log.grace['finalAt:' + gamePk]) >= POST_FINAL_GRACE_MS) {
          settledSet[gamePk] = true;
        }
      } else if (stObj.abstractGameState === 'Live') {
        delete settledSet[gamePk];
      }

      // Scoring changes: diff against the previous observation.
      var snap = Reviews.snapshotPlays(feed);
      if (prev) {
        var diff = Reviews.diffSnapshots(prev, snap);
        collected = collected.concat(diff.changes);
        irregularities = irregularities.concat(diff.irregularities);
      }
      snapshotNext[gamePk] = snap;

      // Capture second-precision official live game state.
      var gState = Reviews.extractGameState(feed);
      if (gState) gameStatesNext[gamePk] = gState;

      // Counter irregularities (a used counter moving backwards).
      var counters = Reviews.counterSnapshot(feed);
      var prevCounters = log.grace['counters:' + gamePk] || null;
      if (prevCounters) {
        Reviews.diffCounters(prevCounters, counters).forEach(function (row) {
          row.id = gamePk + ':counter:' + row.detail;
          row.gamePk = Number(gamePk);
          row.awayAbbr = snap.awayAbbr;
          row.homeAbbr = snap.homeAbbr;
          row.timestamp = snap.feedTimeStamp || '';
          irregularities.push(row);
        });
      }
      log.grace['counters:' + gamePk] = counters;
    });

    // Detect newly arrived rows AND live state transitions (e.g. Under Review -> Overturned).
    var changed = collected.filter(function (row) {
      if (!row || !row.id) return false;
      var sig = stateSignature(row);
      return seenStates[row.id] !== sig;
    });
    var observedIso = new Date().toISOString();
    changed.forEach(function (row) {
      if (!row.firstObservedAt) row.firstObservedAt = observedIso;
      seenStates[row.id] = stateSignature(row);
    });

    // On initial baseline scan of a historical slate, don't false-alarm for
    // already-resolved games; DO chime for actively in-progress reviews right now.
    if (hasCompletedBaseline) {
      if (changed.length) triggerAlertsFor(changed);
    } else {
      var activeOnOpen = changed.filter(function (row) { return row.inProgress === true; });
      if (activeOnOpen.length) triggerAlertsFor(activeOnOpen);
      hasCompletedBaseline = true;
    }

    var merged = FeedLog.mergeLogs(log, {
      v: 1,
      date: currentDate,
      entries: collected,
      snapshots: {},
      gameStates: {},
      irregularities: {},
    });
    merged.snapshots = snapshotNext;
    merged.gameStates = gameStatesNext;
    merged.settled = Object.keys(settledSet);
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
    var latencyTag = result.anyLive && Number.isFinite(result.elapsedMs)
      ? ' · ' + result.elapsedMs + ' ms' : '';
    var rtt = !result.anyLive ? MLBAPI.lastLatencyMs() : null;
    if (!latencyTag && typeof rtt === 'number') latencyTag = ' · ' + rtt + ' ms';
    setStatus('Updated ' + UI.formatTimeSeconds(new Date().toISOString()) + ' · Scanned ' +
      scanned + '/' + result.scannable.length + ' game(s)' +
      latencyTag + mlbApiQuietTail());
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
    renderStats();
    renderTabs();
    renderActiveStrip();
    renderLiveStates();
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

    var boxes = [
      ['Reviews & Challenges', nonAbs.length],
      ['ABS Challenges', abs.length],
      ['Under Review', active.length],
      ['Runs at Risk', risk.length],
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
    var active = allEntries().filter(function (e) { return e.inProgress; })
      .sort(Reviews.compareEntries);
    var statusRows = Object.keys(statusOnlyReviews).map(function (k) {
      return statusOnlyReviews[k];
    });
    if (!active.length && !statusRows.length) {
      el.innerHTML = '';
      return;
    }
    var detailHtml = active.map(function (e) {
      var timeTag = UI.formatTimeTag(e.eventTimestamp || e.timestamp);
      return '<div class="active-row">' +
        '<strong>' + UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr) + '</strong> · ' +
        UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' + UI.esc(e.label) +
        (timeTag ? ' · ' + timeTag : '') +
        (e.countersSummary ? ' <span class="muted">(' + UI.esc(e.countersSummary) + ')</span>' : '') +
        ' · <a href="game.html?gamePk=' + encodeURIComponent(e.gamePk) + '">Open game →</a>' +
        (e.gamePk ? ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
          '" target="_blank" rel="noopener">MLB feed</a>' : '') +
      '</div>';
    }).join('');
    var statusHtml = statusRows.map(function (s) {
      var timeTag = UI.formatTimeTag(s.timestamp);
      return '<div class="active-row">' +
        '<strong>' + UI.esc(s.awayAbbr) + ' @ ' + UI.esc(s.homeAbbr) + '</strong> · ' +
        UI.esc(s.label) + (s.reason ? ' (' + UI.esc(s.reason) + ')' : '') +
        (timeTag ? ' · ' + timeTag : '') +
        ' · <a href="game.html?gamePk=' + encodeURIComponent(s.gamePk) + '">Open game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(s.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a>' +
      '</div>';
    }).join('');
    el.innerHTML = '<div class="active-strip">' +
      '<div class="active-strip-head">🚨 Under review now</div>' +
      statusHtml + detailHtml + '</div>';
  }

  /**
   * Compact second-precision snapshot bar of every currently Live MLB game
   * being monitored (score, inning, outs, count, pitcher, batter, runners).
   * Hidden when no games are actively Live.
   */
  function renderLiveStates() {
    var el = document.getElementById('live-states-wrap');
    if (!el) return;
    var states = Object.keys((log && log.gameStates) || {}).map(function (k) {
      return log.gameStates[k];
    }).filter(function (s) {
      return s && s.abstractState === 'Live';
    }).sort(function (a, b) {
      return (a.gamePk || 0) - (b.gamePk || 0);
    });
    if (!states.length) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<section class="live-states-bar" aria-label="Live monitored games">' +
      '<div class="live-states-head">📡 Monitoring ' + states.length +
      ' live MLB game' + (states.length === 1 ? '' : 's') + ' (timestamped to the second)</div>' +
      '<div class="live-states-grid">' +
      states.map(function (s) {
        var inn = [s.inningState || UI.halfInningLabel(s.halfInning), s.inningOrdinal || s.inning]
          .filter(Boolean).join(' ');
        var countTxt = (s.count && typeof s.count.balls === 'number' && typeof s.count.strikes === 'number')
          ? s.count.balls + '-' + s.count.strikes : '';
        var outsTxt = typeof s.outs === 'number' ? s.outs + ' out' + (s.outs === 1 ? '' : 's') : '';
        var pitchTxt = typeof s.pitchCount === 'number' ? 'P#' + s.pitchCount : '';
        var runnersTxt = s.runners ? Reviews.formatRunnersShort(s.runners) : '';
        var ts = UI.formatTimeTag(s.feedTimeStamp || s.eventTimestamp);
        var meta = [inn, outsTxt, countTxt, pitchTxt].filter(Boolean).join(' · ');
        return '<div class="live-state-chip' + (s.isReview ? ' in-review' : '') + '">' +
          '<div class="live-state-top">' +
            '<span><strong>' + UI.esc(s.awayAbbr) + ' ' +
              (s.score && s.score.away !== null ? s.score.away : '—') + '</strong> – <strong>' +
              UI.esc(s.homeAbbr) + ' ' +
              (s.score && s.score.home !== null ? s.score.home : '—') + '</strong></span>' +
            (ts ? '<span>' + ts + '</span>' : '') +
          '</div>' +
          (meta ? '<div class="muted small">' + UI.esc(meta) + '</div>' : '') +
          (s.batter || s.pitcher ? '<div class="small">' +
            (s.batter ? 'AB: ' + UI.esc(s.batter) : '') +
            (s.batter && s.pitcher ? ' · ' : '') +
            (s.pitcher ? 'P: ' + UI.esc(s.pitcher) : '') + '</div>' : '') +
          (runnersTxt ? '<div class="muted small">' + UI.esc(runnersTxt) + '</div>' : '') +
          (s.isReview ? '<div class="small risk-text">🚨 ' +
            UI.esc(s.reason || s.detailedState || 'In Review') + '</div>' : '') +
        '</div>';
      }).join('') +
      '</div></section>';
  }

  function renderBanner() {
    var el = document.getElementById('banner');
    if (!el) return;
    var atRisk = allEntries().filter(function (e) {
      return e.inProgress && e.runsAtRisk > 0;
    }).sort(Reviews.compareEntries);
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

  function fmtStateSummary(st) {
    if (!st || typeof st !== 'object') return '';
    var parts = [];
    if (st.score && (st.score.away !== null || st.score.home !== null)) {
      parts.push('Score ' + fmtScore(st.score));
    }
    if (typeof st.outs === 'number') parts.push(st.outs + ' out' + (st.outs === 1 ? '' : 's'));
    if (st.count && typeof st.count.balls === 'number' && typeof st.count.strikes === 'number') {
      parts.push(st.count.balls + '-' + st.count.strikes + ' count');
    }
    if (typeof st.pitchCount === 'number') parts.push('Pitch ' + st.pitchCount);
    if (st.runners) parts.push(Reviews.formatRunnersShort(st.runners));
    return parts.join(' · ');
  }

  function matchesTab(e) {
    if (currentTab === 'all') {
      // Uploaded README, verbatim: "**All** (every category except ABS pitch
      // challenges ...)"; ABS has its own tab and its own counter. Data-quality
      // notes stay on the "Flagged" tab.
      return e.category !== 'abs' && e.category !== 'irregularity';
    }
    if (currentTab === 'active') return e.inProgress === true;
    if (currentTab === 'risk') return e.runsAtRisk > 0;
    if (currentTab === 'irregularity') return e.category === 'irregularity';
    return e.category === currentTab;
  }

  function trackerHtml(e) {
    if (e.category === 'scoring_change') {
      var scRows = [
        '<div class="tracker-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc((e.from && (e.from.event || e.from.eventType)) || '—') + '</span></div>',
        '<div class="tracker-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc((e.to && (e.to.event || e.to.eventType)) || '—') + '</span></div>',
      ];
      if (e.beforeState && e.beforeState.description &&
        e.afterState && e.afterState.description &&
        e.beforeState.description !== e.afterState.description) {
        scRows.push('<div class="tracker-row tracker-wording"><span class="stat-lbl">Wording before</span><span>' +
          UI.esc(e.beforeState.description) + '</span></div>');
        scRows.push('<div class="tracker-row tracker-wording"><span class="stat-lbl">Wording after</span><span>' +
          UI.esc(e.afterState.description) + '</span></div>');
      }
      var scBeforeState = fmtStateSummary(e.beforeState);
      var scAfterState = fmtStateSummary(e.afterState);
      if (scBeforeState && scAfterState && scBeforeState !== scAfterState) {
        scRows.push('<div class="tracker-row"><span class="stat-lbl">State before</span><span class="muted">' +
          UI.esc(scBeforeState) + '</span></div>');
        scRows.push('<div class="tracker-row"><span class="stat-lbl">State after</span><span class="muted">' +
          UI.esc(scAfterState) + '</span></div>');
      }
      scRows.push('<div class="tracker-row"><span class="stat-lbl">Score after play</span><span>' +
        UI.esc(fmtScore(e.scoreActual)) + '</span></div>');
      if (Array.isArray(e.history) && e.history.length > 2) {
        scRows.push('<div class="tracker-row"><span class="stat-lbl">Revision trail</span><span class="muted">' +
          UI.esc(e.history.map(function (h) { return h.event || h.eventType; }).join(' → ')) +
          '</span></div>');
      }
      return '<div class="tracker">' + scRows.join('') + '</div>';
    }

    if (e.category === 'irregularity') {
      return '<div class="tracker"><div class="tracker-row">' +
        UI.esc(UI.sanitizeBloat(e.detail || '')) + '</div></div>';
    }

    var rows = ['<div class="tracker-row"><span class="stat-lbl">Before review</span><span>' +
      UI.esc(fmtScore(e.scoreBefore)) + '</span></div>'];
    if (e.possibleAfter) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span><span>' +
        UI.esc(fmtScore(e.possibleAfter)) + ' <span class="muted">(if the reviewed run(s) come off)</span></span></div>');
    } else if (e.runsAtRisk) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span>' +
        '<span class="muted">score impact pending</span></div>');
    }
    if (e.scoreActual && (e.scoreActual.away !== null || e.scoreActual.home !== null)) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Actual after</span><span>' +
        UI.esc(fmtScore(e.scoreActual)) + ' <span class="muted">(official score after the reviewed play)</span></span></div>');
    }

    // Live-captured official before/after wording (exact official text observed
    // prior to ruling vs. finalized ruling after resolution).
    if (e.beforeState && e.beforeState.observedLive) {
      var bText = fmtStateSummary(e.beforeState);
      var bTs = UI.formatTimeTag(e.beforeState.timestamp);
      if (bText || e.beforeState.description) {
        rows.push('<div class="tracker-row tracker-wording"><span class="stat-lbl">Live before' +
          (bTs ? ' (' + bTs + ')' : '') + '</span><span>' +
          (e.beforeState.description ? UI.esc(e.beforeState.description) : '') +
          (e.beforeState.description && bText ? ' <span class="muted">· ' + UI.esc(bText) + '</span>' : UI.esc(bText)) +
          '</span></div>');
      }
    }
    if (e.afterState && !e.inProgress && e.beforeState && e.beforeState.observedLive) {
      var aText = fmtStateSummary(e.afterState);
      var aTs = UI.formatTimeTag(e.resolvedTimestamp || e.afterState.timestamp);
      if (aText || e.afterState.description) {
        rows.push('<div class="tracker-row tracker-wording"><span class="stat-lbl">Live after' +
          (aTs ? ' (' + aTs + ')' : '') + '</span><span>' +
          (e.afterState.description ? UI.esc(e.afterState.description) : '') +
          (e.afterState.description && aText ? ' <span class="muted">· ' + UI.esc(aText) + '</span>' : UI.esc(aText)) +
          '</span></div>');
      }
    } else {
      // Compact official situation line when only post-play official payload exists
      // (no internal observer warning strings or debug IDs).
      var sit = [];
      if (typeof e.outsBefore === 'number' || typeof e.outsAfter === 'number') {
        if (typeof e.outsBefore === 'number' && typeof e.outsAfter === 'number' && e.outsBefore !== e.outsAfter) {
          sit.push('Outs ' + e.outsBefore + ' → ' + e.outsAfter);
        } else if (typeof e.outsAfter === 'number') {
          sit.push(e.outsAfter + ' out' + (e.outsAfter === 1 ? '' : 's'));
        }
      }
      if (e.countBefore && e.countAfter &&
        (e.countBefore.balls !== e.countAfter.balls || e.countBefore.strikes !== e.countAfter.strikes)) {
        sit.push('Count ' + e.countBefore.balls + '-' + e.countBefore.strikes + ' → ' +
          e.countAfter.balls + '-' + e.countAfter.strikes);
      } else if (e.countAfter && typeof e.countAfter.balls === 'number') {
        sit.push('Count ' + e.countAfter.balls + '-' + e.countAfter.strikes);
      }
      if (e.pitchCount) sit.push('Pitch ' + e.pitchCount);
      if (e.runnersAfter) sit.push(Reviews.formatRunnersShort(e.runnersAfter));
      if (sit.length) {
        rows.push('<div class="tracker-row"><span class="stat-lbl">Game state</span><span class="muted">' +
          UI.esc(sit.join(' · ')) + '</span></div>');
      }
    }
    return '<div class="tracker">' + rows.join('') + '</div>';
  }

  function cleanReasonLabel(e) {
    if (!e || !e.reason) return '';
    var r = String(e.reason).trim();
    var d = String(e.description || '').trim();
    if (!r || r === d) return '';
    if (d && d.toLowerCase().indexOf(r.toLowerCase()) !== -1 && r.length > 32) return '';
    return r;
  }

  function entryHtml(e) {
    var bits = [];
    if (e.challengerAbbr) {
      bits.push(e.challengerAbbr + ' ' + (e.category === 'abs' ? 'ABS challenge' : 'challenge'));
    }
    var reasonShort = cleanReasonLabel(e);
    if (reasonShort && e.category !== 'os_pending') bits.push(reasonShort);
    if (e.pitchNumber) {
      bits.push('Pitch ' + e.pitchNumber + (e.pitchCountBefore ? ' (' + e.pitchCountBefore + ' before)' : ''));
    }
    if (e.batter && typeof e.batter === 'object' && e.batter.name) {
      bits.push(e.batter.name + (e.pitcher && e.pitcher.name ? ' vs ' + e.pitcher.name : ''));
    } else if (typeof e.batter === 'string' && e.batter) {
      bits.push(e.batter + (e.pitcher ? ' vs ' + e.pitcher : ''));
    }

    var eventIso = e.eventTimestamp || e.timestamp || '';
    var eventTimeHtml = UI.formatTimeTag(eventIso);
    var resolvedTimeHtml = (e.resolvedTimestamp && e.resolvedTimestamp !== eventIso)
      ? UI.formatTimeTag(e.resolvedTimestamp, 'Resolved')
      : '';
    var feedRevHtml = (e.category === 'scoring_change' && e.feedTimeStamp && e.feedTimeStamp !== eventIso)
      ? UI.formatTimeTag(e.feedTimeStamp, 'Feed update')
      : '';
    var cleanNote = UI.sanitizeBloat(e.note || '');

    return '<article class="feed-card' + (e.runsAtRisk > 0 ? ' risk' : '') +
      (e.category === 'irregularity' ? ' flagged' : '') + '" data-entry-id="' + UI.esc(e.id || '') + '">' +
      '<div class="feed-card-head">' +
        '<div><strong>' + (e.awayAbbr && e.homeAbbr
          ? UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr)
          : 'Game ' + UI.esc(e.gamePk === undefined || e.gamePk === null ? '?' : e.gamePk)) + '</strong>' +
          '<span class="muted"> · ' + UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' +
          UI.esc(e.label || '') + '</span></div>' +
        '<div class="feed-card-badges">' +
          (eventTimeHtml ? eventTimeHtml + ' ' : '') +
          (e.runsAtRisk > 0
            ? '<span class="pill pill-risk">⚠️ ' + e.runsAtRisk + ' run(s) at risk</span> ' : '') +
          '<span class="pill ' + (e.inProgress ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(e.outcome || e.label || '') + '</span></div>' +
      '</div>' +
      '<div>' + UI.esc(e.description || e.reason || '') + '</div>' +
      (bits.length || resolvedTimeHtml || feedRevHtml
        ? '<div class="muted small">' + UI.esc(bits.join(' · ')) +
          (bits.length && resolvedTimeHtml ? ' · ' : '') + resolvedTimeHtml +
          ((bits.length || resolvedTimeHtml) && feedRevHtml ? ' · ' : '') + feedRevHtml +
          '</div>'
        : '') +
      trackerHtml(e) +
      (e.counterLine ? '<div class="counter-line">' + UI.esc(e.counterLine) + '</div>' : '') +
      (e.countersSummary ? '<div class="muted small">' + UI.esc(e.countersSummary) + '</div>' : '') +
      (cleanNote ? '<div class="muted small">' + UI.esc(cleanNote) + '</div>' : '') +
      (e.gamePk ? '<div class="muted small"><a href="game.html?gamePk=' +
        encodeURIComponent(e.gamePk) + '">Open Game →</a>' +
        ' · <a href="' + UI.esc(sourceHref(e.gamePk)) +
        '" target="_blank" rel="noopener">MLB feed</a></div>' : '') +
    '</article>';
  }

  function renderFeed() {
    var el = document.getElementById('feed-list');
    if (!el) return;
    var rows = allEntries().filter(matchesTab).sort(Reviews.compareEntries);
    if (!rows.length) {
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
    el.innerHTML = rows.map(entryHtml).join('');
  }

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    hasCompletedBaseline = false;
    statusOnlyReviews = {};
    seenStatusReviews = {};
    lastFinalScanAt = {};
    stopTimers();
    log = FeedLog.loadDate(currentDate, function (merged) {
      log = merged;
      rebuildSeen();
      renderAll();
    });
    rebuildSeen();
    syncDateUI();
    renderAll();
    scan({ full: true });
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
    isRowAlertable: isRowAlertable,
    triggerAlertsFor: triggerAlertsFor,
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
