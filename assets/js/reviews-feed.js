/* ============================================================================
 * reviews-feed.js — the all-games Replay Feed page (reviews.html).
 *
 * One scan:
 *   1. GET /api/v1/schedule  (hydrate=team,review)   → slate + manager counters
 *   2. for every game that can still produce events:
 *        GET /api/v1.1/game/{gamePk}/feed/live?fields=…
 *      (the `fields` projection keeps the per-game payload small while still
 *       carrying reviewDetails, absChallenges and the play list)
 *   3. parse reviews + pending rulings, diff play snapshots for scoring changes
 *   4. merge into the persistent feed log, mirror the official-scoring rows
 *      into their own log (assets/js/feed-log-scoring.js) and re-render
 *
 * Ordering: every row is stamped with the *event's* time from the payload
 * (`about.startTime` / `about.endTime`) and the list is sorted by
 * assets/js/feed-order.js — newest event at the top. A row is never re-ordered
 * because a poll happened to observe it later, which is what used to make the
 * list jump around.
 *
 * Latency: live games are scanned every 4 s (the game page polls one feed at
 * 3 s), the slate is fetched in small staggered batches, the feed is read
 * straight from the MLB StatsAPI with cache-busting, and the poll resumes
 * immediately when the tab becomes visible again.
 *
 * Everything shown is read from the official payload. Anything the payload does
 * not support is marked "not observed" / "pending" or surfaced as an
 * irregularity — never inferred.
 * ==========================================================================*/
