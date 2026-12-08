/* ============================================================================
 * reviews.js — challenge / replay-review parser, official-scorer pending
 * rulings, scoring-change tracker, and the official challenge counters.
 *
 * Shapes used here were verified against the live StatsAPI on 2026-11-20:
 *   - review events            liveData.plays.allPlays[].reviewDetails
 *                              and .playEvents[].reviewDetails
 *   - per-team manager counters gameData.review.{away,home}.{used,remaining}
 *   - per-team ABS counters     gameData.absChallenges.{away,home}
 *                               .{usedSuccessful,usedFailed,remaining}
 *   - review status codes       GET /api/v1/gameStatus  (M* manager,
 *                              N* umpire, MJ/NJ player/umpire ABS "Pitch Result",
 *                              IH "Instant Replay")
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
    // Do not turn an unavailable observation into a 0–0 score. The first
    // returned play may not be the start of the game (for example, a page can
    // open after the ruling), and missing prior-play totals are unknown.
    if (!prevPlay) return { away: null, home: null };
    return scoreFromResult(prevPlay);
  }

  function eventTime(about) {
    var value = about && (about.endTime || about.startTime);
    return typeof value === 'string' && value ? value : null;
  }

  function eventTimeSource(about) {
    if (about && typeof about.endTime === 'string' && about.endTime) return 'about.endTime';
    if (about && typeof about.startTime === 'string' && about.startTime) return 'about.startTime';
    return null;
  }

  function feedTimecodeIso(feed) {
    var raw = feed && feed.metaData && feed.metaData.timeStamp;
    if (!raw || typeof raw !== 'string') return '';
    var m = /^(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})$/.exec(raw.trim());
    if (!m) return '';
    return m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + 'Z';
  }

  function runnersFromMatchup(play) {
    var m = (play && play.matchup) || {};
    return {
      first: (m.postOnFirst && m.postOnFirst.fullName) || '',
      second: (m.postOnSecond && m.postOnSecond.fullName) || '',
      third: (m.postOnThird && m.postOnThird.fullName) || '',
    };
  }

  function formatRunnersShort(r) {
    if (!r) return 'Bases empty';
    var bases = [];
    if (r.first) bases.push('1B: ' + r.first);
    if (r.second) bases.push('2B: ' + r.second);
    if (r.third) bases.push('3B: ' + r.third);
    return bases.length ? bases.join(', ') : 'Bases empty';
  }

  function formatCountShort(c) {
    if (!c || (typeof c.balls !== 'number' && typeof c.strikes !== 'number')) return '';
    return (typeof c.balls === 'number' ? c.balls : 0) + '-' +
      (typeof c.strikes === 'number' ? c.strikes : 0);
  }

  function isValidSource(entry) {
    if (!entry) return false;
    var s = entry.timestampSource;
    return s === 'about.endTime' || s === 'about.startTime' || s === 'playEvent';
  }

  function parseEventMs(entry) {
    if (!entry || !isValidSource(entry)) return NaN;
    var raw = entry.anchorTimestamp || entry.timestamp || entry.eventTimestamp || '';
    if (!raw) return NaN;
    var ms = Date.parse(raw);
    return Number.isFinite(ms) ? ms : NaN;
  }

  /**
   * Canonical deterministic newest-first comparator across all pages & logs.
   * Rows with official source timestamps always precede rows without one.
   */
  function compareEntries(a, b) {
    var at = parseEventMs(a);
    var bt = parseEventMs(b);
    var av = Number.isFinite(at);
    var bv = Number.isFinite(bt);
    if (av !== bv) return av ? -1 : 1;
    if (av && at !== bt) return bt - at;
    var ag = Number(a && a.gamePk) || 0;
    var bg = Number(b && b.gamePk) || 0;
    if (ag !== bg) return bg - ag;
    var ai = Number(a && a.inning) || 0;
    var bi = Number(b && b.inning) || 0;
    if (ai !== bi) return bi - ai;
    var ah = String((a && a.halfInning) || '').toLowerCase() === 'bottom' ? 1 : 0;
    var bh = String((b && b.halfInning) || '').toLowerCase() === 'bottom' ? 1 : 0;
    if (ah !== bh) return bh - ah;
    var aab = typeof (a && a.atBatIndex) === 'number' ? a.atBatIndex : -1;
    var bab = typeof (b && b.atBatIndex) === 'number' ? b.atBatIndex : -1;
    if (aab !== bab) return bab - aab;
    var as = (a && a.reviewScope === 'play') ? 1 : 0;
    var bs = (b && b.reviewScope === 'play') ? 1 : 0;
    if (as !== bs) return bs - as;
    var api = typeof (a && a.playIndex) === 'number' ? a.playIndex : -1;
    var bpi = typeof (b && b.playIndex) === 'number' ? b.playIndex : -1;
    if (api !== bpi) return bpi - api;
    return String((a && a.id) || '').localeCompare(String((b && b.id) || ''));
  }

  /**
   * Extract a compact official live game state for the Replay Feed status strip.
   */
  function extractGameState(feed) {
    if (!feed || !feed.gameData) return null;
    var gd = feed.gameData || {};
    var st = gd.status || {};
    var ld = feed.liveData || {};
    var ls = ld.linescore || {};
    var teams = ls.teams || {};
    var plays = (ld.plays && ld.plays.allPlays) || [];
    var cur = plays.length ? plays[plays.length - 1] : null;
    var curRes = (cur && cur.result) || {};
    var curAbout = (cur && cur.about) || {};
    var awayRuns = (teams.away && typeof teams.away.runs === 'number')
      ? teams.away.runs
      : (typeof curRes.awayScore === 'number' ? curRes.awayScore : null);
    var homeRuns = (teams.home && typeof teams.home.runs === 'number')
      ? teams.home.runs
      : (typeof curRes.homeScore === 'number' ? curRes.homeScore : null);
    var offense = ls.offense || {};
    return {
      gamePk: (gd.game && gd.game.pk) || feed.gamePk || null,
      awayAbbr: teamAbbr(gd, 'away'),
      homeAbbr: teamAbbr(gd, 'home'),
      abstractState: st.abstractGameState || '',
      statusCode: st.statusCode || '',
      detailedState: st.detailedState || '',
      inReview: isReviewStatus(st),
      inning: typeof ls.currentInning === 'number' ? ls.currentInning : (curAbout.inning || null),
      inningHalf: ls.inningHalf || curAbout.halfInning || '',
      awayScore: awayRuns,
      homeScore: homeRuns,
      outs: typeof ls.outs === 'number' ? ls.outs : (cur && cur.count ? cur.count.outs : null),
      balls: typeof ls.balls === 'number' ? ls.balls : (cur && cur.count ? cur.count.balls : null),
      strikes: typeof ls.strikes === 'number' ? ls.strikes : (cur && cur.count ? cur.count.strikes : null),
      batter: (offense.batter && offense.batter.fullName) ||
        (cur && cur.matchup && cur.matchup.batter && cur.matchup.batter.fullName) || '',
      pitcher: ((ls.defense && ls.defense.pitcher && ls.defense.pitcher.fullName)) ||
        (cur && cur.matchup && cur.matchup.pitcher && cur.matchup.pitcher.fullName) || '',
      runners: {
        first: (offense.first && offense.first.fullName) || '',
        second: (offense.second && offense.second.fullName) || '',
        third: (offense.third && offense.third.fullName) || '',
      },
      feedTimeStamp: feedTimecodeIso(feed),
      metaWait: (feed.metaData && typeof feed.metaData.wait === 'number') ? feed.metaData.wait : null,
      observedAt: new Date().toISOString(),
    };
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
   * Where StatsAPI actually puts review data (verified 2026-11-20):
   *   play.reviewDetails            — review of the whole play (manager challenge)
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
      // A pitch's position in the plate appearance is `playEvents[i].index`
      // (the value `runners[].details.playIndex` points at); `details` carries
      // no playIndex in the official payload (verified 2026-11-20 on
      // https://statsapi.mlb.com/api/v1.1/game/825078/feed/live). The old
      // lookup is kept only as a fallback.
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
   */
  function extractGameReviews(feed, prevSnapshot) {
    if (!feed || !feed.liveData || !feed.liveData.plays) return [];
    var plays = feed.liveData.plays.allPlays || [];
    var gameData = feed.gameData || {};
    var awayAbbr = teamAbbr(gameData, 'away');
    var homeAbbr = teamAbbr(gameData, 'home');
    var gamePk = (gameData.game && gameData.game.pk) || (feed.gamePk || null);
    var counters = counterSnapshot(feed);
    var feedTs = feedTimecodeIso(feed);
    var prevPlays = (prevSnapshot && prevSnapshot.plays) || {};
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

      details.forEach(function (d) {
        var rd = d.rd;
        var cls = classifyReview(rd);
        // A whole-play review can put every run credited to the play at risk;
        // a pitch-level review can only do so when the payload tells us which
        // play index that pitch is (otherwise nothing is claimed).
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
          // ABS challenges: the batting side is the batter, the fielding side the
          // catcher/pitcher. The payload does not say which one, so the role is
          // only reported as the side that challenged.
          challenger.role = cls.category === 'abs'
            ? (challenger.side === battingSide ? 'batter side' : 'fielding side')
            : null;
        }

        // "Before review" = the call-on-field score when the reviewed event was
        // observed (score after the previous completed play). Runs already
        // credited to the reviewed event are included in `after`, so they are
        // the only runs an overturn could remove.
        // A conditional "possible after" score is only offered while the review
        // is unresolved, and only from runs the payload credits to the reviewed
        // event itself (never a prediction of the ruling or of runner placement).
        var possible = null;
        if (inProgress && scoring.length && after.away !== null && after.home !== null) {
          possible = { away: after.away, home: after.home };
          if (battingSide === 'away') possible.away = after.away - scoring.length;
          else possible.home = after.home - scoring.length;
          possible.away = Math.max(0, possible.away);
          possible.home = Math.max(0, possible.home);
        }

        var entry = {
          id: String(gamePk) + ':' + (about.atBatIndex === undefined ? playIdx : about.atBatIndex) +
            ':' + (d.scope === 'play' ? 'play' : 'pitch' + d.playIndex) + ':' + (cls.code || 'x'),
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          awayId: (gameData.teams && gameData.teams.away && gameData.teams.away.id) || null,
          homeId: (gameData.teams && gameData.teams.home && gameData.teams.home.id) || null,
          inning: about.inning === undefined ? null : about.inning,
          halfInning: half,
          atBatIndex: about.atBatIndex === undefined ? playIdx : about.atBatIndex,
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
          description: result.description || '',
          inProgress: inProgress,
          isOverturned: overturn,
          outcome: outcomeText(rd),
          battingSide: battingSide,
          runsAtRisk: inProgress ? scoring.length : 0,
          scoringRunners: scoring,
          scoreBefore: before,
          scoreActual: after,
          possibleAfter: possible,
          challengerSide: challenger.side,
          challengerAbbr: challenger.abbr,
          challengerRole: challenger.role,
          counterLine: counterLine(counters, challenger.side,
            challenger.side === 'away' ? awayAbbr : homeAbbr,
            cls.category === 'abs' ? 'abs' : 'mgr'),
          countersSummary: countersSummary(counters, awayAbbr, homeAbbr),
          counters: counters,
          gameStatus: (gameData.status && gameData.status.detailedState) || '',
          // `timestamp` is the play's official event time, never the time this
          // browser happened to retrieve the feed. `observedAt` is diagnostic
          // metadata only and is not used as a substitute event timestamp.
          timestamp: eventTime(about),
          timestampSource: eventTimeSource(about),
          eventTimestamp: eventTime(about),
          anchorTimestamp: (about && about.startTime) || eventTime(about),
          resolvedTimestamp: (!inProgress && about && about.endTime) ? about.endTime : null,
          feedTimeStamp: feedTs,
          observedAt: new Date().toISOString(),
          playIndex: d.playIndex === undefined ? null : d.playIndex,
          runnersBefore: prev ? runnersFromMatchup(prev) : { first: '', second: '', third: '' },
          runnersAfter: runnersFromMatchup(play),
          outsBefore: (prev && prev.count && typeof prev.count.outs === 'number') ? prev.count.outs : null,
          outsAfter: (play.count && typeof play.count.outs === 'number') ? play.count.outs : null,
        };

        var events = Array.isArray(play.playEvents) ? play.playEvents : [];
        var abKey = String(entry.atBatIndex);
        var prevSnap = prevPlays[abKey] || null;

        if (d.playIndex !== null && d.playIndex !== undefined) {
          var ev = events.find(function (item) { return item && item.index === d.playIndex; }) ||
            events[d.playIndex];
          if (ev) {
            if (ev.startTime) entry.pitchStartTime = ev.startTime;
            if (ev.endTime && !inProgress) entry.resolvedTimestamp = ev.endTime;
            if (ev.count) {
              entry.countAfter = { balls: ev.count.balls, strikes: ev.count.strikes };
              if (typeof ev.count.outs === 'number') entry.outsAfter = ev.count.outs;
            }
            if (typeof ev.pitchNumber === 'number') {
              entry.pitchCountBefore = Math.max(0, ev.pitchNumber - 1);
              entry.pitchNumber = ev.pitchNumber;
            }
            var prevEv = prevSnap && prevSnap.pitchEvents &&
              (prevSnap.pitchEvents[String(d.playIndex)] ||
               (typeof ev.pitchNumber === 'number' && prevSnap.pitchEvents['p:' + ev.pitchNumber]));
            if (prevEv) {
              entry.beforeState = {
                observedLive: true,
                description: prevEv.description || '',
                count: prevEv.count || null,
                outs: prevEv.count && typeof prevEv.count.outs === 'number' ? prevEv.count.outs : entry.outsBefore,
                score: { away: prevSnap.awayScore, home: prevSnap.homeScore },
                capturedAt: prevEv.capturedAt || prevSnapshot.feedTimeStamp || prevSnapshot.capturedAt || '',
              };
            }
            entry.afterState = {
              description: (ev.details && ev.details.description) || result.description || '',
              count: entry.countAfter || null,
              outs: entry.outsAfter,
              score: after,
              runners: entry.runnersAfter,
              timestamp: ev.endTime || ev.startTime || entry.timestamp || '',
            };
          }
        } else {
          // Whole-play review: grab last pitch startTime as precision secondary stamp,
          // and capture live beforeState whenever a prior poll saw this play before ruling.
          for (var ei = events.length - 1; ei >= 0; ei -= 1) {
            if (events[ei] && events[ei].isPitch && events[ei].startTime) {
              entry.pitchStartTime = events[ei].startTime;
              break;
            }
          }
          if (prevSnap && (prevSnap.inReview || !prevSnap.hasReview ||
              prevSnap.description !== (result.description || '') ||
              prevSnap.eventType !== (result.eventType || ''))) {
            entry.beforeState = {
              observedLive: true,
              event: prevSnap.event || '',
              eventType: prevSnap.eventType || '',
              description: prevSnap.description || '',
              score: { away: prevSnap.awayScore, home: prevSnap.homeScore },
              outs: prevSnap.outs,
              count: prevSnap.count || null,
              runners: prevSnap.runners || entry.runnersBefore,
              capturedAt: prevSnapshot.feedTimeStamp || prevSnapshot.capturedAt || '',
            };
          }
          entry.afterState = {
            event: result.event || '',
            eventType: result.eventType || '',
            description: result.description || '',
            score: after,
            outs: entry.outsAfter,
            count: play.count ? { balls: play.count.balls, strikes: play.count.strikes } : null,
            runners: entry.runnersAfter,
            timestamp: entry.resolvedTimestamp || entry.timestamp || '',
          };
        }
        items.push(entry);
      });
    });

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
    var gamePk = (gameData.game && gameData.game.pk) || null;
    var out = [];
    plays.forEach(function (play, playIdx) {
      var about = play.about || {};
      var result = play.result || {};
      var events = Array.isArray(play.playEvents) ? play.playEvents : [];
      var foundEventPending = false;
      events.forEach(function (ev, evIdx) {
        var type = ev && ev.details ? ev.details.eventType : null;
        if (!type || !OS_PENDING_TYPES[type]) return;
        foundEventPending = true;
        out.push({
          id: String(gamePk) + ':' + about.atBatIndex + ':os:' + evIdx,
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning,
          halfInning: about.halfInning,
          atBatIndex: about.atBatIndex,
          category: 'os_pending',
          eventType: type,
          label: OS_PENDING_TYPES[type],
          reason: (ev.details && ev.details.description) || result.description ||
            'Official Scorer Ruling Pending',
          description: result.description || (ev.details && ev.details.description) || '',
          outcome: 'Pending',
          inProgress: true,
          isOverturned: false,
          runsAtRisk: 0,
          scoringRunners: [],
          scoreBefore: scoreBeforePlay(playIdx > 0 ? plays[playIdx - 1] : null),
          scoreActual: scoreFromResult(play),
          possibleAfter: null,
          batter: {
            id: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
            name: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          },
          pitcher: {
            id: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
            name: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          },
          timestamp: eventTime(about),
          timestampSource: eventTimeSource(about),
          eventTimestamp: ev.startTime || eventTime(about),
          anchorTimestamp: (about && about.startTime) || eventTime(about),
          feedTimeStamp: feedTimecodeIso(feed),
          observedAt: new Date().toISOString(),
          note: 'A pending official-scorer ruling decides how the play is charged; ' +
            'it never removes a run from the score.',
        });
      });
      if (!foundEventPending && result.eventType && OS_PENDING_TYPES[result.eventType]) {
        var pitchTs = '';
        for (var pi = events.length - 1; pi >= 0; pi -= 1) {
          if (events[pi] && events[pi].isPitch && events[pi].startTime) {
            pitchTs = events[pi].startTime;
            break;
          }
        }
        out.push({
          id: String(gamePk) + ':' + about.atBatIndex + ':os:play',
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning,
          halfInning: about.halfInning,
          atBatIndex: about.atBatIndex,
          category: 'os_pending',
          eventType: result.eventType,
          label: OS_PENDING_TYPES[result.eventType],
          reason: result.description || 'Official Scorer Ruling Pending',
          description: result.description || '',
          outcome: 'Pending',
          inProgress: true,
          isOverturned: false,
          runsAtRisk: 0,
          scoringRunners: [],
          scoreBefore: scoreBeforePlay(playIdx > 0 ? plays[playIdx - 1] : null),
          scoreActual: scoreFromResult(play),
          possibleAfter: null,
          batter: {
            id: (play.matchup && play.matchup.batter && play.matchup.batter.id) || null,
            name: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          },
          pitcher: {
            id: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.id) || null,
            name: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          },
          timestamp: eventTime(about),
          timestampSource: eventTimeSource(about),
          eventTimestamp: pitchTs || eventTime(about),
          anchorTimestamp: (about && about.startTime) || eventTime(about),
          feedTimeStamp: feedTimecodeIso(feed),
          observedAt: new Date().toISOString(),
          note: 'A pending official-scorer ruling decides how the play is charged; ' +
            'it never removes a run from the score.',
        });
      }
    });
    return out;
  }

  /* ------------------------------------------------------- scoring changes */

  /**
   * Snapshot every completed play's official classification, so a later
   * reclassification (hit <-> error <-> fielder's choice, out <-> hit, ...) can
   * be detected by diffing consecutive observations. The payload itself carries
   * no scoring-change marker.
   */
  function snapshotPlays(feed) {
    var plays = (feed && feed.liveData && feed.liveData.plays &&
      feed.liveData.plays.allPlays) || [];
    var gameData = (feed && feed.gameData) || {};
    var snap = {
      gamePk: (gameData.game && gameData.game.pk) || feed.gamePk || null,
      awayAbbr: teamAbbr(gameData, 'away'),
      homeAbbr: teamAbbr(gameData, 'home'),
      feedTimeStamp: feedTimecodeIso(feed),
      capturedAt: new Date().toISOString(),
      plays: {},
    };
    plays.forEach(function (play, idx) {
      var about = play.about || {};
      var result = play.result || {};
      var key = String(about.atBatIndex === undefined ? idx : about.atBatIndex);
      var runnersArr = Array.isArray(play.runners) ? play.runners : [];
      var errorRunners = runnersArr.filter(function (r) {
        var mr = (r && r.details && r.details.movementReason) || '';
        return /error/i.test(mr);
      }).length;
      var earnedRuns = runnersArr.filter(function (r) {
        return r && r.details && r.details.isScoringEvent === true && r.details.earned === true;
      }).length;
      var unearnedRuns = runnersArr.filter(function (r) {
        return r && r.details && r.details.isScoringEvent === true && r.details.earned === false;
      }).length;
      var events = Array.isArray(play.playEvents) ? play.playEvents : [];
      var pitchEvents = {};
      var hasPendingEv = false;
      var pitchTs = '';
      events.forEach(function (ev, evIdx) {
        if (!ev) return;
        var evType = ev.details && ev.details.eventType;
        if (evType && OS_PENDING_TYPES[evType]) hasPendingEv = true;
        if (ev.isPitch && ev.startTime) pitchTs = ev.startTime;
        if (ev.isPitch && !ev.reviewDetails) {
          var evKey = String(typeof ev.index === 'number' ? ev.index : evIdx);
          var peRec = {
            description: (ev.details && ev.details.description) || '',
            count: ev.count ? { balls: ev.count.balls, strikes: ev.count.strikes, outs: ev.count.outs } : null,
            pitchNumber: typeof ev.pitchNumber === 'number' ? ev.pitchNumber : null,
            capturedAt: ev.endTime || ev.startTime || snap.feedTimeStamp || '',
          };
          pitchEvents[evKey] = peRec;
          if (typeof ev.pitchNumber === 'number') pitchEvents['p:' + ev.pitchNumber] = peRec;
        }
      });
      var isPending = !!(OS_PENDING_TYPES[result.eventType] || hasPendingEv);
      var prev = idx > 0 ? plays[idx - 1] : null;
      var prevScore = scoreBeforePlay(prev);
      snap.plays[key] = {
        eventType: result.eventType || '',
        event: result.event || '',
        isComplete: about.isComplete === true,
        isPending: isPending,
        hasReview: !!play.reviewDetails,
        inReview: !!(play.reviewDetails && play.reviewDetails.inProgress === true),
        isOut: result.isOut === true,
        outs: (play.count && typeof play.count.outs === 'number') ? play.count.outs : null,
        count: play.count ? { balls: play.count.balls, strikes: play.count.strikes } : null,
        description: result.description || '',
        rbi: typeof result.rbi === 'number' ? result.rbi : null,
        awayScore: typeof result.awayScore === 'number' ? result.awayScore : null,
        homeScore: typeof result.homeScore === 'number' ? result.homeScore : null,
        prevAwayScore: prevScore.away,
        prevHomeScore: prevScore.home,
        errors: errorRunners,
        earnedRuns: earnedRuns,
        unearnedRuns: unearnedRuns,
        runners: runnersFromMatchup(play),
        pitchEvents: pitchEvents,
        inning: about.inning,
        halfInning: about.halfInning,
        timestamp: eventTime(about),
        timestampSource: eventTimeSource(about),
        eventTimestamp: pitchTs || eventTime(about),
        batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
        pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
      };
    });
    return snap;
  }

  var OUT_EVENTS = {
    groundout: true, flyout: true, lineout: true, popout: true, strikeout: true,
    forceout: true, force_out: true, grounded_into_dp: true, grounded_into_double_play: true,
    sac_fly: true, sac_bunt: true,
    field_out: true, double_play: true, triple_play: true, fielders_choice_out: true,
  };

  /**
   * Diff two snapshots. Returns { changes: [], irregularities: [] }.
   * Skips incomplete live plate appearances getting their first classification
   * unless previously marked Official Scorer Ruling Pending.
   */
  function diffSnapshots(prev, next) {
    var changes = [];
    var irregularities = [];
    if (!prev || !next) return { changes: changes, irregularities: irregularities };

    Object.keys(next.plays).forEach(function (key) {
      var before = prev.plays[key];
      var after = next.plays[key];
      if (!before) return;
      // Ignore normal first completion of an in-progress live plate appearance.
      if (!before.isComplete && !before.eventType && !before.isPending) return;
      var earnedChanged = (typeof before.earnedRuns === 'number' && typeof after.earnedRuns === 'number' &&
        (before.earnedRuns !== after.earnedRuns || before.unearnedRuns !== after.unearnedRuns));
      var fromPending = !!(before.isPending && !after.isPending && after.eventType);
      var reclassified = before.eventType !== after.eventType ||
        (before.isOut !== after.isOut) ||
        (before.outs !== null && after.outs !== null && before.outs !== after.outs) ||
        (before.errors !== after.errors) ||
        earnedChanged || fromPending;
      if (reclassified) {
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
          label: 'Official Scoring Change',
          fromPending: fromPending,
          earnedChanged: earnedChanged,
          from: {
            event: before.event,
            eventType: before.eventType,
            isOut: before.isOut,
            description: before.description || '',
            earnedRuns: before.earnedRuns,
            unearnedRuns: before.unearnedRuns,
          },
          to: {
            event: after.event,
            eventType: after.eventType,
            isOut: after.isOut,
            description: after.description || '',
            earnedRuns: after.earnedRuns,
            unearnedRuns: after.unearnedRuns,
          },
          description: after.description,
          scoreBefore: { away: after.prevAwayScore, home: after.prevHomeScore },
          scoreActual: { away: after.awayScore, home: after.homeScore },
          timestamp: after.timestamp || null,
          timestampSource: after.timestampSource || null,
          eventTimestamp: after.eventTimestamp || after.timestamp || null,
          feedTimeStamp: next.feedTimeStamp || '',
          observedAt: new Date().toISOString(),
          note: 'Observed by diffing consecutive StatsAPI polls; the payload carries no ' +
            'scoring-change marker.',
        });
        return;
      }
      var softEdit = before.description !== after.description ||
        (before.rbi !== after.rbi) ||
        (before.awayScore !== after.awayScore) || (before.homeScore !== after.homeScore);
      if (softEdit) {
        irregularities.push({
          id: String(next.gamePk) + ':' + key + ':edit',
          gamePk: next.gamePk,
          awayAbbr: next.awayAbbr,
          homeAbbr: next.homeAbbr,
          atBatIndex: Number(key),
          category: 'irregularity',
          label: 'Payload edit without reclassification',
          detail: 'Description/RBI/score changed with no change to the official ' +
            'classification (' + (before.eventType || '?') + '). Not corrected or hidden.',
          timestamp: after.timestamp || null,
          timestampSource: after.timestampSource || null,
          observedAt: new Date().toISOString(),
        });
      }
    });

    Object.keys(prev.plays).forEach(function (key) {
      if (next.plays[key]) return;
      var before = prev.plays[key];
      irregularities.push({
        id: String(next.gamePk) + ':' + key + ':gone',
        gamePk: next.gamePk,
        awayAbbr: next.awayAbbr,
        homeAbbr: next.homeAbbr,
        atBatIndex: Number(key),
        category: 'irregularity',
        label: 'Play disappeared from payload',
        detail: 'Play ' + key + ' was present in the previous poll and is absent now.',
        timestamp: before.timestamp || null,
        timestampSource: before.timestampSource || null,
        observedAt: new Date().toISOString(),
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
    counterSnapshot: counterSnapshot,
    counterLine: counterLine,
    countersSummary: countersSummary,
    extractGameReviews: extractGameReviews,
    extractPendingRulings: extractPendingRulings,
    snapshotPlays: snapshotPlays,
    diffSnapshots: diffSnapshots,
    diffCounters: diffCounters,
    compareEntries: compareEntries,
    extractGameState: extractGameState,
    formatRunnersShort: formatRunnersShort,
    formatCountShort: formatCountShort,
    OUT_EVENTS: OUT_EVENTS,
    OS_PENDING_TYPES: OS_PENDING_TYPES,
  };
})(window);
