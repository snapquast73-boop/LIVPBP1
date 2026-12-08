/* ============================================================================
 * feed-order.js — one ordering rule for the Replay Feed, the game page's
 * review list and the persisted log.
 *
 * The feed used to sort on a single string `timestamp`, and different rows
 * filled that string from different clocks:
 *
 *   review rows         about.endTime || about.startTime        (official)
 *   official-scorer rows about.endTime || about.startTime       (official)
 *   scoring-change rows new Date().toISOString()                (observation)
 *
 * A play that happened at 7:31 PM could therefore be observed at 7:44 PM and
 * jump above a review from 7:40 PM — and since a re-render happened on every
 * poll, the list visibly reshuffled ("alerts moving all around the site").
 *
 * This module separates the two ideas the old code merged:
 *
 *   WHEN THE EVENT HAPPENED  — feed order. Official payload time when the
 *                              payload carries one (`about.startTime` /
 *                              `about.endTime`).
 *   WHEN WE SAW IT           — never used to order rows; kept as `firstSeen`
 *                              for the "observed" label and for diffing.
 *
 * Basis values a row may carry (`timestampBasis`):
 *   'official'  the time comes from the payload (about.startTime/endTime)
 *   'reported'  the feed learned of the event at that instant: an MLB scoring
 *               change published after the play, or a snapshot row whose play
 *               time the payload does not expose. Ranked with 'official' —
 *               it is the event's own time, not "when this browser looked".
 *   anything else / absent  no event time: sorted last, by firstSeen.
 *
 * Within one game, play order (`atBatIndex`) breaks ties, so two reviews that
 * share a start time cannot swap places between renders, and a later plate
 * appearance always sits above an earlier one.
 * ==========================================================================*/
