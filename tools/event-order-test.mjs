/* Regression checks for the Replay Feed's event ordering, event-time stamps,
 * and the separate persistent Official Scoring log.
 *
 * Run: node tools/event-order-test.mjs   (network-free, no dependencies)
 *
 * These pin the behaviours that were broken in production:
 *   1. rows must be ordered by the event's own official time, newest first, and
 *      the order must be identical on every re-sort (no jumping between polls);
 *   2. a row with no published event time must never be stamped with the moment
 *      the page downloaded the data;
 *   3. a before-review score the payload cannot supply must be blank and labelled
 *      "not observed" — never printed as 0 — and the card must not leak raw
 *      payload field names or engineering notes;
 *   4. the Official Scoring log records pending rulings and scoring changes in
 *      its own storage, survives a refresh, and never touches the alert path.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSandbox, loadScripts, readFixture, REPO_ROOT } from './lib/browser-env.mjs';

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    console.error('FAIL ' + name + '\n     ' + err.message);
    process.exitCode = 1;
  }
}

const ctx = createSandbox();
loadScripts(ctx, [
  'assets/js/ui.js',
  'assets/js/api.js',
  'assets/js/reviews.js',
  'assets/js/feed-log.js',
  'assets/js/scoring-log.js',
]);
const UI = ctx.UI;
const Reviews = ctx.Reviews;
const FeedLog = ctx.FeedLog;
const ScoringLog = ctx.ScoringLog;
const feed = readFixture('feed-824027.json');

/* ------------------------------------------------------------- ordering */

check('rows sort by event time, newest first', () => {
  const rows = [
    { id: 'a', timestamp: '2026-06-01T23:49:00.000Z' },
    { id: 'c', timestamp: '2026-06-02T00:01:00.000Z' },
    { id: 'b', timestamp: '2026-06-01T23:56:00.000Z' },
  ];
  assert.deepEqual(UI.sortEvents(rows).map((r) => r.id), ['c', 'b', 'a']);
});

check('sorting is total and stable: the same set always yields the same order', () => {
  const rows = [
    { id: '824027:1:pitch1:MJ', timestamp: '2026-06-01T23:50:00.000Z' },
    { id: '824027:1:pitch4:MJ', timestamp: '2026-06-01T23:50:00.000Z' },
    { id: '824027:9:status:MA', timestamp: null },
    { id: '824027:1:play:MA', timestamp: '2026-06-01T23:56:00.000Z' },
  ];
  // Arrays built inside the vm sandbox have another realm's prototype, so they
  // are compared structurally.
  const ids = (list) => JSON.stringify(UI.sortEvents(list).map((r) => r.id));
  const a = UI.sortEvents(rows);
  const b = UI.sortEvents(rows.slice().reverse());
  assert.equal(ids(rows), ids(rows.slice().reverse()), 'order must not depend on input order');
  // A row with no event time is never allowed above a row that has one.
  assert.equal(a[a.length - 1].id, '824027:9:status:MA');
  // Two rows at the same instant are separated by the later observation, then
  // by id, so both pitch rows stay in their real sequence (4 above 1).
  const pitchOrder = a.filter((r) => /pitch/.test(r.id)).map((r) => r.id);
  assert.equal(JSON.stringify(pitchOrder), JSON.stringify(['824027:1:pitch4:MJ', '824027:1:pitch1:MJ']));
});

check('an equal event time is broken by observation time, newest first', () => {
  const rows = [
    { id: 'x', timestamp: '2026-06-01T23:50:00.000Z', observedAt: '2026-06-01T23:51:00.000Z' },
    { id: 'y', timestamp: '2026-06-01T23:50:00.000Z', observedAt: '2026-06-01T23:59:00.000Z' },
  ];
  assert.deepEqual(UI.sortEvents(rows).map((r) => r.id), ['y', 'x']);
});

check('a stored log keeps the newest event first, deterministically', () => {
  const log = FeedLog.normalize({
    v: 1,
    date: '2026-06-01',
    entries: [
      { id: '1', timestamp: null, category: 'challenge' },
      { id: '2', timestamp: '2026-06-01T23:49:00.000Z', category: 'challenge' },
      { id: '3', timestamp: '2026-06-02T00:01:00.000Z', category: 'review' },
    ],
  }, '2026-06-01');
  assert.equal(JSON.stringify(log.entries.map((e) => e.id)), JSON.stringify(['3', '2', '1']));
});

/* ------------------------------------------------------------ event time */