(function (global) {
  'use strict';

  // Alert path: scan as fast as is polite. 4 s while any game is Live; a Final
  // game keeps being re-scanned every 2 min so a post-game official scoring
  // change is still caught; 30 s when the whole slate is idle.
  var LIVE_SCAN_MS = 4000;
  var IDLE_SCAN_MS = 30000;
  var FINAL_SCAN_MS = 120000;
  var MAX_IN_FLIGHT = 4;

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
  var scanning = false;
  var latestScan = 0;
  var soundOn = false; // mirrors AlertSound; see bindControls()
  var notifyOn = localStorage.getItem('livpbp_notify') === '1';
  var seenIds = {};
  var firstSeenIds = {};
  var registryReady = Promise.resolve();
  var feedScannedAt = {};   // gamePk -> ms of the last successful feed fetch
  var lastAlert = { at: 0, count: 0, label: '' };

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
    soundOn = AlertSound.isEnabled();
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
    seenIds = {};
    firstSeenIds = {};
    (log.entries || []).forEach(function (row) {
      seenIds[row.id] = true;
      if (row.firstSeen) firstSeenIds[row.id] = row.firstSeen;
    });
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

    var testBtn = document.getElementById('sound-test-btn');

    function paintButtons() {
      soundOn = AlertSound.isEnabled();
      if (soundBtn) soundBtn.textContent = soundOn ? '🔊 Sound On' : '🔇 Sound Off';
      if (notifyBtn) notifyBtn.textContent = notifyOn ? '🔴 Run Alerts On' : '⚪ Run Alerts Off';
      if (soundBtn) soundBtn.setAttribute('aria-pressed', soundOn ? 'true' : 'false');
      if (notifyBtn) notifyBtn.setAttribute('aria-pressed', notifyOn ? 'true' : 'false');
      if (testBtn) testBtn.disabled = false;
    }
    paintButtons();
    AlertSound.onChange(paintButtons);

    if (soundBtn) {
      soundBtn.addEventListener('click', function () {
        // The click is both the audio unlock and the preview: enabling sound
        // plays the same 3 s raindrop every alert uses, so "is it working?" is
        // answered immediately.
        AlertSound.toggle();
        paintButtons();
      });
    }
    if (testBtn) {
      testBtn.addEventListener('click', function () {
        var played = AlertSound.play({ preview: true });
        setStatus(played
          ? 'Alert sound test — the same 3 s raindrop plays for each new feed event.'
          : 'This browser blocked audio; click anywhere on the page, then test again.');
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

  /** One 3 s raindrop per new feed row (assets/js/alert-sound.js). */
  function chime() {
    return AlertSound.play();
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

  /* -------------------------------------------------------------- latency */

  /**
   * The slate itself changes state rarely (Preview → Live → Final). Re-request
   * it only when the previous answer is older than this window; between those
   * requests the loop goes straight to the game feeds, which is where the alert
   * latency actually lives.
   */
  var SCHEDULE_TTL_MS = 12000;
  var lastSchedule = { at: 0, date: '', games: [] };

  function slateIsFresh() {
    return lastSchedule.date === currentDate &&
      (Date.now() - lastSchedule.at) < SCHEDULE_TTL_MS &&
      lastSchedule.games.length > 0;
  }

  /** Round-trip times of recent feed reads, shown in the status line. */
  var feedLatency = [];

  /**
   * Fetch a list of game feeds with a small concurrency window, so a 15-game
   * slate does not fire 15 simultaneous requests (which the API may throttle)
   * but also does not serialise them into one slow round trip every game.
   * Each promise resolves to the payload or null; order matches `gamePks`.
   */
  function fetchFeeds(gamePks) {
    var results = new Array(gamePks.length);
    var next = 0;
    function worker() {
      if (next >= gamePks.length) return Promise.resolve();
      var i = next;
      next += 1;
      var gamePk = gamePks[i];
      var startedAt = Date.now();
      return MLBAPI.getGameLive(gamePk, { fields: FEED_FIELDS, retries: 0, timeout: 8000 })
        .then(function (feed) {
          results[i] = feed;
          feedScannedAt[String(gamePk)] = Date.now();
          feedLatency.push({ at: Date.now(), ms: Date.now() - startedAt });
          if (feedLatency.length > 40) feedLatency.shift();
        })
        .catch(function (err) {
          results[i] = null;
          if (MLBAPI.quietRemainingMs() <= 0) {
            console.warn('ReplayFeed: feed ' + gamePk + ' unavailable', err.message);
          }
        })
        .then(worker);
    }
    var workers = [];
    for (var w = 0; w < Math.min(MAX_IN_FLIGHT, gamePks.length); w += 1) workers.push(worker());
    return Promise.all(workers).then(function () { return results; });
  }

  /* ------------------------------------------------------------------ scan */

  function scheduleNextScan(games, overrideMs) {
    if (scanTimer) { clearTimeout(scanTimer); scanTimer = null; }
    if (ticker) { clearInterval(ticker); ticker = null; }
    var live = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Live';
    });
    var finished = (games || []).some(function (g) {
      return g.status && g.status.abstractGameState === 'Final';
    });
    // A finished game is still re-read: MLB edits official scoring after the
    // final out, and that is exactly the change the scoring log must capture.
    var delay = Number.isFinite(overrideMs)
      ? overrideMs
      : (live ? LIVE_SCAN_MS : (finished ? FINAL_SCAN_MS : IDLE_SCAN_MS));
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

    var slate;
    if (slateIsFresh()) {
      slate = Promise.resolve(lastSchedule.games);
    } else {
      slate = registryReady.then(function () {
        return MLBAPI.getSchedule(currentDate, { hydrate: 'team,review,linescore' });
      }).then(function (sched) {
        var dates = sched.dates || [];
        var games = dates.length ? (dates[0].games || []) : [];
        lastSchedule = { at: Date.now(), date: currentDate, games: games };
        return games;
      });
    }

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
        // Retry quickly, but keep the pace bounded: a failing request should not
        // cost the feed a full idle interval, yet a failing API should also not
        // be hit every 4 s forever.
        scheduleNextScan([{ status: { abstractGameState: 'Live' } }], 15000);
      })
      .then(function () { scanning = false; });
  }

  function process(result) {
    var collected = [];
    var irregularities = [];
    var snapshotNext = {};
    var ripples = [];
    var observedAt = new Date().toISOString();
    var observedMs = Date.parse(observedAt);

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
        var diff = Reviews.diffSnapshots(prev, snap, observedAt);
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
          row.timestampBasis = 'reported';
          row.timestamp = observedAt;
          irregularities.push(row);
        });
      }
      log.grace = log.grace || {};
      log.grace['counters:' + gamePk] = counters;

      reviews.forEach(function (r) {
        if (r.inProgress && r.runsAtRisk > 0) ripples.push(r);
      });
    });

    // A row is "fresh" the first time this browser observes it. The instant is
    // recorded as `firstSeen` (diagnostics only) and never used for ordering;
    // the row keeps the event's own payload time.
    var fresh = collected.filter(function (row) {
      return row && row.id && !seenIds[row.id];
    });
    fresh.forEach(function (row) {
      seenIds[row.id] = true;
      if (!row.firstSeen) row.firstSeen = observedMs;
      firstSeenIds[row.id] = row.firstSeen;
    });

    // Alert on every new row that appears in the feed, except the data-quality
    // "Flagged" notes, which are diagnostics rather than events.
    var alertable = fresh.filter(function (row) {
      return row.category !== 'irregularity';
    });
    var riskNow = fresh.filter(function (row) { return row.inProgress && row.runsAtRisk > 0; });
    if (alertable.length) {
      chime();
      lastAlert = { at: Date.now(), count: alertable.length, label: alertSummary(alertable) };
      if (riskNow.length) {
        notify('Runs at risk', riskNow.map(function (r) {
          return r.awayAbbr + ' @ ' + r.homeAbbr + ' — ' + r.runsAtRisk + ' run(s) at risk';
        }).join('\n'));
      }
    }

    // The official-scoring record lives in its own log, written on every scan
    // so a pending ruling that later resolves is updated in place and a
    // scoring change is kept even if the alert feed is filtered or cleared.
    writeScoringLog(collected);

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
    var fastest = fastestFeedMs();
    setStatus('Updated ' + new Date().toLocaleTimeString() + ' · Scanned ' +
      scanned + '/' + result.scannable.length + ' game(s)' +
      (Number.isFinite(fastest) ? ' · newest feed response ' + fastest + ' ms' : '') +
      (MBLAPI_QUIET_TAIL()));
  }

  /** Short human summary of what just triggered the alert. */
  function alertSummary(rows) {
    var byCategory = {};
    rows.forEach(function (row) {
      var key = row.category === 'scoring_change' ? 'scoring change'
        : row.category === 'os_pending' ? 'official scorer pending'
          : row.category === 'abs' ? 'ABS challenge'
            : row.category === 'boundary' ? 'boundary call'
              : 'review';
      byCategory[key] = (byCategory[key] || 0) + 1;
    });
    return Object.keys(byCategory).map(function (k) {
      return byCategory[k] + ' ' + k + (byCategory[k] === 1 ? '' : 's');
    }).join(' · ');
  }

  /** ms between a feed's request start and its response, for the live games. */
  function fastestFeedMs() {
    var recent = feedLatency.filter(function (t) { return Date.now() - t.at < 60000; });
    if (!recent.length) return NaN;
    return Math.min.apply(null, recent.map(function (t) { return t.ms; }));
  }

  /**
   * Mirror official-scoring rows (pending rulings + scoring changes) into the
   * separate persistent scoring log. Never throws into the alert path: a
   * storage quota error must not stop the feed from rendering.
   */
  function writeScoringLog(rows) {
    try {
      var scoringRows = rows.filter(function (row) {
        return row && row.category === 'scoring_change';
      });
      if (!scoringRows.length) return;
      ScoringLog.record(currentDate, scoringRows);
      var badge = document.getElementById('scoring-log-count');
      if (badge) {
        var stored = ScoringLog.readLocal(currentDate);
        badge.textContent = stored && stored.rows ? String(stored.rows.length) : '';
      }
    } catch (err) {
      console.warn('ReplayFeed: scoring log write failed', err);
    }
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

  /**
   * The "last alert" status is its own line, deliberately outside #feed-stats:
   * that region is read as stat boxes (label + number), and a sentence there
   * would be misread as a count.
   */
  function renderAlertStatus() {
    var el = document.getElementById('alert-status');
    if (!el) return;
    if (!lastAlert.at) {
      el.innerHTML = '';
      return;
    }
    el.innerHTML = '<div class="alert-health" role="status">🔔 Last alert ' +
      UI.esc(FeedOrder.agoText(new Date(lastAlert.at).toISOString())) +
      ' — ' + UI.esc(lastAlert.label) +
      (AlertSound.isEnabled() ? '' : ' · sound is off') + '</div>';
  }

  function renderAll() {
    renderStats();
    renderAlertStatus();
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
    if (lastAlert.at) {
    }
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
    var active = FeedOrder.sortRows(allEntries().filter(function (e) { return e.inProgress; }));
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
          (FeedOrder.eventTime(e).iso
            ? ' · 🕒 ' + UI.esc(FeedOrder.clockText(FeedOrder.eventTime(e).iso)) : '') +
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
    var atRisk = FeedOrder.sortRows(allEntries().filter(function (e) {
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
   * The tracker shows official values only.
   *
   * No payload fields, codes, ids or review internals are printed here ("code
   * MC", "challengeTeamId 140", "inProgress false" were noise, not information),
   * and the explanation of a missing before-score is never a tracker row — the
   * row simply reads "not observed" and any longer note stays out of the card.
   */
  function trackerHtml(e) {
    if (e.category === 'scoring_change') {
      return '<div class="tracker">' +
        '<div class="tracker-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc((e.from && e.from.event) || '—') + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc((e.to && e.to.event) || '—') + '</span></div>' +
        '<div class="tracker-row"><span class="stat-lbl">Score after play</span><span>' +
          UI.esc(fmtScore(e.scoreActual)) + '</span></div>' +
        '</div>';
    }
    if (e.category === 'irregularity') {
      return '<div class="tracker"><div class="tracker-row">' + UI.esc(e.detail || '') + '</div></div>';
    }
    var rows = [];
    if (Reviews.hasScore(e.scoreBefore)) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Before review</span><span>' +
        UI.esc(fmtScore(e.scoreBefore)) + '</span></div>');
    } else {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Before review</span>' +
        '<span class="muted">not observed</span></div>');
    }
    if (e.possibleAfter) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span><span>' +
        UI.esc(fmtScore(e.possibleAfter)) + ' <span class="muted">(if the reviewed run(s) come off)</span></span></div>');
    } else if (e.runsAtRisk) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Possible after</span>' +
        '<span class="muted">score impact pending</span></div>');
    }
    if (Reviews.hasScore(e.scoreActual)) {
      rows.push('<div class="tracker-row"><span class="stat-lbl">Actual after</span><span>' +
        UI.esc(fmtScore(e.scoreActual)) + ' <span class="muted">(official score after the reviewed play)</span></span></div>');
    }
    return '<div class="tracker">' + rows.join('') + '</div>';
  }

  /**
   * "When" line: the event's own payload time, to the second, with how long
   * ago it happened. It is the event time, not the time this page fetched it.
   */
  function whenHtml(e) {
    var t = FeedOrder.eventTime(e);
    if (!t.iso) return '';
    var label = FeedOrder.clockText(t.iso) + ' · ' + FeedOrder.agoText(t.iso);
    var prefix = t.basis === 'official' ? '' : 'reported ';
    return '<span class="when' + (t.basis === 'official' ? '' : ' when-soft') + '" title="' +
      UI.esc(t.basis === 'official'
        ? 'Official MLB payload time of this play (' + t.iso + ')'
        : 'Instant the feed learned of this change; the payload carries no separate event time') +
      '">🕒 ' + UI.esc(prefix + label) + '</span>';
  }

  function entryHtml(e) {
    var bits = [];
    if (e.challengerAbbr) {
      bits.push(e.challengerAbbr + ' ' + (e.category === 'abs' ? 'ABS challenge' : 'challenge'));
    }
    if (e.pitchNumber) bits.push('pitch ' + e.pitchNumber + (e.pitchCountBefore ? ' (' + e.pitchCountBefore + ' before)' : ''));
    if (e.countAfter) bits.push('count after ' + e.countAfter.balls + '-' + e.countAfter.strikes);
    if (e.batter && e.batter.name) bits.push(e.batter.name + ' vs ' + (e.pitcher && e.pitcher.name ? e.pitcher.name : ''));

    return '<article class="feed-card' + (e.runsAtRisk > 0 ? ' risk' : '') +
      (e.category === 'irregularity' ? ' flagged' : '') + '">' +
      '<div class="feed-card-head">' +
        '<div><strong>' + (e.awayAbbr && e.homeAbbr
          ? UI.esc(e.awayAbbr) + ' @ ' + UI.esc(e.homeAbbr)
          : 'Game ' + UI.esc(e.gamePk === undefined || e.gamePk === null ? '?' : e.gamePk)) + '</strong>' +
          '<span class="muted"> · ' + UI.esc(UI.inningLabel(e.inning, e.halfInning)) + ' · ' +
          UI.esc(e.label || '') + '</span>' + whenHtml(e) + '</div>' +
        '<div>' + (e.runsAtRisk > 0
          ? '<span class="pill pill-risk">⚠️ ' + e.runsAtRisk + ' run(s) at risk</span> ' : '') +
          '<span class="pill ' + (e.inProgress ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(e.outcome || e.label || '') + '</span></div>' +
      '</div>' +
      '<div>' + UI.esc(e.description || e.reason || '') + '</div>' +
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
    // One ordering rule, newest event first (assets/js/feed-order.js).
    var rows = FeedOrder.sortRows(allEntries().filter(matchesTab));
    // The signature is scoped to the tab: an empty tab renders its own state and
    // must still update the guard, otherwise switching back to a populated tab
    // would be skipped and the empty state would stay on screen.
    if (!rows.length) {
      if (lastFeedSignature === currentTab + '::') return;
      lastFeedSignature = currentTab + '::';
      el.innerHTML = '<div class="empty-state">No matching review events for this date/filter.</div>';
      return;
    }
    var signature = currentTab + '::' + rows.map(function (r) {
      return r.id + '|' + (r.outcome || '') + '|' + (r.inProgress ? 1 : 0) + '|' + (r.runsAtRisk || 0);
    }).join(';');
    if (signature === lastFeedSignature) return; // nothing moved: leave the DOM (and the scroll) alone
    lastFeedSignature = signature;
    // Rows are inserted, never re-sorted in place, so an open card stays put
    // unless its own event changed. When the reader is still near the top of
    // the list a new row must not push the page down, so the scroll offset is
    // restored; further down the page the reader's position is left alone.
    var nearTop = window.pageYOffset < 240;
    var scrollY = window.pageYOffset;
    el.innerHTML = rows.map(entryHtml).join('');
    if (nearTop && window.pageYOffset !== scrollY) window.scrollTo(0, scrollY);
  }

  var lastFeedSignature = '';

  /* ------------------------------------------------------------ date nav */

  function goToDate(next) {
    currentDate = next;
    lastSchedule = { at: 0, date: '', games: [] };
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
    // Diagnostics hook used by tests/verifiers when a render assertion fails.
    _debug: function () {
      return {
        tab: currentTab,
        categories: (log.entries || []).map(function (e) { return e.category; }),
        irregularities: Object.keys(log.irregularities || {}),
        rendered: document.querySelectorAll('#feed-list .feed-card').length,
        lastSignature: lastFeedSignature,
        scanHealth: scanHealth,
      };
    },
    prevDay: prevDay,
    nextDay: nextDay,
    today: today,
    pickDate: pickDate,
    chime: chime,
  };
  document.addEventListener('DOMContentLoaded', init);
})(window);