(function (global) {
  'use strict';

  /** Parse an ISO instant or epoch ms; NaN when there is no usable value. */
  function ms(value) {
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    if (!value) return NaN;
    var t = Date.parse(String(value));
    return Number.isFinite(t) ? t : NaN;
  }

  function officialMs(row) {
    var start = ms(row && row.eventStart);
    if (Number.isFinite(start)) return start;
    return ms(row && row.eventEnd);
  }

  function reportedMs(row) {
    var direct = ms(row && row.eventAt);
    if (Number.isFinite(direct)) return direct;
    if (row && (row.timestampBasis === 'reported' || row.timestampBasis === 'official')) {
      return ms(row.timestamp);
    }
    return NaN;
  }

  /** Stable tie-break for rows that have no time at all. Deterministic across
   *  reloads (unlike Object key order or sort stability across engines). */
  function hash(str) {
    var h = 2166136261;
    var s = String(str || '');
    for (var i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  /**
   * Compare two feed rows for display: newest event first.
   * Returns a negative number when `a` belongs above `b`.
   */
  function compare(a, b) {
    if (a === b) return 0;
    var aTime = officialMs(a);
    var bTime = officialMs(b);
    var aExact = Number.isFinite(aTime);
    var bExact = Number.isFinite(bTime);
    if (!aExact) aTime = reportedMs(a);
    if (!bExact) bTime = reportedMs(b);

    var aGame = String(a && a.gamePk === undefined ? '' : a && a.gamePk);
    var bGame = String(b && b.gamePk === undefined ? '' : b && b.gamePk);
    var sameGame = aGame !== '' && aGame === bGame;

    // Within a game, a later plate appearance is a later event, whatever the
    // payload's clock resolution — that is what keeps rows from swapping.
    if (sameGame && a && b && a.playAnchored && b.playAnchored) {
      var aAb = Number(a.atBatIndex);
      var bAb = Number(b.atBatIndex);
      if (Number.isFinite(aAb) && Number.isFinite(bAb) && aAb !== bAb) {
        return bAb - aAb;
      }
    }

    // A row with an event time always sits above a row without one.
    if (aExact !== bExact) return aExact ? -1 : 1;

    if (Number.isFinite(aTime) || Number.isFinite(bTime)) {
      var ta = Number.isFinite(aTime) ? aTime : -Infinity;
      var tb = Number.isFinite(bTime) ? bTime : -Infinity;
      if (ta !== tb) return tb - ta;
    }

    // Same instant (pitch reviews share their play's clock): keep a fixed,
    // content-derived order rather than whichever object arrived first.
    var byId = String(a && a.id).localeCompare(String(b && b.id));
    if (byId !== 0) return byId;
    return hash(a && a.id) - hash(b && b.id);
  }

  /** Copy of `rows`, newest event first. Never mutates the input. */
  function sortRows(rows) {
    return (Array.isArray(rows) ? rows.slice() : []).sort(compare);
  }

  /** True when the row's time came from the live payload, not from us. */
  function isOfficialTime(row) {
    return Number.isFinite(officialMs(row));
  }

  /** True when the feed only knows when it learned of the event. */
  function isProvisional(row) {
    return !isOfficialTime(row) && Number.isFinite(reportedMs(row));
  }

  /** The instant used for display ("when"), and its basis. */
  function eventTime(row) {
    var official = officialMs(row);
    if (Number.isFinite(official)) {
      return { ms: official, basis: 'official', iso: new Date(official).toISOString() };
    }
    var reported = reportedMs(row);
    if (Number.isFinite(reported)) {
      return { ms: reported, basis: 'reported', iso: new Date(reported).toISOString() };
    }
    return { ms: NaN, basis: 'none', iso: '' };
  }

  /** "8:42:11 PM" — seconds included, because reviews are second-level news. */
  function clockText(isoStr) {
    var t = ms(isoStr);
    if (!Number.isFinite(t)) return '';
    try {
      return new Date(t).toLocaleTimeString(undefined, {
        hour: 'numeric', minute: '2-digit', second: '2-digit',
      });
    } catch (err) {
      return '';
    }
  }

  /**
   * Short "how long ago" used next to the clock. Computed from the event time,
   * so it describes the event, not the poll that found it.
   */
  function agoText(isoStr, nowMs) {
    var t = ms(isoStr);
    if (!Number.isFinite(t)) return '';
    var now = Number.isFinite(nowMs) ? nowMs : Date.now();
    var diff = Math.max(0, Math.round((now - t) / 1000));
    if (diff < 5) return 'just now';
    if (diff < 60) return diff + 's ago';
    if (diff < 3600) {
      var m = Math.floor(diff / 60);
      var s = diff % 60;
      return m + 'm' + (s ? ' ' + s + 's' : '') + ' ago';
    }
    if (diff < 86400) {
      var h = Math.floor(diff / 3600);
      var mm = Math.floor((diff % 3600) / 60);
      return h + 'h ' + String(mm).padStart(2, '0') + 'm ago';
    }
    var d = Math.floor(diff / 86400);
    return d + 'd ago';
  }

  /** One-line "when" label for a card: clock, basis and age. */
  function whenText(row, nowMs) {
    var t = eventTime(row);
    if (!t.iso) return '';
    var clock = clockText(t.iso);
    var ago = agoText(t.iso, nowMs);
    if (t.basis === 'official') return clock + ' · ' + ago;
    return clock + ' · ' + ago;
  }

  /**
   * Merge two copies of the same row (from storage, a server push or a rescan).
   *
   * - `firstSeen` is the earliest observation and is never overwritten.
   * - A row whose time is only "when we saw it" (a scoring change, an
   *   irregularity) keeps the *original* time: re-observing the same change on
   *   a later poll must not move it up the list. This is the jump that the feed
   *   showed before; the fix lives here so every caller gets it.
   * - A row whose time is official keeps the newest official time (the payload
   *   can fill in `endTime` after the play completes; the event itself has not
   *   moved).
   */
  function mergeRow(prev, next) {
    if (!prev) return next;
    if (!next) return prev;
    var merged = Object.assign({}, prev, next);
    merged.firstSeen = Math.min(
      Number.isFinite(ms(prev.firstSeen)) ? ms(prev.firstSeen) : Infinity,
      Number.isFinite(ms(next.firstSeen)) ? ms(next.firstSeen) : Infinity
    );
    if (!Number.isFinite(merged.firstSeen)) delete merged.firstSeen;

    var prevOfficial = isOfficialTime(prev);
    var nextOfficial = isOfficialTime(next);
    if (!nextOfficial && prevOfficial) {
      // Keep the official time the payload already gave us.
      merged.eventStart = prev.eventStart;
      merged.eventEnd = prev.eventEnd;
      merged.timestamp = prev.timestamp;
      merged.timestampBasis = prev.timestampBasis;
    } else if (!nextOfficial && !prevOfficial) {
      var prevT = ms(prev.timestamp);
      var nextT = ms(next.timestamp);
      if (Number.isFinite(prevT) && (!Number.isFinite(nextT) || prevT < nextT)) {
        merged.timestamp = prev.timestamp;
      }
    }
    return merged;
  }

  global.FeedOrder = {
    compare: compare,
    sortRows: sortRows,
    mergeRow: mergeRow,
    eventTime: eventTime,
    officialMs: officialMs,
    reportedMs: reportedMs,
    isOfficialTime: isOfficialTime,
    isProvisional: isProvisional,
    clockText: clockText,
    agoText: agoText,
    whenText: whenText,
  };
})(window);
