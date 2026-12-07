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

  /**
   * Parse an official ISO timestamp (e.g. a play's `about.startTime`) to epoch
   * milliseconds. Returns `null` when the value is missing or unparseable so the
   * caller can fall through to a more precise source instead of guessing.
   */
  function parseTime(iso) {
    if (!iso) return null;
    var ms = Date.parse(iso);
    return Number.isFinite(ms) ? ms : null;
  }

  /**
   * The moment an event took place, taken from the official payload — never the
   * moment we happened to retrieve it. A whole-play review uses the play's
   * `about.startTime`; a pitch-level review prefers the exact pitch's
   * `playEvents[i].startTime` when the payload carries it. `about.endTime` is
   * only a last-resort fallback because it is absent while a play is in progress
   * and only appears afterwards — sorting on it makes completed plays jump to a
   * new position, which is the "events moving all over the feed" bug.
   */
  function eventTimeFor(about, play, playIndex) {
    var pitchStart = (playIndex !== null && playIndex !== undefined)
      ? parseTime(play && play.playEvents && play.playEvents[playIndex]
        && play.playEvents[playIndex].startTime)
      : null;
    if (pitchStart != null) return pitchStart;
    var playStart = parseTime(about && about.startTime);
    if (playStart != null) return playStart;
    return parseTime(about && about.endTime);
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
  function extractGameReviews(feed) {
    if (!feed || !feed.liveData || !feed.liveData.plays) return [];
    var plays = feed.liveData.plays.allPlays || [];
    var gameData = feed.gameData || {};
    var awayAbbr = teamAbbr(gameData, 'away');
    var homeAbbr = teamAbbr(gameData, 'home');
    var gamePk = (gameData.game && gameData.game.pk) || (feed.gamePk || null);
    var counters = counterSnapshot(feed);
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

        var eventMs = eventTimeFor(about, play, d.playIndex);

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
          // Event time is the moment the play/pitch happened (official payload),
          // not when we polled. Sorting on this keeps the feed stable: an in-
          // progress challenge stays put when it resolves, and a later inning
          // always sits above an earlier one. `eventTime` is the epoch-ms sort
          // key; `timestamp` is its human-readable ISO form shown on the card.
          eventTime: eventMs != null ? eventMs : 0,
          timestamp: eventMs != null ? new Date(eventMs).toISOString() : (gameData.gameDate || ''),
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
        };

        if (d.playIndex !== null && d.playIndex !== undefined) {
          var events = play.playEvents || [];
          var ev = events[d.playIndex];
          if (ev) {
            if (ev.count) entry.countAfter = { balls: ev.count.balls, strikes: ev.count.strikes };
            if (typeof ev.pitchNumber === 'number') {
              entry.pitchCountBefore = Math.max(0, ev.pitchNumber - 1);
              entry.pitchNumber = ev.pitchNumber;
            }
          }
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
      events.forEach(function (ev, evIdx) {
        var type = ev && ev.details ? ev.details.eventType : null;
        if (!type || !OS_PENDING_TYPES[type]) return;
        out.push({
          id: String(gamePk) + ':' + about.atBatIndex + ':os:' + evIdx,
          gamePk: gamePk,
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning,
          halfInning: about.halfInning,
          atBatIndex: about.atBatIndex,
          category: 'os_pending',
          label: OS_PENDING_TYPES[type],
          reason: (ev.details && ev.details.description) || result.description ||
            'Official Scorer Ruling Pending',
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
          eventTime: (function () { var ms = eventTimeFor(about, play, null); return ms != null ? ms : 0; })(),
          timestamp: (function () { var ms = eventTimeFor(about, play, null); return ms != null ? new Date(ms).toISOString() : (gameData.gameDate || ''); })(),
          note: 'A pending official-scorer ruling decides how the play is charged; ' +
            'it never removes a run from the score.',
        });
      });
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
      gamePk: (gameData.game && gameData.game.pk) || null,
      awayAbbr: teamAbbr(gameData, 'away'),
      homeAbbr: teamAbbr(gameData, 'home'),
      plays: {},
    };
    plays.forEach(function (play, idx) {
      var about = play.about || {};
      var result = play.result || {};
      var key = String(about.atBatIndex === undefined ? idx : about.atBatIndex);
      var errorRunners = (Array.isArray(play.runners) ? play.runners : []).filter(function (r) {
        var mr = (r && r.details && r.details.movementReason) || '';
        return /error/i.test(mr);
      }).length;
      snap.plays[key] = {
        eventType: result.eventType || '',
        event: result.event || '',
        isOut: result.isOut === true,
        outs: (play.count && typeof play.count.outs === 'number') ? play.count.outs : null,
        description: result.description || '',
        rbi: typeof result.rbi === 'number' ? result.rbi : null,
        awayScore: typeof result.awayScore === 'number' ? result.awayScore : null,
        homeScore: typeof result.homeScore === 'number' ? result.homeScore : null,
        errors: errorRunners,
        inning: about.inning,
        halfInning: about.halfInning,
        // Official moment the play happened — used to time a scoring change by
        // the event, not by the poll that happened to observe it.
        startTime: about.startTime || null,
        batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
      };
    });
    return snap;
  }

  var OUT_EVENTS = {
    groundout: true, flyout: true, lineout: true, popout: true, strikeout: true,
    forceout: true, grounded_into_dp: true, sac_fly: true, sac_bunt: true,
    field_out: true, double_play: true, triple_play: true, fielders_choice_out: true,
  };

  /**
   * Diff two snapshots. Returns { changes: [], irregularities: [] }.
   * A change needs an observable reclassification; a description/RBI/score edit
   * without one is an irregularity that is surfaced, never silently applied.
   */
  function diffSnapshots(prev, next) {
    var changes = [];
    var irregularities = [];
    if (!prev || !next) return { changes: changes, irregularities: irregularities };

    Object.keys(next.plays).forEach(function (key) {
      var before = prev.plays[key];
      var after = next.plays[key];
      if (!before) return;
      var reclassified = before.eventType !== after.eventType ||
        (before.isOut !== after.isOut) ||
        (before.outs !== null && after.outs !== null && before.outs !== after.outs) ||
        (before.errors !== after.errors);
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
          category: 'scoring_change',
          label: 'Official Scoring Change',
          from: { event: before.event, eventType: before.eventType, isOut: before.isOut },
          to: { event: after.event, eventType: after.eventType, isOut: after.isOut },
          description: after.description,
          scoreActual: { away: after.awayScore, home: after.homeScore },
          // Time the change by the play that was reclassified, not by the poll
          // that observed it — so it stays put in the feed instead of jumping.
          eventTime: parseTime(after.startTime) != null ? parseTime(after.startTime) : 0,
          timestamp: parseTime(after.startTime) != null
            ? new Date(parseTime(after.startTime)).toISOString()
            : new Date().toISOString(),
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
          eventTime: parseTime(before.startTime || after.startTime) != null
            ? parseTime(before.startTime || after.startTime) : 0,
          timestamp: parseTime(before.startTime || after.startTime) != null
            ? new Date(parseTime(before.startTime || after.startTime)).toISOString()
            : new Date().toISOString(),
        });
      }
    });

    Object.keys(prev.plays).forEach(function (key) {
      if (next.plays[key]) return;
      irregularities.push({
        id: String(next.gamePk) + ':' + key + ':gone',
        gamePk: next.gamePk,
        awayAbbr: next.awayAbbr,
        homeAbbr: next.homeAbbr,
        atBatIndex: Number(key),
        category: 'irregularity',
        label: 'Play disappeared from payload',
        detail: 'Play ' + key + ' was present in the previous poll and is absent now.',
        eventTime: parseTime(prev.plays[key] && prev.plays[key].startTime) != null
          ? parseTime(prev.plays[key] && prev.plays[key].startTime) : 0,
        timestamp: parseTime(prev.plays[key] && prev.plays[key].startTime) != null
          ? new Date(parseTime(prev.plays[key] && prev.plays[key].startTime)).toISOString()
          : new Date().toISOString(),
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
    OUT_EVENTS: OUT_EVENTS,
    OS_PENDING_TYPES: OS_PENDING_TYPES,
  };
})(window);
