/* Deterministic, network-free checks for the Replay Feed's persistence and
 * merge helpers (assets/js/feed-log.js + assets/js/reviews.js).
 * Run: node tools/reviews-feed-test.mjs */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
loadScripts(ctx, ['assets/js/ui.js', 'assets/js/api.js', 'assets/js/reviews.js', 'assets/js/feed-log.js']);
const FeedLog = ctx.FeedLog;
const Reviews = ctx.Reviews;
const feed = readFixture('feed-824027.json');

function row(id, timestamp, extra) {
  return Object.assign({ id, timestamp, timestampSource: timestamp ? 'about.endTime' : null,
    category: 'challenge', label: 'Manager Challenge' }, extra || {});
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

check('event time, not retrieval time, controls feed order', () => {
  const log = FeedLog.normalize({
    v: 1, date: '2026-06-01',
    entries: [
      row('retrieved-later', '2026-06-01T10:00:00Z', { observedAt: '2026-06-01T12:00:00Z' }),
      row('happened-later', '2026-06-01T11:00:00Z', { observedAt: '2026-06-01T11:01:00Z' }),
      row('no-event-time', null, { observedAt: '2026-06-01T12:30:00Z' }),
    ],
  }, '2026-06-01');
  assert.equal(JSON.stringify(log.entries.map((entry) => entry.id)),
    JSON.stringify(['happened-later', 'retrieved-later', 'no-event-time']));
});

check('duplicate event updates prefer the latest observed payload without changing event order', () => {
  const log = FeedLog.mergeLogs(
    { v: 1, date: '2026-06-01', entries: [row('review', '2026-06-01T10:00:00Z', {
      observedAt: '2026-06-01T10:00:01Z', outcome: 'Under Review',
    })] },
    { v: 1, date: '2026-06-01', entries: [row('review', '2026-06-01T10:00:00Z', {
      observedAt: '2026-06-01T10:02:00Z', outcome: 'Overturned',
    })] },
  );
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].outcome, 'Overturned');
  assert.equal(log.entries[0].timestamp, '2026-06-01T10:00:00Z');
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
  assert.equal(merged.entries[0].outcome, 'Overturned');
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

check('review timestamps use official play time and missing prior score stays unknown', () => {
  const items = Reviews.extractGameReviews(feed);
  const firstPlayReview = items.find((entry) => entry.atBatIndex === 0);
  assert.equal(firstPlayReview.timestamp, feed.liveData.plays.allPlays[0].about.endTime);
  assert.equal(firstPlayReview.timestampSource, 'about.endTime');
  assert.equal(JSON.stringify(firstPlayReview.scoreBefore), JSON.stringify({ away: null, home: null }));
  assert.ok(firstPlayReview.observedAt);
  assert.notEqual(firstPlayReview.timestamp, firstPlayReview.observedAt);

  const withoutEventTime = JSON.parse(JSON.stringify(feed));
  delete withoutEventTime.liveData.plays.allPlays[0].about.endTime;
  delete withoutEventTime.liveData.plays.allPlays[0].about.startTime;
  const gameDate = withoutEventTime.gameData.gameDate;
  assert.ok(gameDate, 'fixture has a game-date value to prove it is not used as play time');
  const unknownTime = Reviews.extractGameReviews(withoutEventTime)
    .find((entry) => entry.atBatIndex === 0);
  assert.equal(unknownTime.timestamp, null);
  assert.equal(unknownTime.timestampSource, null);
});

check('official scoring records live in their own section, not the feed tabs', () => {
  const source = readFileSync(new URL('../assets/js/reviews-feed.js', import.meta.url), 'utf8');
  // The feed keeps its documented tab set; official scoring is a separate
  // section rendered by its own module.
  assert.match(source, /id: 'scoring_change'/);
  assert.doesNotMatch(source, /id: 'official_scoring'/,
    'official scoring is not folded into the ordinary filter tabs');
  assert.match(source, /ScoringLog\.render\(document\.getElementById\('official-scoring'\)\)/,
    'the feed renders the separate section');
  const osSource = readFileSync(new URL('../assets/js/scoring-log.js', import.meta.url), 'utf8');
  assert.doesNotMatch(osSource, /chime\(/, 'the scoring log cannot trigger the alert sound');
  assert.match(osSource, /STORE_KEY = 'livpbp_official_scoring_v1'/,
    'the scoring log has its own storage key');
});

check('the alert sound covers ABS, pending rulings and scoring changes', () => {
  const source = readFileSync(new URL('../assets/js/reviews-feed.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('var ALERT_CATEGORIES'),
    source.indexOf('};', source.indexOf('var ALERT_CATEGORIES')));
  for (const key of ['abs', 'os_pending', 'scoring_change', 'challenge', 'review', 'boundary']) {
    assert.match(block, new RegExp(key + ': true'), key + ' must alert');
  }
  assert.doesNotMatch(block, /irregularity: true/,
    'data-quality irregularities stay silent');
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

/* ------------------------------------------------ event time vs fetch time */

check('event time, not retrieval time, controls feed order', () => {
  const log = FeedLog.normalize({
    v: 1, date: '2026-06-01',
    entries: [
      row('retrieved-later', '2026-06-01T10:00:00Z', { observedAt: '2026-06-01T12:00:00Z' }),
      row('happened-later', '2026-06-01T11:00:00Z', { observedAt: '2026-06-01T11:01:00Z' }),
      row('no-event-time', null, { observedAt: '2026-06-01T12:30:00Z' }),
    ],
  }, '2026-06-01');
  assert.equal(JSON.stringify(log.entries.map((e) => e.id)),
    JSON.stringify(['happened-later', 'retrieved-later', 'no-event-time']));
});

check('an update to a row keeps its event time and its place in the order', () => {
  const log = FeedLog.mergeLogs(
    { v: 1, date: '2026-06-01', entries: [row('review', '2026-06-01T10:00:00Z', {
      observedAt: '2026-06-01T10:00:01Z', outcome: 'Under Review',
    })] },
    { v: 1, date: '2026-06-01', entries: [row('review', '2026-06-01T10:00:00Z', {
      observedAt: '2026-06-01T10:02:00Z', outcome: 'Overturned',
    })] },
  );
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].outcome, 'Overturned');
  assert.equal(log.entries[0].timestamp, '2026-06-01T10:00:00Z');
});

check('review timestamps use official play time and a missing prior score stays unknown', () => {
  const items = Reviews.extractGameReviews(feed);
  const mgr = items.find((entry) => entry.category === 'challenge');
  assert.equal(mgr.timestamp, feed.liveData.plays.allPlays[1].about.endTime);
  assert.equal(mgr.timestampSource, 'about.endTime');
  assert.ok(mgr.observedAt);
  assert.notEqual(mgr.timestamp, mgr.observedAt);

  const withoutEventTime = JSON.parse(JSON.stringify(feed));
  delete withoutEventTime.liveData.plays.allPlays[1].about.endTime;
  delete withoutEventTime.liveData.plays.allPlays[1].about.startTime;
  const unknownTime = Reviews.extractGameReviews(withoutEventTime)
    .find((entry) => entry.category === 'challenge');
  assert.equal(unknownTime.timestamp, null, 'the feed has no event time, so the row has none');
  assert.equal(unknownTime.timestampSource, null);
  assert.notEqual(unknownTime.timestamp, undefined);
});

check('a play with nothing before it has an unknown before-score, not 0–0', () => {
  const f = JSON.parse(JSON.stringify(feed));
  f.liveData.plays.allPlays = [f.liveData.plays.allPlays[1]];
  const entry = Reviews.extractGameReviews(f).find((e) => e.category === 'challenge');
  assert.equal(JSON.stringify(entry.scoreBefore), JSON.stringify({ away: null, home: null }));
  assert.equal(entry.scoreBeforeObserved, false);
});

check('the alert sound covers ABS but never the data-quality Flagged rows', () => {
  const source = readFileSync(new URL('../assets/js/reviews-feed.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('var ALERT_CATEGORIES'),
    source.indexOf('};', source.indexOf('var ALERT_CATEGORIES')));
  assert.match(block, /abs: true/, 'ABS pitch challenges now alert');
  assert.doesNotMatch(block, /irregularity: true/, 'irregularities stay silent');
});

console.log('\nreviews-feed-test: ' + passed + ' checks passed');