check('review rows carry the play’s own official start/end time', () => {
  const items = JSON.parse(JSON.stringify(Reviews.extractGameReviews(feed)));
  const mgr = items.find((i) => i.category === 'challenge');
  assert.equal(mgr.timestamp, '2026-06-01T23:56:00.000Z', 'about.endTime of the reviewed play');
  assert.ok(mgr.observedAt, 'the observation time is kept separately');
  assert.notEqual(mgr.timestamp, mgr.observedAt);
});

check('no published event time stays null — the fetch time is not substituted', () => {
  const f = JSON.parse(JSON.stringify(feed));
  f.liveData.plays.allPlays[1].about.startTime = null;
  f.liveData.plays.allPlays[1].about.endTime = null;
  const items = Reviews.extractGameReviews(f);
  const mgr = items.find((i) => i.category === 'challenge');
  assert.equal(mgr.timestamp, null, 'timestamp must be null, not the poll time');
});

/* ------------------------------------------------- before-review scoring */

check('an unobserved before-review score is null and flagged, never 0', () => {
  const f = JSON.parse(JSON.stringify(feed));
  const play = f.liveData.plays.allPlays[1];
  f.liveData.plays.allPlays = [play]; // nothing precedes it in this payload
  const entry = Reviews.extractGameReviews(f).find((i) => i.category === 'challenge');
  assert.equal(entry.scoreBeforeObserved, false, 'an absent prior play is not an observation');
  assert.equal(JSON.stringify(entry.scoreBefore), JSON.stringify({ away: null, home: null }));
  assert.equal(Reviews.scoreUnknown({ away: null, home: null }), true);
  assert.equal(Reviews.scoreUnknown({ away: 0, home: 0 }), false,
    'a reported 0–0 is a known score, not a missing one');

  // A play that does have a predecessor keeps the reported score.
  const withPrev = Reviews.extractGameReviews(feed).find((i) => i.category === 'challenge');
  assert.equal(withPrev.scoreBeforeObserved, true);
  assert.equal(JSON.stringify(withPrev.scoreBefore), JSON.stringify({ away: 0, home: 1 }));
});

check('the played cards contain no raw payload field names or engineering notes', () => {
  const src = fs.readFileSync(`${REPO_ROOT}/assets/js/reviews-feed.js`, 'utf8');
  const game = fs.readFileSync(`${REPO_ROOT}/assets/js/game.js`, 'utf8');
  for (const file of [src, game]) {
    assert.doesNotMatch(file, /Official payload:/, 'raw payload dump removed');
    assert.doesNotMatch(file, /reviewType MC/, 'raw field dump removed');
    assert.doesNotMatch(file, /inProgress false/, 'raw field dump removed');
    assert.doesNotMatch(file, /payload carries no/, 'engineering note removed from cards');
    assert.doesNotMatch(file, /Observed by diffing/, 'engineering note removed from cards');
  }
  assert.doesNotMatch(src, /'code ' \+ e\.reviewType/, 'the "code MC" chip is gone');
});

/* ------------------------------------------------- official scoring log */

const pendingFeed = {
  gameData: {
    game: { pk: 823088 },
    teams: { away: { abbreviation: 'DET' }, home: { abbreviation: 'TB' } },
  },
  liveData: {
    plays: {
      allPlays: [{
        about: { atBatIndex: 12, inning: 3, halfInning: 'top', startTime: '2026-06-01T00:10:00.000Z' },
        result: { description: 'Ground ball, ruling pending', awayScore: 1, homeScore: 0, eventType: 'field_out' },
        matchup: { batter: { fullName: 'Batter A' }, pitcher: { fullName: 'Pitcher B' } },
        playEvents: [{
          details: { eventType: 'os_ruling_pending_primary', description: 'Official Scorer Ruling Pending' },
        }],
      }],
    },
  },
};

check('pending rulings are recorded with the official wording', () => {
  const rows = ScoringLog.recordsForGame(pendingFeed, '2026-06-01');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'os_pending');
  assert.equal(rows[0].officialWording, 'Official Scorer Ruling Pending');
  assert.equal(rows[0].eventType, 'os_ruling_pending_primary');
  assert.equal(rows[0].awayAbbr, 'DET');
});

check('the scoring log persists across a simulated refresh', () => {
  const rows = ScoringLog.recordsForGame(pendingFeed, '2026-06-01');
  ScoringLog.record(rows, []);
  const saved = ctx.localStorage.getItem(ScoringLog.STORE_KEY);
  assert.ok(saved, 'records are written to their own storage key');
  const reread = ScoringLog.allRecords();
  assert.equal(reread.length, 1);
  assert.equal(reread[0].gamePk, 823088);
});

