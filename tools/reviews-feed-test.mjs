/* Deterministic, network-free checks for the Replay Feed's persistence and
 * merge helpers (assets/js/feed-log.js + assets/js/reviews.js).
 * Run: node tools/reviews-feed-test.mjs */
import assert from 'node:assert/strict';
import { createSandbox, loadScripts, readFixture } from './lib/browser-env.mjs';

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
loadScripts(ctx, ['assets/js/ui.js', 'assets/js/feed-order.js', 'assets/js/api.js',
  'assets/js/reviews.js', 'assets/js/feed-log.js']);
const FeedLog = ctx.FeedLog;
const Reviews = ctx.Reviews;
const Order = ctx.FeedOrder;
const feed = readFixture('feed-824027.json');

// An official event time is `eventStart`/`eventEnd` (from the payload). A row
// with only `timestamp` + timestampBasis 'reported' was learned later (a
// scoring change). The persisted `timestamp` legacy field alone is not an
// event time any more — that is precisely the ambiguity this suite guards.
function row(id, time, extra) {
  return Object.assign({
    id,
    eventStart: time,
    eventEnd: time,
    timestampBasis: 'official',
    timestamp: time,
    category: 'challenge',
    label: 'Manager Challenge',
  }, extra || {});
}

check('normalize drops malformed rows and sorts newest first', () => {
  const log = FeedLog.normalize({
    v: 1,
    date: '2026-06-01',
    entries: [
      row('a', '2026-06-01T10:00:00Z'),
      { id: 42 },
      null,
      row('b', '2026-06-01T12:00:00Z'),
      row('a', '2026-06-01T10:00:00Z'),
    ],
  }, '2026-06-01');
  assert.equal(log.entries.length, 2);
  assert.equal(log.entries[0].id, 'b');
  assert.equal(log.v, 1);
});

check('merge is idempotent and keeps the newest copy of a row', () => {
  const a = FeedLog.normalize({
    v: 1, date: '2026-06-01',
    entries: [row('x', '2026-06-01T10:00:00Z', { outcome: 'Under Review' })],
  }, '2026-06-01');
  const b = FeedLog.normalize({
    v: 1, date: '2026-06-01',
    entries: [row('x', '2026-06-01T10:05:00Z', { outcome: 'Overturned' })],
  }, '2026-06-01');
  const merged = FeedLog.mergeLogs(a, b);
  assert.equal(merged.entries.length, 1);
  assert.equal(merged.entries[0].outcome, 'Overturned', 'newest state of the row wins');
  const again = FeedLog.mergeLogs(merged, merged);
  assert.equal(again.entries.length, 1);
});

check('a date log round-trips through localStorage', () => {
  const log = FeedLog.normalize({
    v: 1, date: '2026-06-01',
    entries: [row('one', '2026-06-01T11:00:00Z')],
    snapshots: { 824027: { gamePk: 824027, plays: {} } },
  }, '2026-06-01');
  FeedLog.saveDate('2026-06-01', log);
  const back = FeedLog.loadDate('2026-06-01');
  assert.equal(back.entries.length, 1);
  assert.equal(back.entries[0].id, 'one');
  assert.equal(back.snapshots['824027'].gamePk, 824027);
});

check('the row cap is enforced', () => {
  const entries = [];
  for (let i = 0; i < 600; i += 1) entries.push(row('r' + i, '2026-06-01T10:00:' + String(i % 60).padStart(2, '0') + 'Z'));
  const log = FeedLog.normalize({ v: 1, date: '2026-06-01', entries }, '2026-06-01');
  assert.equal(log.entries.length, FeedLog.MAX_ROWS);
});

check('review entries survive a JSON round-trip intact (refresh restores rows)', () => {
  const items = Reviews.extractGameReviews(feed);
  const log = FeedLog.normalize({ v: 1, date: '2026-06-01', entries: items }, '2026-06-01');
  FeedLog.saveDate('2026-06-01', log);
  const restored = FeedLog.loadDate('2026-06-01');
  assert.equal(restored.entries.length, items.length);
  const restoredIds = restored.entries.map((e) => e.id).sort();
  assert.equal(JSON.stringify(restoredIds), JSON.stringify(items.map((e) => e.id).sort()));
});

check('snapshots from one game do not collide with another game', () => {
  const snapA = Reviews.snapshotPlays(feed);
  const feedB = JSON.parse(JSON.stringify(feed));
  feedB.gameData.game.pk = 555;
  const snapB = Reviews.snapshotPlays(feedB);
  const store = {};
  store[String(snapA.gamePk)] = snapA;
  store[String(snapB.gamePk)] = snapB;
  assert.equal(Object.keys(store).length, 2);
  const diff = Reviews.diffSnapshots(store['555'], snapB);
  assert.equal(diff.changes.length, 0);
});

