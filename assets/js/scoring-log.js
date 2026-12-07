/* ============================================================================
 * scoring-log.js — the Official Scoring section and its own persistent log.
 *
 * Kept deliberately SEPARATE from the Replay Feed / alert system:
 *
 *   - its own file, its own page element, its own storage key;
 *   - it reads its own copy of the game feed, so a problem in the alert path
 *     cannot empty this log, and a problem here cannot stop an alert;
 *   - it never calls ReplayFeed's chime, so logging a pending ruling or a
 *     scoring change can never make the alert sound fire or be swallowed.
 *
 * What it records, from the official payload only:
 *   1. Official Scorer Ruling Pending  — plays carrying the API's own
 *      `os_ruling_pending_primary` / `os_ruling_pending_prior` event types
 *      (description "Official Scorer Ruling Pending" in GET /api/v1/eventTypes),
 *      i.e. an at-bat that has not been scored yet;
 *   2. Official scoring changes       — a completed play whose official
 *      classification (result.eventType / result.isOut / outs / error
 *      movements) differs from the previous observation of that same play.
 *
 * Both are written to localStorage immediately, so a page refresh — or closing
 * the tab and coming back later — restores them. Records are never rewritten or
 * guessed: a pending ruling that later resolves is closed with its own final
 * classification and the time it was first seen, and the history stays.
 * ==========================================================================*/