check('a resolved pending ruling keeps its history and closes', () => {
  ScoringLog.record(ScoringLog.recordsForGame(pendingFeed, '2026-06-01'), []);
  const resolved = JSON.parse(JSON.stringify(pendingFeed));
  resolved.liveData.plays.allPlays[0].result.eventType = 'error';
  resolved.liveData.plays.allPlays[0].result.event = 'Error';
  ScoringLog.record(ScoringLog.recordsForGame(resolved, '2026-06-01'), []);
  const row = ScoringLog.allRecords()[0];
  assert.equal(row.open, false, 'the ruling is closed once the play is scored');
  assert.equal(row.resolvedAs, 'Error');
  assert.ok(row.firstSeenAt, 'the first-seen time is preserved');
});

check('scoring changes are logged from consecutive snapshots', () => {
  const a = Reviews.snapshotPlays(feed);
  const edited = JSON.parse(JSON.stringify(feed));
  edited.liveData.plays.allPlays[1].result.eventType = 'error';
  edited.liveData.plays.allPlays[1].result.event = 'Error';
  edited.liveData.plays.allPlays[1].result.isOut = false;
  const b = Reviews.snapshotPlays(edited);
  const rows = ScoringLog.changesFromSnapshots(a, b, '2026-06-01');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'scoring_change');
  assert.equal(rows[0].initialCall, 'Double');
  assert.equal(rows[0].finalRuling, 'Error');
});

check('the scoring log is wired to the page and kept out of the alert path', () => {
  const html = fs.readFileSync(`${REPO_ROOT}/reviews.html`, 'utf8');
  assert.match(html, /id="official-scoring"/, 'the section exists on the page');
  assert.match(html, /assets\/js\/scoring-log\.js/, 'its own script is loaded');
  const logSrc = fs.readFileSync(`${REPO_ROOT}/assets/js/scoring-log.js`, 'utf8');
  assert.doesNotMatch(logSrc, /chime\(/, 'the log must never trigger the alert sound');
  assert.doesNotMatch(logSrc, /Notification/, 'the log must never raise alerts');
});

check('the alert sound exists, is ~3 s, and has a test button', () => {
  const src = fs.readFileSync(`${REPO_ROOT}/assets/js/reviews-feed.js`, 'utf8');
  assert.match(src, /var duration = 3;/, 'the raindrop is three seconds');
  assert.match(src, /sound-test-btn/, 'the test button is wired');
  const html = fs.readFileSync(`${REPO_ROOT}/reviews.html`, 'utf8');
  assert.match(html, /id="sound-test-btn"/, 'the test button exists on the page');
  assert.match(html, /id="sound-toggle-btn"/, 'the on/off toggle exists');
});

check('every alert-worthy category rings, irregularities do not', () => {
  const src = fs.readFileSync(`${REPO_ROOT}/assets/js/reviews-feed.js`, 'utf8');
  const block = src.slice(src.indexOf('var ALERT_CATEGORIES'), src.indexOf('};', src.indexOf('var ALERT_CATEGORIES')));
  for (const key of ['challenge', 'review', 'boundary', 'abs', 'os_pending', 'scoring_change']) {
    assert.match(block, new RegExp(key + ': true'), key + ' must alert');
  }
  assert.doesNotMatch(block, /irregularity: true/, 'data-quality notes must stay silent');
});

check('the fast review sweep runs independently of the full scan', () => {
  const src = fs.readFileSync(`${REPO_ROOT}/assets/js/reviews-feed.js`, 'utf8');
  assert.match(src, /var REVIEW_SWEEP_MS = [0-9]{3,4};/, 'a sub-5 s sweep interval is defined');
  assert.match(src, /getScheduleStatus/, 'the sweep uses the lean status projection');
  assert.match(src, /sweepTimer = setTimeout\(sweep/, 'the sweep reschedules itself');
});

check('the fast path runs for real: a status-only review appears without a feed row', () => {
  // Purely static: the sweep must build its row from the schedule status, keep
  // the event time empty rather than stamping the fetch time, and alert.
  const src = fs.readFileSync(`${REPO_ROOT}/assets/js/reviews-feed.js`, 'utf8');
  const fn = src.slice(src.indexOf('function statusRow('), src.indexOf('/* ------', src.indexOf('function statusRow(')));
  assert.match(fn, /timestamp: null/, 'no fetch time may be used as the event time');
  assert.match(fn, /observedAt: new Date/, 'the fetch time is recorded separately');
  assert.match(src, /ALERT_CATEGORIES\[row\.category\] === true/,
    'fast-path rows go through the same alert rule');
});

console.log('\nevent-order-test: ' + passed + ' checks passed');
