/* ============================================================================
 * reviews.js — challenge / replay-review parser, official-scorer pending
 * rulings, scoring-change tracker, live before/after official game-state
 * snapshots, canonical chronological comparator, and official challenge
 * counters.
 *
 * Shapes used here were verified against the live StatsAPI on 2026-12-07:
 *   - review events            liveData.plays.allPlays[].reviewDetails
 *                              and .playEvents[].reviewDetails
 *   - event timestamps         playEvents[].{startTime,endTime},
 *                              about.{startTime,endTime}, metaData.timeStamp
 *   - per-team manager counters gameData.review.{away,home}.{used,remaining}
 *   - per-team ABS counters     gameData.absChallenges.{away,home}
 *                               .{usedSuccessful,usedFailed,remaining}
 *   - review status codes       GET /api/v1/gameStatus  (M* manager,
 *                              N* umpire, MJ/NJ player/umpire ABS "Pitch Result",
 *                              IH "Instant Replay")
 *   - pending scoring codes     GET /api/v1/eventTypes
 *                              (os_ruling_pending_primary, os_ruling_pending_prior)
 * See docs/verification-report.md for the request URLs and the raw evidence.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var STATUS_MAP = null; // code -> { detailedState, reason, abstractGameState }

  /** Build a lookup from the official /gameStatus registry. */
  function buildStatusMap(registry) {
    var map = {};
    (Array.isArray(registry) ? registry : []).forEach(function (row) {
      if (!row || !row.statusCode) return;
      map[row.statusCode] = {
        detailedState: row.detailedState || '',
        reason: row.reason || '',
        abstractGameState: row.abstractGameState || '',
      };
    });
    STATUS_MAP = map;
    return map;
  }

  function statusMap() {
    return STATUS_MAP;
  }

  function statusInfo(code) {
    if (!code) return null;
    return (STATUS_MAP && STATUS_MAP[code]) || null;
  }

  /**
   * Is this official statusCode a challenge/review state? Reads the registry's
   * own codes rather than matching the words "challenge"/"review", because the
   * official detailedState of a crew-chief review is "Instant Replay" (IH).
   */
  function isReviewStatus(code) {
    if (!code) return false;
    if (code === 'IH') return true;
    if (code === 'MJ' || code === 'NJ') return true;
    if (/^M[A-Z0-9]$/.test(code)) return true;
    if (/^N[A-Z0-9]$/.test(code)) return true;
    return false;
  }

  /**
   * Category of a status code, using the registry's own labels:
   *   MJ / NJ  -> ABS pitch challenge (Player / Umpire Challenge: Pitch Result)
   *   M*       -> Manager challenge
   *   N*       -> Umpire / crew-chief review
   *   IH       -> Instant replay
   */
  function categoryFromStatus(code) {
    if (code === 'MJ' || code === 'NJ') return { category: 'abs', label: 'ABS Challenge' };
    if (/^M[A-Z0-9]$/.test(code || '')) return { category: 'challenge', label: 'Manager Challenge' };
    if (/^N[A-Z0-9]$/.test(code || '')) {
      return { category: 'review', label: 'Umpire / Crew Chief Review' };
    }
    if (code === 'IH') return { category: 'review', label: 'Instant Replay Review' };
    return { category: 'review', label: 'Replay Review' };
  }

  /**
   * Classify a review from its reviewDetails. `reviewType` carries the same
   * codes as the game-status registry (MJ, MA, MF, NH, ...), so the registry is
   * the primary source; text matching is only a last resort.
   */
  function classifyReview(reviewDetails) {
    var rd = reviewDetails || {};
    var code = rd.reviewType || rd.reviewTypeCode || '';
    if (code) {
      var byCode = categoryFromStatus(code);
      // Boundary calls are umpire reviews whose registry reason is a home-run /
      // stadium-boundary check; surface them separately on the feed.
      var info = statusInfo(code);
      var reason = (rd.reason || (info && info.reason) || '').toLowerCase();
      var detailed = ((info && info.detailedState) || '').toLowerCase();
      var boundary = /home run|stadium boundary|fair\/foul/.test(reason) ||
        /home run|stadium boundary|fair\/foul/.test(detailed);
      if (boundary && byCode.category !== 'abs' && byCode.category !== 'challenge') {
        return { category: 'boundary', label: 'Boundary Call', code: code };
      }
      return { category: byCode.category, label: byCode.label, code: code };
    }
    return { category: 'review', label: 'Replay Review', code: '' };
  }

  function outcomeText(rd) {
    var r = rd || {};
    if (r.inProgress === true) return 'Under Review';
    if (r.isOverturned === true) return 'Overturned';
    if (r.isOverturned === false) return 'Call Stands / Confirmed';
    return r.inProgress === false ? 'Resolved' : 'Unknown';
  }

  /* ------------------------------------------------- timestamps & sorting */

  function parseTimecodeIso(tc) {
    if (global.MLBAPI && typeof global.MLBAPI.parseTimecodeToIso === 'function') {
      return global.MLBAPI.parseTimecodeToIso(tc);
    }
    var m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(String(tc || '').trim());
    if (!m) return '';
    return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + 'Z';
  }

  function feedTimeStampIso(feed) {
    var tc = feed && feed.metaData && feed.metaData.timeStamp;
    return tc ? parseTimecodeIso(tc) : '';
  }

  function gameDateTimeIso(gameData) {
    if (!gameData) return '';
    return (gameData.datetime && gameData.datetime.dateTime) || gameData.gameDate || '';
  }

  function parseIsoMs(isoStr) {
    if (!isoStr) return -Infinity;
    var ms = Date.parse(String(isoStr));
    return Number.isFinite(ms) ? ms : -Infinity;
  }

  /**
   * Locate the decisive playEvent inside a plate appearance for play-scoped
   * event timing (prefers the last pitch with an official timestamp, else the
   * last event with an official timestamp). A pitch's `startTime` does not
   * shift across subsequent live polls, keeping sort order deterministic.
   */
  function decisivePlayEvent(play) {
    var events = Array.isArray(play && play.playEvents) ? play.playEvents : [];
    var lastPitch = null;
    var lastTimed = null;
    for (var i = 0; i < events.length; i += 1) {
      var ev = events[i];
      if (!ev) continue;
      if (ev.startTime || ev.endTime) {
        lastTimed = ev;
        if (ev.isPitch === true || typeof ev.pitchNumber === 'number') lastPitch = ev;
      }
    }
    return lastPitch || lastTimed;
  }

  function findPlayEvent(play, playIndex) {
    var events = Array.isArray(play && play.playEvents) ? play.playEvents : [];
    if (playIndex === null || playIndex === undefined) return { ev: null, pos: -1 };
    for (var i = 0; i < events.length; i += 1) {
      if (events[i] && events[i].index === playIndex) return { ev: events[i], pos: i };
    }
    if (playIndex >= 0 && playIndex < events.length && events[playIndex]) {
      return { ev: events[playIndex], pos: playIndex };
    }
    return { ev: null, pos: -1 };
  }

  function playPitchCount(play) {
    var events = Array.isArray(play && play.playEvents) ? play.playEvents : [];
    var count = 0;
    var maxNum = 0;
    for (var i = 0; i < events.length; i += 1) {
      var ev = events[i];
      if (!ev) continue;
      if (typeof ev.pitchNumber === 'number' && ev.pitchNumber > maxNum) maxNum = ev.pitchNumber;
      if (ev.isPitch === true) count += 1;
    }
    return maxNum || count || null;
  }

  /** Official timestamp of when a play occurred (never retrieval time). */
  function resolvePlayTimestamp(play, gameData) {
    var about = (play && play.about) || {};
    var decisive = decisivePlayEvent(play);
    if (decisive && (decisive.startTime || decisive.endTime)) {
      return {
        eventTime: decisive.startTime || decisive.endTime,
        endTime: about.endTime || play.playEndTime || decisive.endTime || '',
        anchor: decisive.startTime || decisive.endTime,
        source: 'playEvent',
      };
    }
    if (about.endTime || about.startTime || (play && play.playEndTime)) {
      // Fixtures and plays without per-pitch timestamps use the play clock.
      var t = about.startTime && about.isComplete === false
        ? about.startTime
        : (about.endTime || (play && play.playEndTime) || about.startTime);
      return {
        eventTime: t,
        endTime: about.endTime || (play && play.playEndTime) || '',
        anchor: about.startTime || t,
        source: 'play',
      };
    }
    var gdTime = gameDateTimeIso(gameData);
    return {
      eventTime: gdTime,
      endTime: '',
      anchor: '',
      source: gdTime ? 'game' : 'none',
    };
  }

  /**
   * Canonical sort key in epoch ms for an entry. Uses the immutable official
   * event anchor timestamp when present so live updates never cause rows to
   * jump up and down across polls.
   */
  function entrySortMs(row) {
    if (!row) return -Infinity;
    var iso = row.anchorTimestamp || row.eventTimestamp || row.timestamp || '';
    return parseIsoMs(iso);
  }

  function halfRank(half) {
    var h = String(half || '').toLowerCase();
    if (h === 'bottom' || h === 'bot') return 1;
    if (h === 'top') return 0;
    return -1;
  }

  function numOrNegInf(v) {
    return typeof v === 'number' && Number.isFinite(v) ? v : -Infinity;
  }

  /**
   * Total, deterministic descending chronological comparator (most recent
   * official event at top). Guarantees zero position swapping across polls
   * even when two events share an identical timestamp or lack one.
   */
  function compareEntries(a, b) {
    if (a === b) return 0;
    if (!a) return 1;
    if (!b) return -1;

    var ta = entrySortMs(a);
    var tb = entrySortMs(b);
    if (tb !== ta) return tb > ta ? 1 : -1;

    var ia = numOrNegInf(a.inning);
    var ib = numOrNegInf(b.inning);
    if (ib !== ia) return ib > ia ? 1 : -1;

    var ha = halfRank(a.halfInning);
    var hb = halfRank(b.halfInning);
    if (hb !== ha) return hb - ha;

    var aba = numOrNegInf(a.atBatIndex);
    var abb = numOrNegInf(b.atBatIndex);
    if (abb !== aba) return abb > aba ? 1 : -1;

    // Whole-play reviews rank above individual pitch challenges in the same PA.
    var sa = a.reviewScope === 'play' ? 1 : 0;
    var sb = b.reviewScope === 'play' ? 1 : 0;
    if (sb !== sa) return sb - sa;

    var pa = numOrNegInf(typeof a.playIndex === 'number' ? a.playIndex : a.pitchNumber);
    var pb = numOrNegInf(typeof b.playIndex === 'number' ? b.playIndex : b.pitchNumber);
    if (pb !== pa) return pb > pa ? 1 : -1;

    var ga = numOrNegInf(a.gamePk);
    var gb = numOrNegInf(b.gamePk);
    if (gb !== ga) return gb > ga ? 1 : -1;

    var ida = String(a.id || '');
    var idb = String(b.id || '');
    if (ida < idb) return -1;
    if (ida > idb) return 1;
    return 0;
  }

  /* --------------------------------------------------------------- counters */

  function counterSnapshot(feed) {
    var gd = (feed && feed.gameData) || {};
    var review = gd.review || {};
    var abs = gd.absChallenges || {};
    function teamSrc(obj, side) {
      var t = obj && obj[side];
      if (!t || typeof t !== 'object') return null;
      var out = {};
      if (typeof t.used === 'number') out.used = t.used;
      if (typeof t.remaining === 'number') out.remaining = t.remaining;
      if (typeof t.usedSuccessful === 'number') out.usedSuccessful = t.usedSuccessful;
      if (typeof t.usedFailed === 'number') out.usedFailed = t.usedFailed;
      if (typeof t.total === 'number') out.total = t.total;
      return Object.keys(out).length ? out : null;
    }
    var snap = {
      mgr: { away: teamSrc(review, 'away'), home: teamSrc(review, 'home') },
      abs: { away: teamSrc(abs, 'away'), home: teamSrc(abs, 'home') },
    };
    snap.available = !!(snap.mgr.away || snap.mgr.home || snap.abs.away || snap.abs.home);
    return snap;
  }

  /**
   * Human-readable counter line for one row, read as-is from the official
   * payload. Never counts feed events, never zero-fills a missing counter.
   */
  function counterLine(snapshot, side, abbr, kind) {
    if (!snapshot || !snapshot.available || !side) return '';
    var name = abbr || (side === 'away' ? 'Away' : 'Home');
    if (kind === 'abs') {
      var a = snapshot.abs && snapshot.abs[side];
      if (!a || typeof a.remaining !== 'number') return '';
      var bits = [];
      if (typeof a.usedSuccessful === 'number') bits.push(a.usedSuccessful + ' successful');
      if (typeof a.usedFailed === 'number') bits.push(a.usedFailed + ' failed');
      return name + ': ' + a.remaining + ' ABS challenge' + (a.remaining === 1 ? '' : 's') + ' left now' +
        (bits.length ? ' (' + bits.join(' · ') + ')' : '');
    }
    var m = snapshot.mgr && snapshot.mgr[side];
    if (!m || typeof m.remaining !== 'number') return '';
    return name + ': ' + m.remaining + ' manager challenge' + (m.remaining === 1 ? '' : 's') + ' left now' +
      (typeof m.used === 'number' ? ' (' + m.used + ' used)' : '');
  }

  function countersSummary(snapshot, awayAbbr, homeAbbr) {
    if (!snapshot || !snapshot.available) return '';
    function side(s, abbr) {
      var bits = [];
      var m = snapshot.mgr && snapshot.mgr[s];
      var a = snapshot.abs && snapshot.abs[s];
      if (m && typeof m.remaining === 'number') bits.push(m.remaining + ' MGR');
      if (a && typeof a.remaining === 'number') bits.push(a.remaining + ' ABS');
      return bits.length ? (abbr || (s === 'away' ? 'Away' : 'Home')) + ' ' + bits.join(' · ') : '';
    }
    var left = side('away', awayAbbr);
    var right = side('home', homeAbbr);
    if (!left && !right) return '';
    return 'Challenges left: ' + (left || '—') + ' — ' + (right || '—');
  }

  /* --------------------------------------------------- official state helpers */

  function runnerName(obj) {
    return (obj && typeof obj === 'object' && obj.fullName) ? String(obj.fullName) : '';
  }

  function runnersFromMatchup(matchup) {
    if (!matchup || typeof matchup !== 'object') return null;
    var hasKey = 'postOnFirst' in matchup || 'postOnSecond' in matchup || 'postOnThird' in matchup;
    var first = runnerName(matchup.postOnFirst);
    var second = runnerName(matchup.postOnSecond);
    var third = runnerName(matchup.postOnThird);
    if (!hasKey && !first && !second && !third) return null;
    return { first: first || null, second: second || null, third: third || null };
  }

  function runnersFromLinescore(ls) {
    var off = ls && ls.offense;
    if (!off || typeof off !== 'object') return null;
    return {
      first: runnerName(off.first) || null,
      second: runnerName(off.second) || null,
      third: runnerName(off.third) || null,
    };
  }

  function runnersBeforePlay(plays, playIdx, about) {
    if (playIdx > 0) {
      var prev = plays[playIdx - 1];
      var pAbout = (prev && prev.about) || {};
      var pOuts = prev && prev.count && typeof prev.count.outs === 'number' ? prev.count.outs : null;
      if (pAbout.inning === about.inning && pAbout.halfInning === about.halfInning &&
        (pOuts === null || pOuts < 3)) {
        return runnersFromMatchup(prev.matchup);
      }
    }
    // Start of a regulation half-inning starts empty; extra innings may start
    // with an automatic runner on 2nd so never guess when absent.
    if (typeof about.inning === 'number' && about.inning <= 9) {
      return { first: null, second: null, third: null };
    }
    return null;
  }

  function outsBeforePlay(plays, playIdx, about) {
    if (playIdx <= 0) return 0;
    var prev = plays[playIdx - 1];
    var pAbout = (prev && prev.about) || {};
    if (pAbout.inning === about.inning && pAbout.halfInning === about.halfInning) {
      return (prev && prev.count && typeof prev.count.outs === 'number') ? prev.count.outs : null;
    }
    return 0;
  }

  function formatRunnersShort(runners) {
    if (!runners || typeof runners !== 'object') return '';
    var parts = [];
    if (runners.first) parts.push('1B: ' + runners.first);
    if (runners.second) parts.push('2B: ' + runners.second);
    if (runners.third) parts.push('3B: ' + runners.third);
    return parts.length ? parts.join(', ') : 'Bases empty';
  }

  /**
   * Capture a live game's current official state down to the second directly
   * from `/feed/live`. Any field absent in the payload remains null/empty.
   */
  function extractGameState(feed) {
    if (!feed || !feed.gameData) return null;
    var gd = feed.gameData || {};
    var status = gd.status || {};
    var ls = (feed.liveData && feed.liveData.linescore) || {};
    var plays = (feed.liveData && feed.liveData.plays && feed.liveData.plays.allPlays) || [];
    var cur = (feed.liveData && feed.liveData.plays && feed.liveData.plays.currentPlay) ||
      (plays.length ? plays[plays.length - 1] : null);
    var curAbout = (cur && cur.about) || {};
    var curResult = (cur && cur.result) || {};
    var curCount = (cur && cur.count) || {};
    var timing = cur ? resolvePlayTimestamp(cur, gd) : { eventTime: '' };
    var feedIso = feedTimeStampIso(feed);
    var awayRuns = (ls.teams && ls.teams.away && typeof ls.teams.away.runs === 'number')
      ? ls.teams.away.runs
      : (typeof curResult.awayScore === 'number' ? curResult.awayScore : null);
    var homeRuns = (ls.teams && ls.teams.home && typeof ls.teams.home.runs === 'number')
      ? ls.teams.home.runs
      : (typeof curResult.homeScore === 'number' ? curResult.homeScore : null);
    return {
      gamePk: (gd.game && gd.game.pk) || feed.gamePk || null,
      awayAbbr: teamAbbr(gd, 'away'),
      homeAbbr: teamAbbr(gd, 'home'),
      abstractState: status.abstractGameState || '',
      statusCode: status.statusCode || '',
      detailedState: status.detailedState || '',
      reason: status.reason || '',
      isReview: isReviewStatus(status.statusCode),
      inning: typeof ls.currentInning === 'number' ? ls.currentInning
        : (typeof curAbout.inning === 'number' ? curAbout.inning : null),
      inningOrdinal: ls.currentInningOrdinal || '',
      halfInning: ls.inningHalf || curAbout.halfInning || '',
      inningState: ls.inningState || '',
      score: { away: awayRuns, home: homeRuns },
      count: {
        balls: typeof ls.balls === 'number' ? ls.balls
          : (typeof curCount.balls === 'number' ? curCount.balls : null),
        strikes: typeof ls.strikes === 'number' ? ls.strikes
          : (typeof curCount.strikes === 'number' ? curCount.strikes : null),
      },
      outs: typeof ls.outs === 'number' ? ls.outs
        : (typeof curCount.outs === 'number' ? curCount.outs : null),
      pitchCount: cur ? playPitchCount(cur) : null,
      batter: (cur && cur.matchup && cur.matchup.batter && cur.matchup.batter.fullName) || '',
      pitcher: (cur && cur.matchup && cur.matchup.pitcher && cur.matchup.pitcher.fullName) || '',
      runners: runnersFromLinescore(ls) || (cur ? runnersFromMatchup(cur.matchup) : null),
      event: curResult.event || '',
      description: curResult.description || '',
      atBatIndex: typeof curAbout.atBatIndex === 'number' ? curAbout.atBatIndex : null,
      eventTimestamp: timing.eventTime || feedIso || '',
      feedTimeStamp: feedIso,
      capturedAt: new Date().toISOString(),
    };
  }

  /* ------------------------------------------------------------ review rows */

  function teamSideOf(teamId, gameData) {
    var teams = (gameData && gameData.teams) || {};
    var away = (teams.away && teams.away.id) || null;
    var home = (teams.home && teams.home.id) || null;
    if (teamId && teamId === away) return 'away';
    if (teamId && teamId === home) return 'home';
    return null;
  }

  function teamAbbr(gameData, side) {
    var teams = (gameData && gameData.teams) || {};
    var t = teams[side] || {};
    return t.abbreviation || (side === 'away' ? 'AWY' : 'HOM');
  }

  /** Runs credited to the reviewed event itself (details.playIndex matches). */
  function scoringRunnersFor(play, playIndex) {
    var runners = Array.isArray(play && play.runners) ? play.runners : [];
    return runners.filter(function (r) {
      var d = (r && r.details) || {};
      if (d.isScoringEvent !== true) return false;
      if (playIndex === null || playIndex === undefined) return true;
      return d.playIndex === playIndex;
    }).map(function (r) {
      var d = r.details || {};
      return {
        name: (d.runner && d.runner.fullName) || '',
        playIndex: d.playIndex,
        rbi: d.rbi === true,
        earned: typeof d.earned === 'boolean' ? d.earned : null,
      };
    });
  }

  function scoreFromResult(play) {
    var res = (play && play.result) || {};
    return {
      away: typeof res.awayScore === 'number' ? res.awayScore : null,
      home: typeof res.homeScore === 'number' ? res.homeScore : null,
    };
  }

  function scoreBeforePlay(prevPlay) {
    if (!prevPlay) return { away: 0, home: 0 };
    var s = scoreFromResult(prevPlay);
    return { away: s.away === null ? 0 : s.away, home: s.home === null ? 0 : s.home };
  }

  function challengerInfo(rd, description, gameData, awayAbbr, homeAbbr) {
    var teamId = rd && (rd.challengeTeamId || rd.challengingTeamId);
    var side = teamSideOf(teamId, gameData);
    var desc = String(description || '');
    var role = null;
    if (/manager challenge|challenged \(/i.test(desc)) role = 'manager';
    if (/pitch result/i.test(desc)) role = 'abs';
    if (side) {
      return { side: side, abbr: side === 'away' ? awayAbbr : homeAbbr, role: role };
    }
    // Fall back to the team nickname named in the official description
    // ("Reds challenged (play at 1st) ..."), never to a guess.
    var teams = (gameData && gameData.teams) || {};
    var found = null;
    ['away', 'home'].forEach(function (s) {
      var t = teams[s] || {};
      var names = [t.teamName, t.clubName, t.shortName, t.name].filter(Boolean);
      names.forEach(function (n) {
        if (!found && desc.toLowerCase().indexOf(String(n).toLowerCase()) === 0) {
          found = { side: s, abbr: s === 'away' ? awayAbbr : homeAbbr, role: role };
        }
      });
    });
    return found || { side: null, abbr: '', role: role };
  }

  /**
   * Where StatsAPI actually puts review data (verified 2026-12-07):
   *   play.reviewDetails               — review of the whole play (manager challenge)
   *   play.playEvents[i].reviewDetails — review of one pitch (ABS "Pitch Result")
   * `playEvents[i].details.reviewDetails` is also read defensively in case the
   * payload ever moves it, and duplicates are collapsed.
   */
  function collectReviewDetails(play) {
    var found = [];
    var seen = {};
    function push(rd, scope, playIndex, source) {
      if (!rd || typeof rd !== 'object') return;
      var key = (rd.reviewType || '') + '|' + scope + '|' + playIndex + '|' +
        (rd.inProgress === true ? 'in' : 'done');
      if (seen[key]) return;
      seen[key] = true;
      found.push({ rd: rd, scope: scope, playIndex: playIndex, source: source });
    }
    if (play && play.reviewDetails) push(play.reviewDetails, 'play', null, 'play');
    var events = Array.isArray(play && play.playEvents) ? play.playEvents : [];
    events.forEach(function (ev) {
      if (!ev) return;
      var idx = typeof ev.index === 'number' ? ev.index
        : (ev.details && typeof ev.details.playIndex === 'number' ? ev.details.playIndex : null);
      if (ev.reviewDetails) push(ev.reviewDetails, 'event', idx, 'event');
      if (ev.details && ev.details.reviewDetails) {
        push(ev.details.reviewDetails, 'event', idx, 'event.details');
      }
    });
    return found;
  }

  /**
   * Parse every review/challenge in one game feed.
   * `feed` is the /feed/live payload.
   * Optional `prevSnapshot` (from `snapshotPlays`) attaches verbatim pre-ruling
   * official wording/state when captured live before the overturn overwrote it.
   */
  function extractGameReviews(feed, prevSnapshot) {
    if (!feed || !feed.liveData || !feed.liveData.plays) return [];
    var plays = feed.liveData.plays.allPlays || [];
    var gameData = feed.gameData || {};
    var ls = feed.liveData.linescore || {};
    var awayAbbr = teamAbbr(gameData, 'away');
    var homeAbbr = teamAbbr(gameData, 'home');
    var gamePk = (gameData.game && gameData.game.pk) || (feed.gamePk || null);
    var counters = counterSnapshot(feed);
    var feedIso = feedTimeStampIso(feed);
    var statusObj = gameData.status || {};
    var isGameLive = statusObj.abstractGameState === 'Live';
    var items = [];

    plays.forEach(function (play, playIdx) {
      var about = play.about || {};
      var result = play.result || {};
      var details = collectReviewDetails(play);
      if (!details.length) return;
      var prev = playIdx > 0 ? plays[playIdx - 1] : null;
      var before = scoreBeforePlay(prev);
      var after = scoreFromResult(play);
      var half = about.halfInning || '';
      var battingSide = String(half).toLowerCase() === 'top' ? 'away' : 'home';
      var atBatKey = String(about.atBatIndex === undefined ? playIdx : about.atBatIndex);
      var prevPlaySnap = prevSnapshot && prevSnapshot.plays ? prevSnapshot.plays[atBatKey] : null;
      var playTiming = resolvePlayTimestamp(play, gameData);
      var paPitchTotal = playPitchCount(play);
      var pOutsBefore = outsBeforePlay(plays, playIdx, about);
      var pOutsAfter = (play.count && typeof play.count.outs === 'number') ? play.count.outs : null;
      var rBefore = runnersBeforePlay(plays, playIdx, about);
      var rAfter = runnersFromMatchup(play.matchup) ||
        (isGameLive && playIdx === plays.length - 1 ? runnersFromLinescore(ls) : null);

      details.forEach(function (d) {
        var rd = d.rd;
        var cls = classifyReview(rd);
        var scoring = d.scope === 'play'
          ? scoringRunnersFor(play, null)
          : (d.playIndex === null ? [] : scoringRunnersFor(play, d.playIndex));
        var inProgress = rd.inProgress === true;
        var overturn = rd.isOverturned === true;
        var reason = rd.reason || '';
        if (!reason) {
          var info = statusInfo(cls.code);
          reason = (info && info.reason) || '';
        }
        if (!reason) reason = result.description || '';

        var challenger = challengerInfo(rd, result.description, gameData, awayAbbr, homeAbbr);
        if (!challenger.role && challenger.side) {
          challenger.role = cls.category === 'abs'
            ? (challenger.side === battingSide ? 'batter side' : 'fielding side')
            : null;
        }

        var possible = null;
        if (inProgress && scoring.length && after.away !== null && after.home !== null) {
          possible = { away: after.away, home: after.home };
          if (battingSide === 'away') possible.away = after.away - scoring.length;
          else possible.home = after.home - scoring.length;
          possible.away = Math.max(0, possible.away);
          possible.home = Math.max(0, possible.home);
        }

        // Exact official event timestamp down to the second (pitch clock for
        // event-scoped reviews, decisive event / play clock for play-scoped).
        var evLookup = findPlayEvent(play, d.playIndex);
        var ev = evLookup.ev;
        var prevEv = evLookup.pos > 0 ? play.playEvents[evLookup.pos - 1] : null;
        var eventTime = playTiming.eventTime;
        var anchorTime = playTiming.anchor;
        var resolvedTime = !inProgress ? playTiming.endTime : '';
        var timeSource = playTiming.source;

        if (d.scope === 'event' && ev && (ev.startTime || ev.endTime)) {
          eventTime = ev.startTime || ev.endTime;
          anchorTime = ev.startTime || ev.endTime;
          resolvedTime = !inProgress && ev.endTime ? ev.endTime : '';
          timeSource = 'playEvent';
        }

        var evCountAfter = ev && ev.count
          ? { balls: ev.count.balls, strikes: ev.count.strikes }
          : (play.count && typeof play.count.balls === 'number'
            ? { balls: play.count.balls, strikes: play.count.strikes }
            : null);
        var evCountBefore = prevEv && prevEv.count
          ? { balls: prevEv.count.balls, strikes: prevEv.count.strikes }
          : null;
        var evOuts = ev && ev.count && typeof ev.count.outs === 'number'
          ? ev.count.outs
          : pOutsAfter;
        var evDesc = (ev && ev.details && ev.details.description) || '';
        var pitchNum = (ev && typeof ev.pitchNumber === 'number') ? ev.pitchNumber : null;

        var liveState = {
          score: { away: after.away, home: after.home },
          inning: about.inning === undefined ? null : about.inning,
          halfInning: half,
          outs: evOuts,
          count: evCountAfter,
          pitchCount: pitchNum || paPitchTotal,
          runners: d.scope === 'event' ? rBefore : rAfter,
          batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          event: result.event || '',
          eventType: result.eventType || '',
          description: d.scope === 'event' && evDesc ? evDesc : (result.description || ''),
          playDescription: result.description || '',
          gameStatus: statusObj.detailedState || '',
          gameStatusCode: statusObj.statusCode || '',
          timestamp: eventTime || feedIso || '',
          feedTimeStamp: feedIso,
        };

        // Attach verbatim live-captured beforeState when available from prior poll
        // or while the review is currently in progress.
        var beforeState = null;
        if (d.scope === 'event' && prevPlaySnap && prevPlaySnap.pitchEvents &&
          d.playIndex !== null && prevPlaySnap.pitchEvents[String(d.playIndex)]) {
          var prevPitch = prevPlaySnap.pitchEvents[String(d.playIndex)];
          if (!prevPitch.hasReview || prevPitch.reviewInProgress) {
            beforeState = {
              score: { away: prevPlaySnap.awayScore, home: prevPlaySnap.homeScore },
              inning: prevPlaySnap.inning,
              halfInning: prevPlaySnap.halfInning,
              outs: prevPitch.outs,
              count: (typeof prevPitch.balls === 'number' && typeof prevPitch.strikes === 'number')
                ? { balls: prevPitch.balls, strikes: prevPitch.strikes } : null,
              pitchCount: prevPitch.pitchNumber || prevPlaySnap.pitchCount,
              runners: prevPlaySnap.runnersBefore || null,
              batter: prevPlaySnap.batter || '',
              pitcher: prevPlaySnap.pitcher || '',
              event: prevPlaySnap.event || '',
              eventType: prevPitch.eventType || prevPlaySnap.eventType || '',
              description: prevPitch.description || '',
              gameStatus: prevSnapshot.detailedState || '',
              gameStatusCode: prevSnapshot.statusCode || '',
              timestamp: prevPitch.startTime || prevPlaySnap.eventTime || prevSnapshot.feedTimeStamp || '',
              feedTimeStamp: prevSnapshot.feedTimeStamp || '',
              observedLive: true,
            };
          }
        } else if (d.scope === 'play' && prevPlaySnap &&
          (!prevPlaySnap.hasReview || prevPlaySnap.reviewInProgress)) {
          beforeState = {
            score: { away: prevPlaySnap.awayScore, home: prevPlaySnap.homeScore },
            inning: prevPlaySnap.inning,
            halfInning: prevPlaySnap.halfInning,
            outs: prevPlaySnap.outs,
            count: (typeof prevPlaySnap.balls === 'number' && typeof prevPlaySnap.strikes === 'number')
              ? { balls: prevPlaySnap.balls, strikes: prevPlaySnap.strikes } : null,
            pitchCount: prevPlaySnap.pitchCount,
            runners: prevPlaySnap.runnersAfter || null,
            batter: prevPlaySnap.batter || '',
            pitcher: prevPlaySnap.pitcher || '',
            event: prevPlaySnap.event || '',
            eventType: prevPlaySnap.eventType || '',
            description: prevPlaySnap.description || '',
            gameStatus: prevSnapshot.detailedState || '',
            gameStatusCode: prevSnapshot.statusCode || '',
            timestamp: prevPlaySnap.eventTime || prevSnapshot.feedTimeStamp || '',
            feedTimeStamp: prevSnapshot.feedTimeStamp || '',
            observedLive: true,
          };
        } else if (inProgress && isGameLive) {
          beforeState = Object.assign({ observedLive: true }, liveState);
        }

        var entry = {
          id: String(gamePk) + ':' + atBatKey +
            ':' + (d.scope === 'play' ? 'play' : 'pitch' + d.playIndex) + ':' + (cls.code || 'x'),
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          awayId: (gameData.teams && gameData.teams.away && gameData.teams.away.id) || null,
          homeId: (gameData.teams && gameData.teams.home && gameData.teams.home.id) || null,
          inning: about.inning === undefined ? null : about.inning,
          halfInning: half,
          atBatIndex: about.atBatIndex === undefined ? playIdx : about.atBatIndex,
          playIndex: d.playIndex,
          batter: {
            id: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
            name: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          },
          pitcher: {
            id: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
            name: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          },
          reviewType: cls.code,
          reviewScope: d.scope,
          category: cls.category,
          label: cls.label,
          reason: reason,
          event: result.event || '',
          eventType: result.eventType || '',
          description: result.description || '',
          pitchDescription: evDesc,
          inProgress: inProgress,
          isOverturned: overturn,
          outcome: outcomeText(rd),
          battingSide: battingSide,
          runsAtRisk: inProgress ? scoring.length : 0,
          scoringRunners: scoring,
          scoreBefore: before,
          scoreActual: after,
          possibleAfter: possible,
          outsBefore: pOutsBefore,
          outsAfter: evOuts,
          pitchCount: pitchNum || paPitchTotal,
          runnersBefore: rBefore,
          runnersAfter: rAfter,
          challengerSide: challenger.side,
          challengerAbbr: challenger.abbr,
          challengerRole: challenger.role,
          counterLine: counterLine(counters, challenger.side,
            challenger.side === 'away' ? awayAbbr : homeAbbr,
            cls.category === 'abs' ? 'abs' : 'mgr'),
          countersSummary: countersSummary(counters, awayAbbr, homeAbbr),
          counters: counters,
          gameStatus: statusObj.detailedState || '',
          gameStatusCode: statusObj.statusCode || '',
          timestamp: eventTime,
          eventTimestamp: eventTime,
          anchorTimestamp: anchorTime,
          resolvedTimestamp: resolvedTime,
          timestampSource: timeSource,
          feedTimeStamp: feedIso,
          beforeState: beforeState,
          afterState: !inProgress ? liveState : null,
        };

        if (evCountBefore) entry.countBefore = evCountBefore;
        if (d.playIndex !== null && d.playIndex !== undefined && ev) {
          if (ev.count) entry.countAfter = { balls: ev.count.balls, strikes: ev.count.strikes };
          if (typeof ev.pitchNumber === 'number') {
            entry.pitchCountBefore = Math.max(0, ev.pitchNumber - 1);
            entry.pitchNumber = ev.pitchNumber;
          }
        } else if (play.count && typeof play.count.balls === 'number') {
          entry.countAfter = { balls: play.count.balls, strikes: play.count.strikes };
        }
        items.push(entry);
      });
    });

    items.sort(compareEntries);
    return items;
  }

  /* ------------------------------------------- official scorer pending ruling */

  var OS_PENDING_TYPES = {
    os_ruling_pending_primary: 'Official Scorer Ruling Pending',
    os_ruling_pending_prior: 'Official Scorer Ruling Pending',
  };

  function extractPendingRulings(feed) {
    if (!feed || !feed.liveData || !feed.liveData.plays) return [];
    var plays = feed.liveData.plays.allPlays || [];
    var gameData = feed.gameData || {};
    var awayAbbr = teamAbbr(gameData, 'away');
    var homeAbbr = teamAbbr(gameData, 'home');
    var gamePk = (gameData.game && gameData.game.pk) || feed.gamePk || null;
    var feedIso = feedTimeStampIso(feed);
    var statusObj = gameData.status || {};
    var out = [];
    plays.forEach(function (play, playIdx) {
      var about = play.about || {};
      var result = play.result || {};
      var abIdx = about.atBatIndex === undefined ? playIdx : about.atBatIndex;
      var events = Array.isArray(play.playEvents) ? play.playEvents : [];
      var matchedEvent = false;
      var playTiming = resolvePlayTimestamp(play, gameData);
      var paPitchTotal = playPitchCount(play);
      var rBefore = runnersBeforePlay(plays, playIdx, about);
      var rAfter = runnersFromMatchup(play.matchup);
      var pOuts = (play.count && typeof play.count.outs === 'number') ? play.count.outs : null;

      events.forEach(function (ev, evIdx) {
        var type = ev && ev.details ? ev.details.eventType : null;
        if (!type || !OS_PENDING_TYPES[type]) return;
        matchedEvent = true;
        var evTime = (ev.startTime || ev.endTime) || playTiming.eventTime;
        var anchor = (ev.startTime || ev.endTime) || playTiming.anchor;
        var evCount = ev.count ? { balls: ev.count.balls, strikes: ev.count.strikes } : null;
        var desc = (ev.details && ev.details.description) || result.description ||
          'Official Scorer Ruling Pending';
        var state = {
          score: scoreFromResult(play),
          inning: about.inning === undefined ? null : about.inning,
          halfInning: about.halfInning || '',
          outs: ev.count && typeof ev.count.outs === 'number' ? ev.count.outs : pOuts,
          count: evCount,
          pitchCount: (typeof ev.pitchNumber === 'number' ? ev.pitchNumber : paPitchTotal),
          runners: rAfter || rBefore,
          batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          event: (ev.details && ev.details.event) || result.event || OS_PENDING_TYPES[type],
          eventType: type,
          description: desc,
          gameStatus: statusObj.detailedState || '',
          gameStatusCode: statusObj.statusCode || '',
          timestamp: evTime || feedIso || '',
          feedTimeStamp: feedIso,
        };
        out.push({
          id: String(gamePk) + ':' + abIdx + ':os:' + evIdx,
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning === undefined ? null : about.inning,
          halfInning: about.halfInning || '',
          atBatIndex: abIdx,
          playIndex: typeof ev.index === 'number' ? ev.index : evIdx,
          category: 'os_pending',
          eventType: type,
          label: OS_PENDING_TYPES[type],
          reason: desc,
          description: result.description || desc,
          outcome: 'Pending',
          inProgress: true,
          isOverturned: false,
          runsAtRisk: 0,
          scoringRunners: [],
          scoreBefore: scoreBeforePlay(playIdx > 0 ? plays[playIdx - 1] : null),
          scoreActual: scoreFromResult(play),
          possibleAfter: null,
          countAfter: evCount,
          outsAfter: state.outs,
          pitchCount: state.pitchCount,
          runnersBefore: rBefore,
          runnersAfter: rAfter,
          batter: {
            id: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
            name: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          },
          pitcher: {
            id: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
            name: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          },
          timestamp: evTime,
          eventTimestamp: evTime,
          anchorTimestamp: anchor,
          feedTimeStamp: feedIso,
          beforeState: state,
          note: 'A pending official-scorer ruling decides how the play is charged; ' +
            'it never removes a run from the score.',
        });
      });

      // Also catch play-level `result.eventType` (`os_ruling_pending_primary`
      // is a plate-appearance event per /api/v1/eventTypes).
      if (!matchedEvent && result.eventType && OS_PENDING_TYPES[result.eventType]) {
        var descPlay = result.description || 'Official Scorer Ruling Pending';
        var pCount = play.count && typeof play.count.balls === 'number'
          ? { balls: play.count.balls, strikes: play.count.strikes } : null;
        var pState = {
          score: scoreFromResult(play),
          inning: about.inning === undefined ? null : about.inning,
          halfInning: about.halfInning || '',
          outs: pOuts,
          count: pCount,
          pitchCount: paPitchTotal,
          runners: rAfter || rBefore,
          batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          event: result.event || OS_PENDING_TYPES[result.eventType],
          eventType: result.eventType,
          description: descPlay,
          gameStatus: statusObj.detailedState || '',
          gameStatusCode: statusObj.statusCode || '',
          timestamp: playTiming.eventTime || feedIso || '',
          feedTimeStamp: feedIso,
        };
        out.push({
          id: String(gamePk) + ':' + abIdx + ':os:play',
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning === undefined ? null : about.inning,
          halfInning: about.halfInning || '',
          atBatIndex: abIdx,
          playIndex: null,
          reviewScope: 'play',
          category: 'os_pending',
          eventType: result.eventType,
          label: OS_PENDING_TYPES[result.eventType],
          reason: descPlay,
          description: descPlay,
          outcome: 'Pending',
          inProgress: true,
          isOverturned: false,
          runsAtRisk: 0,
          scoringRunners: [],
          scoreBefore: scoreBeforePlay(playIdx > 0 ? plays[playIdx - 1] : null),
          scoreActual: scoreFromResult(play),
          possibleAfter: null,
          countAfter: pCount,
          outsAfter: pOuts,
          pitchCount: paPitchTotal,
          runnersBefore: rBefore,
          runnersAfter: rAfter,
          batter: {
            id: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
            name: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          },
          pitcher: {
            id: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
            name: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          },
          timestamp: playTiming.eventTime,
          eventTimestamp: playTiming.eventTime,
          anchorTimestamp: playTiming.anchor,
          feedTimeStamp: feedIso,
          beforeState: pState,
          note: 'A pending official-scorer ruling decides how the play is charged; ' +
            'it never removes a run from the score.',
        });
      }
    });
    out.sort(compareEntries);
    return out;
  }

  /* ------------------------------------------------------- scoring changes */

  /**
   * Snapshot every play's official classification and game state so a later
   * reclassification (hit <-> error <-> fielder's choice, earned <-> unearned,
   * pending ruling -> final ruling, stolen base <-> defensive indifference, or
   * pre-overturn pitch/play wording) can be detected by diffing consecutive
   * observations. The payload itself carries no scoring-change marker.
   */
  function snapshotPlays(feed) {
    var plays = (feed && feed.liveData && feed.liveData.plays &&
      feed.liveData.plays.allPlays) || [];
    var gameData = (feed && feed.gameData) || {};
    var statusObj = gameData.status || {};
    var feedIso = feedTimeStampIso(feed);
    var snap = {
      gamePk: (gameData.game && gameData.game.pk) || (feed && feed.gamePk) || null,
      awayAbbr: teamAbbr(gameData, 'away'),
      homeAbbr: teamAbbr(gameData, 'home'),
      statusCode: statusObj.statusCode || '',
      detailedState: statusObj.detailedState || '',
      feedTimeStamp: feedIso,
      capturedAt: new Date().toISOString(),
      plays: {},
    };
    plays.forEach(function (play, idx) {
      var about = play.about || {};
      var result = play.result || {};
      var key = String(about.atBatIndex === undefined ? idx : about.atBatIndex);
      var runners = Array.isArray(play.runners) ? play.runners : [];
      var errorRunners = 0;
      var earnedCount = 0;
      var unearnedCount = 0;
      var hasEarnedField = false;
      var moveTokens = [];
      runners.forEach(function (r) {
        var d = (r && r.details) || {};
        var mr = d.movementReason || '';
        if (/error/i.test(mr)) errorRunners += 1;
        if (d.isScoringEvent === true && typeof d.earned === 'boolean') {
          hasEarnedField = true;
          if (d.earned) earnedCount += 1;
          else unearnedCount += 1;
        }
        if (mr || d.eventType) {
          moveTokens.push((d.playIndex === undefined ? '' : d.playIndex) + ':' +
            (d.eventType || '') + ':' + mr);
        }
      });

      var events = Array.isArray(play.playEvents) ? play.playEvents : [];
      var hasPending = !!(result.eventType && OS_PENDING_TYPES[result.eventType]);
      var pitchEvents = {};
      var anyEvReview = false;
      var anyEvInProg = false;
      events.forEach(function (ev, i) {
        if (!ev) return;
        var et = ev.details && ev.details.eventType;
        if (et && OS_PENDING_TYPES[et]) hasPending = true;
        var rd = ev.reviewDetails || (ev.details && ev.details.reviewDetails) || null;
        if (rd) {
          anyEvReview = true;
          if (rd.inProgress === true) anyEvInProg = true;
        }
        var evIdx = typeof ev.index === 'number' ? ev.index : i;
        if (ev.isPitch === true || typeof ev.pitchNumber === 'number' || rd) {
          pitchEvents[String(evIdx)] = {
            description: (ev.details && ev.details.description) || '',
            eventType: et || '',
            balls: ev.count && typeof ev.count.balls === 'number' ? ev.count.balls : null,
            strikes: ev.count && typeof ev.count.strikes === 'number' ? ev.count.strikes : null,
            outs: ev.count && typeof ev.count.outs === 'number' ? ev.count.outs : null,
            pitchNumber: typeof ev.pitchNumber === 'number' ? ev.pitchNumber : null,
            startTime: ev.startTime || '',
            endTime: ev.endTime || '',
            hasReview: !!rd,
            reviewInProgress: !!(rd && rd.inProgress === true),
          };
        }
      });

      var timing = resolvePlayTimestamp(play, gameData);
      snap.plays[key] = {
        eventType: result.eventType || '',
        event: result.event || '',
        isOut: result.isOut === true,
        isComplete: typeof about.isComplete === 'boolean' ? about.isComplete : null,
        outs: (play.count && typeof play.count.outs === 'number') ? play.count.outs : null,
        balls: (play.count && typeof play.count.balls === 'number') ? play.count.balls : null,
        strikes: (play.count && typeof play.count.strikes === 'number') ? play.count.strikes : null,
        pitchCount: playPitchCount(play),
        description: result.description || '',
        rbi: typeof result.rbi === 'number' ? result.rbi : null,
        awayScore: typeof result.awayScore === 'number' ? result.awayScore : null,
        homeScore: typeof result.homeScore === 'number' ? result.homeScore : null,
        errors: errorRunners,
        earnedCount: hasEarnedField ? earnedCount : null,
        unearnedCount: hasEarnedField ? unearnedCount : null,
        movementKey: moveTokens.join('|'),
        inning: about.inning === undefined ? null : about.inning,
        halfInning: about.halfInning || '',
        batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
        batterId: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
        pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
        pitcherId: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
        runnersBefore: runnersBeforePlay(plays, idx, about),
        runnersAfter: runnersFromMatchup(play.matchup),
        startTime: about.startTime || '',
        endTime: about.endTime || play.playEndTime || '',
        eventTime: timing.eventTime,
        anchorTime: timing.anchor,
        hasPendingRuling: hasPending,
        hasReview: !!(play.reviewDetails || anyEvReview),
        reviewInProgress: !!((play.reviewDetails && play.reviewDetails.inProgress === true) || anyEvInProg),
        pitchEvents: pitchEvents,
      };
    });
    return snap;
  }

  // Includes official /api/v1/eventTypes keys (verified 2026-12-07) alongside
  // legacy short aliases for backwards compatibility.
  var OUT_EVENTS = {
    groundout: true, flyout: true, lineout: true, popout: true, strikeout: true,
    forceout: true, force_out: true,
    grounded_into_dp: true, grounded_into_double_play: true,
    sac_fly: true, sac_fly_double_play: true,
    sac_bunt: true, sac_bunt_double_play: true,
    strikeout_double_play: true, strikeout_triple_play: true,
    field_out: true, double_play: true, triple_play: true,
    fielders_choice_out: true, other_out: true, batter_out: true,
  };

  function buildSnapState(p, snap) {
    return {
      score: { away: p.awayScore, home: p.homeScore },
      inning: p.inning,
      halfInning: p.halfInning,
      outs: p.outs,
      count: (typeof p.balls === 'number' && typeof p.strikes === 'number')
        ? { balls: p.balls, strikes: p.strikes } : null,
      pitchCount: p.pitchCount,
      runners: p.runnersAfter || null,
      batter: p.batter || '',
      pitcher: p.pitcher || '',
      event: p.event || '',
      eventType: p.eventType || '',
      isOut: p.isOut === true,
      rbi: p.rbi,
      errors: p.errors,
      earnedCount: p.earnedCount,
      unearnedCount: p.unearnedCount,
      description: p.description || '',
      timestamp: p.eventTime || p.endTime || p.startTime || (snap && snap.feedTimeStamp) || '',
      feedTimeStamp: (snap && snap.feedTimeStamp) || '',
    };
  }

  /**
   * Diff two snapshots. Returns { changes: [], irregularities: [] }.
   * - Skips normal first completion of an in-progress plate appearance
   *   (`before.isComplete === false && !before.eventType && !before.hasPendingRuling`).
   * - Uses the play's official occurrence timestamp (`eventTimestamp`) rather
   *   than the poll retrieval time (`detectedAt` is stored separately for audit).
   * - A description/RBI/score edit on an already-scored play without a
   *   reclassification is surfaced as an irregularity, never silently applied.
   */
  function diffSnapshots(prev, next) {
    var changes = [];
    var irregularities = [];
    if (!prev || !next) return { changes: changes, irregularities: irregularities };
    var detectedIso = new Date().toISOString();

    Object.keys(next.plays).forEach(function (key) {
      var before = prev.plays[key];
      var after = next.plays[key];
      if (!before) return;

      // Ignore normal progression of an active un-scored plate appearance
      // unless it explicitly carried an official scorer pending ruling.
      if (before.isComplete === false && !before.eventType && !before.hasPendingRuling) {
        return;
      }

      var earnedChanged = before.earnedCount !== null && after.earnedCount !== null &&
        (before.earnedCount !== after.earnedCount || before.unearnedCount !== after.unearnedCount);
      var runnerMoveChanged = !!(before.eventType && after.eventType &&
        before.movementKey !== undefined && after.movementKey !== undefined &&
        before.movementKey !== after.movementKey);
      var pendingResolved = !!(before.hasPendingRuling && !after.hasPendingRuling && after.eventType);
      var reclassified = before.eventType !== after.eventType ||
        (before.isOut !== after.isOut) ||
        (before.outs !== null && after.outs !== null && before.outs !== after.outs) ||
        (before.errors !== after.errors) ||
        earnedChanged ||
        runnerMoveChanged ||
        pendingResolved;

      var officialEventTime = after.eventTime || after.endTime || after.startTime ||
        before.eventTime || before.endTime || before.startTime ||
        next.feedTimeStamp || '';
      var anchorTime = after.anchorTime || before.anchorTime || officialEventTime;

      if (reclassified) {
        var fromLabel = before.event || (before.hasPendingRuling ? 'Official Scorer Ruling Pending' : before.eventType);
        var fromType = before.eventType || (before.hasPendingRuling ? 'os_ruling_pending_primary' : '');
        var reasonBits = [];
        if (pendingResolved) reasonBits.push('Pending ruling resolved');
        if (before.eventType !== after.eventType) {
          reasonBits.push((fromLabel || fromType || 'Unscored') + ' → ' + (after.event || after.eventType));
        }
        if (earnedChanged) {
          reasonBits.push('Earned/unearned runs: ' + before.earnedCount + ' ER/' +
            before.unearnedCount + ' UER → ' + after.earnedCount + ' ER/' + after.unearnedCount + ' UER');
        }
        if (before.errors !== after.errors) {
          reasonBits.push('Runner errors: ' + before.errors + ' → ' + after.errors);
        }
        var reviewCoincided = !!(before.reviewInProgress && !after.reviewInProgress && after.hasReview);
        changes.push({
          id: String(next.gamePk) + ':' + key + ':score',
          gamePk: next.gamePk,
          awayAbbr: next.awayAbbr,
          homeAbbr: next.homeAbbr,
          inning: after.inning,
          halfInning: after.halfInning,
          atBatIndex: Number(key),
          batter: after.batter,
          pitcher: after.pitcher || '',
          category: 'scoring_change',
          label: pendingResolved ? 'Pending Ruling Resolved' : 'Official Scoring Change',
          reason: reasonBits.join(' · ') || 'Classification updated',
          from: {
            event: fromLabel || '',
            eventType: fromType,
            isOut: before.isOut,
            description: before.description || '',
          },
          to: {
            event: after.event || '',
            eventType: after.eventType || '',
            isOut: after.isOut,
            description: after.description || '',
          },
          fromPending: pendingResolved,
          reviewCoincided: reviewCoincided,
          earnedChanged: earnedChanged,
          description: after.description,
          scoreBefore: { away: before.awayScore, home: before.homeScore },
          scoreActual: { away: after.awayScore, home: after.homeScore },
          outsBefore: before.outs,
          outsAfter: after.outs,
          pitchCount: after.pitchCount,
          beforeState: buildSnapState(before, prev),
          afterState: buildSnapState(after, next),
          timestamp: officialEventTime,
          eventTimestamp: officialEventTime,
          anchorTimestamp: anchorTime,
          feedTimeStamp: next.feedTimeStamp || '',
          detectedAt: detectedIso,
          note: reviewCoincided
            ? 'Observed as a replay review finalized on this play.'
            : 'Observed by comparing consecutive official MLB feed polls.',
        });
        return;
      }

      if (!before.eventType && before.isComplete === false) return;
      var softEdit = before.description !== after.description ||
        (before.rbi !== after.rbi) ||
        (before.awayScore !== after.awayScore) || (before.homeScore !== after.homeScore);
      if (softEdit) {
        irregularities.push({
          id: String(next.gamePk) + ':' + key + ':edit',
          gamePk: next.gamePk,
          awayAbbr: next.awayAbbr,
          homeAbbr: next.homeAbbr,
          inning: after.inning,
          halfInning: after.halfInning,
          atBatIndex: Number(key),
          category: 'irregularity',
          label: 'Payload edit without reclassification',
          detail: 'Description, RBI, or score changed with no change to the official ' +
            'classification (' + (before.event || before.eventType || 'unclassified') + '). ' +
            'Not corrected or hidden.',
          beforeState: buildSnapState(before, prev),
          afterState: buildSnapState(after, next),
          timestamp: officialEventTime,
          eventTimestamp: officialEventTime,
          anchorTimestamp: anchorTime,
          feedTimeStamp: next.feedTimeStamp || '',
          detectedAt: detectedIso,
        });
      }
    });

    Object.keys(prev.plays).forEach(function (key) {
      if (next.plays[key]) return;
      var gone = prev.plays[key];
      var goneTime = (gone && (gone.eventTime || gone.endTime || gone.startTime)) ||
        next.feedTimeStamp || prev.feedTimeStamp || '';
      irregularities.push({
        id: String(next.gamePk) + ':' + key + ':gone',
        gamePk: next.gamePk,
        awayAbbr: next.awayAbbr,
        homeAbbr: next.homeAbbr,
        inning: gone ? gone.inning : null,
        halfInning: gone ? gone.halfInning : '',
        atBatIndex: Number(key),
        category: 'irregularity',
        label: 'Play disappeared from payload',
        detail: 'Play ' + key + ' was present in the previous poll and is absent now.',
        timestamp: goneTime,
        eventTimestamp: goneTime,
        anchorTimestamp: goneTime,
        feedTimeStamp: next.feedTimeStamp || '',
        detectedAt: detectedIso,
      });
    });

    return { changes: changes, irregularities: irregularities };
  }

  /**
   * Compare two counter snapshots. A used-counter moving backwards is an
   * irregularity: it is flagged, never corrected.
   */
  function diffCounters(prev, next) {
    var out = [];
    if (!prev || !next || !prev.available || !next.available) return out;
    ['mgr', 'abs'].forEach(function (kind) {
      ['away', 'home'].forEach(function (side) {
        var a = prev[kind] && prev[kind][side];
        var b = next[kind] && next[kind][side];
        if (!a || !b) return;
        var aUsed = typeof a.used === 'number' ? a.used : a.usedSuccessful;
        var bUsed = typeof b.used === 'number' ? b.used : b.usedSuccessful;
        if (typeof aUsed === 'number' && typeof bUsed === 'number' && bUsed < aUsed) {
          out.push({
            category: 'irregularity',
            label: 'Challenge counter moved backwards',
            detail: kind.toUpperCase() + ' ' + side + ' used counter went from ' + aUsed +
              ' to ' + bUsed + ' between polls. Reported as-is.',
          });
        }
      });
    });
    return out;
  }

  global.Reviews = {
    buildStatusMap: buildStatusMap,
    statusMap: statusMap,
    statusInfo: statusInfo,
    isReviewStatus: isReviewStatus,
    categoryFromStatus: categoryFromStatus,
    classifyReview: classifyReview,
    outcomeText: outcomeText,
    entrySortMs: entrySortMs,
    compareEntries: compareEntries,
    feedTimeStampIso: feedTimeStampIso,
    resolvePlayTimestamp: resolvePlayTimestamp,
    formatRunnersShort: formatRunnersShort,
    extractGameState: extractGameState,
    counterSnapshot: counterSnapshot,
    counterLine: counterLine,
    countersSummary: countersSummary,
    extractGameReviews: extractGameReviews,
    extractPendingRulings: extractPendingRulings,
    snapshotPlays: snapshotPlays,
    diffSnapshots: diffSnapshots,
    diffCounters: diffCounters,
    OUT_EVENTS: OUT_EVENTS,
    OS_PENDING_TYPES: OS_PENDING_TYPES,
  };
})(window);