(function (global) {
  'use strict';

  var STORE_KEY = 'livpbp_official_scoring_v1';
  var MAX_RECORDS = 600;
  var MAX_DAYS = 30;

  /* ------------------------------------------------------------ storage */

  function emptyStore() {
    return { v: 1, updatedAt: null, records: [] };
  }

  function readStore() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return emptyStore();
      var parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.records)) {
        console.warn('ScoringLog: malformed store dropped');
        return emptyStore();
      }
      return {
        v: 1,
        updatedAt: parsed.updatedAt || null,
        records: parsed.records.filter(function (r) {
          return r && typeof r === 'object' && typeof r.id === 'string';
        }),
      };
    } catch (err) {
      console.warn('ScoringLog: could not read store', err);
      return emptyStore();
    }
  }

  function writeStore(store) {
    try {
      var kept = { v: 1, updatedAt: new Date().toISOString(), records: trim(store.records) };
      localStorage.setItem(STORE_KEY, JSON.stringify(kept));
      return kept;
    } catch (err) {
      console.warn('ScoringLog: could not save store (quota?)', err);
      return store;
    }
  }

  /** Newest first, capped, and never dropping a record from a recent day. */
  function trim(records) {
    var sorted = UI.sortEvents(records);
    var days = {};
    var kept = [];
    for (var i = 0; i < sorted.length; i += 1) {
      var r = sorted[i];
      var day = String(r.date || (r.timestamp || '').slice(0, 10) || '');
      if (!days[day]) {
        if (Object.keys(days).length >= MAX_DAYS) continue;
        days[day] = true;
      }
      kept.push(r);
      if (kept.length >= MAX_RECORDS) break;
    }
    return kept;
  }

  function upsert(store, record) {
    var found = false;
    for (var i = 0; i < store.records.length; i += 1) {
      if (store.records[i].id === record.id) {
        // Keep the first-seen time; take the newest official content.
        store.records[i] = Object.assign({}, store.records[i], record, {
          firstSeenAt: store.records[i].firstSeenAt || record.firstSeenAt,
        });
        found = true;
        break;
      }
    }
    if (!found) store.records.push(record);
    return store;
  }

  /* --------------------------------------------------------- extraction */

  /**
   * Build the records for one game feed. Pure: it only reads the payload and
   * returns what it found, so the alert path can reuse it without side effects.
   */
  function recordsForGame(feed, scanDate) {
    var out = [];
    if (!feed || !feed.liveData || !feed.liveData.plays) return out;
    var gameData = feed.gameData || {};
    var plays = feed.liveData.plays.allPlays || [];
    var gamePk = (gameData.game && gameData.game.pk) || feed.gamePk || null;
    var away = ((gameData.teams || {}).away || {});
    var home = ((gameData.teams || {}).home || {});
    var awayAbbr = away.abbreviation || 'AWY';
    var homeAbbr = home.abbreviation || 'HOM';

    plays.forEach(function (play, idx) {
      var about = play.about || {};
      var result = play.result || {};
      var events = Array.isArray(play.playEvents) ? play.playEvents : [];
      var stamp = Reviews.eventTimeOf(about, gameData, null);
      var prev = idx > 0 ? plays[idx - 1] : null;
      var beforeScore = prev ? (prev.result || {}) : {};

      // 1. Official Scorer Ruling Pending — the API's own event types.
      events.forEach(function (ev, evIdx) {
        var type = ev && ev.details ? ev.details.eventType : null;
        if (!type || !Reviews.OS_PENDING_TYPES[type]) return;
        var pendingStillOpen = !result.eventType ||
          result.eventType === 'os_ruling_pending_primary' ||
          result.eventType === 'os_ruling_pending_prior';
        out.push({
          id: 'os:' + gamePk + ':' + about.atBatIndex + ':' + evIdx,
          kind: 'os_pending',
          kindLabel: 'Official Scorer Ruling Pending',
          gamePk: gamePk,
          date: scanDate || (stamp || '').slice(0, 10),
          awayAbbr: awayAbbr,
          homeAbbr: homeAbbr,
          inning: about.inning === undefined ? null : about.inning,
          halfInning: about.halfInning || '',
          atBatIndex: about.atBatIndex === undefined ? null : about.atBatIndex,
          batter: (play.matchup && play.matchup.batter && play.matchup.batter.fullName) || '',
          pitcher: (play.matchup && play.matchup.pitcher && play.matchup.pitcher.fullName) || '',
          officialWording: (ev.details && ev.details.description) || result.description || '',
          playDescription: result.description || '',
          eventType: type,
          open: pendingStillOpen,
          resolvedAs: pendingStillOpen ? '' : (result.event || ''),
          scoreBefore: {
            away: typeof beforeScore.awayScore === 'number' ? beforeScore.awayScore : null,
            home: typeof beforeScore.homeScore === 'number' ? beforeScore.homeScore : null,
          },
          scoreAfter: {
            away: typeof result.awayScore === 'number' ? result.awayScore : null,
            home: typeof result.homeScore === 'number' ? result.homeScore : null,
          },
          timestamp: stamp,
          firstSeenAt: new Date().toISOString(),
          observedAt: new Date().toISOString(),
        });
      });
    });
    return out;
  }

  /**
   * Turn consecutive play snapshots into scoring-change records. `prev` and
   * `next` are Reviews.snapshotPlays() snapshots for the same game.
   */
  function changesFromSnapshots(prev, next, scanDate) {
    var out = [];
    if (!prev || !next) return out;
    var diff = Reviews.diffSnapshots(prev, next);
    diff.changes.forEach(function (change) {
      out.push({
        id: change.id,
        kind: 'scoring_change',
        kindLabel: 'Official Scoring Change',
        gamePk: change.gamePk,
        date: scanDate || (change.timestamp || '').slice(0, 10),
        awayAbbr: change.awayAbbr,
        homeAbbr: change.homeAbbr,
        inning: change.inning === undefined ? null : change.inning,
        halfInning: change.halfInning || '',
        atBatIndex: change.atBatIndex,
        batter: change.batter || '',
        pitcher: '',
        officialWording: change.description || '',
        playDescription: change.description || '',
        initialCall: (change.from && change.from.event) || '',
        finalRuling: (change.to && change.to.event) || '',
        eventType: (change.to && change.to.eventType) || '',
        open: false,
        scoreAfter: change.scoreActual || { away: null, home: null },
        timestamp: change.timestamp || null,
        firstSeenAt: new Date().toISOString(),
        observedAt: new Date().toISOString(),
      });
    });
    return out;
  }

  /* ------------------------------------------------------------- public */

  /**
   * Record one scan's findings. `pending` and `changes` are arrays from the
   * functions above. Returns the saved store (never throws).
   */
  function record(pending, changes) {
    var store = readStore();
    (changes || []).forEach(function (row) { upsert(store, row); });
    (pending || []).forEach(function (row) {
      // A pending record that was open and is now closed keeps its history.
      var existing = null;
      for (var i = 0; i < store.records.length; i += 1) {
        if (store.records[i].id === row.id) { existing = store.records[i]; break; }
      }
      if (existing && existing.open === false && row.open === true) {
        // Already seen as resolved: do not reopen it from a stale feed.
        row = Object.assign({}, row, {
          open: false,
          resolvedAs: existing.resolvedAs,
          resolvedSeenAt: existing.resolvedSeenAt,
        });
      }
      if (existing && existing.open !== false && row.open === false) {
        row.resolvedSeenAt = new Date().toISOString();
      }
      upsert(store, row);
    });
    return writeStore(store);
  }

  function allRecords() {
    return UI.sortEvents(readStore().records);
  }

  function cleared() {
    var store = emptyStore();
    writeStore(store);
    return store;
  }

  /* -------------------------------------------------------------- render */

  function fmtScore(score) {
    if (!score || (score.away === null && score.home === null)) return '';
    return (score.away === null ? '' : score.away) + '–' +
      (score.home === null ? '' : score.home);
  }

  function stamp(iso) {
    if (!iso) return '<span class="muted">time not published</span>';
    return UI.isToday(iso) ? UI.formatClock(iso) : UI.formatStamp(iso);
  }

  function card(row) {
    var bits = [];
    if (row.inning !== null && row.inning !== undefined) {
      bits.push(UI.inningLabel(row.inning, row.halfInning));
    }
    if (row.batter) bits.push(row.batter + (row.pitcher ? ' vs ' + row.pitcher : ''));
    var feedLink = row.gamePk
      ? ' · <a href="https://statsapi.mlb.com/api/v1.1/game/' + encodeURIComponent(row.gamePk) +
        '/feed/live" target="_blank" rel="noopener">MLB feed</a>'
      : '';
    var body;
    if (row.kind === 'scoring_change') {
      body = '<div class="os-row"><span class="stat-lbl">Initial call</span><span>' +
          UI.esc(row.initialCall || '') + '</span></div>' +
        '<div class="os-row"><span class="stat-lbl">Final ruling</span><span>' +
          UI.esc(row.finalRuling || '') + '</span></div>' +
        '<div class="os-row"><span class="stat-lbl">Score after play</span><span>' +
          UI.esc(fmtScore(row.scoreAfter)) + '</span></div>';
    } else {
      body = '<div class="os-wording">' + UI.esc(row.officialWording || '') + '</div>' +
        '<div class="os-row"><span class="stat-lbl">Status</span><span>' +
          (row.open ? 'Pending — how the play is charged is not decided yet'
            : 'Resolved as ' + UI.esc(row.resolvedAs || '—')) + '</span></div>' +
        '<div class="os-row"><span class="stat-lbl">Score before / after</span><span>' +
          UI.esc(fmtScore(row.scoreBefore) || '—') + ' → ' +
          UI.esc(fmtScore(row.scoreAfter) || '—') + '</span></div>';
    }
    return '<article class="feed-card os-card' + (row.open ? ' os-open' : '') + '">' +
      '<div class="feed-card-head">' +
        '<div><span class="event-time">' + stamp(row.timestamp) + '</span>' +
          '<strong>' + UI.esc(row.awayAbbr) + ' @ ' + UI.esc(row.homeAbbr) + '</strong>' +
          (bits.length ? '<span class="muted"> · ' + UI.esc(bits.join(' · ')) + '</span>' : '') +
        '</div>' +
        '<div><span class="pill ' + (row.open ? 'pill-review' : 'pill-final') + '">' +
          UI.esc(row.kindLabel) + '</span></div>' +
      '</div>' + body +
      '<div class="muted small">First seen ' + UI.esc(UI.formatStamp(row.firstSeenAt)) +
        ' · <a href="game.html?gamePk=' + encodeURIComponent(row.gamePk) + '">Open game →</a>' +
        feedLink + '</div>' +
    '</article>';
  }

  /**
   * Render the whole section into an element. It owns its own markup, so the
   * page only needs one empty container.
   */
  function render(el) {
    if (!el) return;
    var rows = allRecords();
    var pending = rows.filter(function (r) { return r.kind === 'os_pending'; });
    var changes = rows.filter(function (r) { return r.kind === 'scoring_change'; });
    var open = pending.filter(function (r) { return r.open; });

    var stats = [
      ['Pending rulings', pending.length, open.length ? open.length + ' open' : ''],
      ['Scoring changes', changes.length, ''],
    ];
    var html = '<div class="os-head">' +
      '<div><h2 class="os-title">Official Scoring</h2>' +
      '<p class="muted small">Pending rulings and scoring changes, logged separately from the ' +
      'Replay Feed and the alert sound. Stored in this browser, so it survives a refresh.</p></div>' +
      '<div class="os-actions"><button class="btn btn-ghost" id="os-clear-btn" ' +
      'title="Clear this browser’s Official Scoring log">Clear log</button></div></div>';

    html += '<div class="reviews-summary-bar">' + stats.map(function (s) {
      return '<div class="stat-box"><div class="stat-val">' + s[1] + '</div>' +
        '<div class="stat-lbl">' + UI.esc(s[0]) + '</div></div>';
    }).join('') + '</div>';

    if (!rows.length) {
      html += '<div class="empty-state">Nothing logged yet. Pending official-scorer rulings ' +
        '(an at-bat not yet scored) and scoring changes appear here the moment the MLB feed ' +
        'reports them.</div>';
    } else {
      if (open.length) {
        html += '<h3 class="os-sub">Open now</h3><div class="feed-list">' +
          open.map(card).join('') + '</div>';
      }
      var rest = rows.filter(function (r) { return open.indexOf(r) === -1; });
      if (rest.length) {
        html += '<h3 class="os-sub">Log</h3><div class="feed-list">' +
          rest.map(card).join('') + '</div>';
      }
    }
    el.innerHTML = html;
    var clearBtn = el.querySelector('#os-clear-btn');
    if (clearBtn) {
      clearBtn.addEventListener('click', function () {
        if (typeof window.confirm === 'function' &&
          !window.confirm('Clear the Official Scoring log stored in this browser?')) return;
        cleared();
        render(el);
      });
    }
  }

  global.ScoringLog = {
    STORE_KEY: STORE_KEY,
    readStore: readStore,
    writeStore: writeStore,
    recordsForGame: recordsForGame,
    changesFromSnapshots: changesFromSnapshots,
    record: record,
    allRecords: allRecords,
    cleared: cleared,
    render: render,
  };
})(window);