/* ------------------------------------------------ ordering (feed-order.js) */

check('rows are ordered by event time, not by when they were observed', () => {
  // 7:31 PM play observed at 7:44 PM must not jump above a 7:40 PM play.
  const play = row('play-731', '2026-06-01T23:31:00.000Z');
  const observation = {
    id: 'change-744',
    timestampBasis: 'reported',
    timestamp: '2026-06-01T23:44:00.000Z',
    category: 'scoring_change',
    label: 'Official Scoring Change',
  };
  const later = row('play-740', '2026-06-01T23:40:00.000Z');
  const sorted = Order.sortRows([observation, play, later]).map((r) => r.id);
  assert.equal(JSON.stringify(sorted), JSON.stringify(['play-740', 'play-731', 'change-744']));
});

check('official event time always outranks a reported (observed) time', () => {
  const official = row('a', '2026-06-01T20:00:00.000Z');
  const reported = {
    id: 'b', timestampBasis: 'reported', timestamp: '2026-06-01T22:00:00.000Z',
    category: 'scoring_change',
  };
  assert.equal(Order.sortRows([reported, official])[0].id, 'a');
  assert.equal(Order.isOfficialTime(official), true);
  assert.equal(Order.isProvisional(reported), true);
});

check('a later plate appearance sorts above an earlier one in the same game', () => {
  const sameClock = '2026-06-01T23:45:00.000Z'; // payload clock resolution tie
  const a = row('atbat-4', sameClock, { gamePk: 824027, atBatIndex: 4, playAnchored: true });
  const b = row('atbat-5', sameClock, { gamePk: 824027, atBatIndex: 5, playAnchored: true });
  assert.equal(Order.sortRows([a, b])[0].id, 'atbat-5');
});

check('re-observing a scoring change does not move it up the list', () => {
  const first = {
    id: '824027:12:score', category: 'scoring_change', timestampBasis: 'reported',
    timestamp: '2026-06-01T23:20:00.000Z', firstSeen: Date.parse('2026-06-01T23:20:00.000Z'),
  };
  const laterPoll = Object.assign({}, first, {
    timestamp: '2026-06-01T23:59:00.000Z', firstSeen: Date.parse('2026-06-01T23:59:00.000Z'),
  });
  const merged = Order.mergeRow(first, laterPoll);
  assert.equal(merged.timestamp, '2026-06-01T23:20:00.000Z', 'the event keeps its original time');
  assert.equal(merged.firstSeen, Date.parse('2026-06-01T23:20:00.000Z'), 'firstSeen is never overwritten');
});

check('two rows with no time at all still have a stable order', () => {
  const x = { id: 'x', category: 'irregularity' };
  const y = { id: 'y', category: 'irregularity' };
  const firstRender = Order.sortRows([x, y]).map((r) => r.id).join(',');
  const secondRender = Order.sortRows([y, x]).map((r) => r.id).join(',');
  assert.equal(firstRender, secondRender);
});

check('the parser stamps review rows with the payload play clock', () => {
  const items = Reviews.extractGameReviews(feed);
  for (const item of items) {
    assert.equal(item.timestampBasis, 'official', item.id);
    assert.equal(item.timestamp, item.eventStart || item.eventEnd);
    assert.match(item.eventStart, /^2026-06-0\dT/);
  }
  // The first plate appearance of a game has no earlier play: the before-score
  // was never observed and must not be reported as 0-0.
  const firstPlay = Reviews.extractPendingRulings(feed);
  assert.ok(Array.isArray(firstPlay));
});

check('an unobserved before-score is null, not a made-up 0-0', () => {
  const f = JSON.parse(JSON.stringify(feed));
  const review = JSON.parse(JSON.stringify(f.plays || {}));
  void review;
  const only = { gameData: f.gameData, liveData: { plays: { allPlays: [f.liveData.plays.allPlays[1]] } } };
  only.liveData.plays.allPlays[0].reviewDetails = f.liveData.plays.allPlays[1].reviewDetails;
  const entry = Reviews.extractGameReviews(only)[0];
  assert.equal(entry.scoreBefore.away, null);
  assert.equal(entry.scoreBefore.home, null);
  assert.equal(Reviews.hasScore(entry.scoreBefore), false);
});

console.log('\nreviews-feed-test: ' + passed + ' checks passed');
