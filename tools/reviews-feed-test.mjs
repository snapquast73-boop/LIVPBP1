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

check('legacy retrieval-only rows are not treated as official event times', () => {
  const legacy = row('legacy', '2026-06-01T14:00:00Z', {
    observedAt: '2026-06-01T14:00:00Z', timestampSource: null,
  });
  const current = row('current', '2026-06-01T12:00:00Z');
  const log = FeedLog.normalize({ v: 1, date: '2026-06-01', entries: [legacy, current] }, '2026-06-01');
  assert.equal(log.entries[0].id, 'current');
  assert.equal(log.entries[1].id, 'legacy');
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
  assert.deepEqual(log.entries.map((entry) => entry.id), [
    'happened-later', 'retrieved-later', 'no-event-time',
  ]);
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

check('scoring records render in a dedicated persistent log, outside alert filters', () => {
  const source = readFileSync(new URL('../assets/js/reviews-feed.js', import.meta.url), 'utf8');
  assert.match(source, /function renderScoringLog\(\)/);
  assert.match(source, /currentTab === 'all'[\s\S]*category !== 'scoring_change'[\s\S]*category !== 'os_pending'/);
  assert.doesNotMatch(source, /id: 'official_scoring'/);
  assert.match(source, /scoringLogTab === 'pending'[\s\S]*scoringLogTab === 'changes'/);
});

check('alert sound includes ABS events but excludes official-scoring records', () => {
  const source = readFileSync(new URL('../assets/js/reviews-feed.js', import.meta.url), 'utf8');
  const alertable = source.match(/var alertable = fresh\.filter\(function \(row\) \{([\s\S]*?)\n    \}\);/);
  assert.ok(alertable, 'alertable event filter exists');
  assert.match(alertable[1], /category !== 'scoring_change'/);
  assert.match(alertable[1], /category !== 'os_pending'/);
  assert.doesNotMatch(alertable[1], /category !== 'abs'/);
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

check('the Official Scoring log persists on its own key, separate from the alert feed', () => {
  const pending = row('824027:1:os', '2026-06-01T23:56:00.000Z', {
    category: 'os_pending', label: 'Official Scorer Ruling Pending',
    reason: 'Official Scorer Ruling Pending', gamePk: 824027,
  });
  const change = row('824027:0:sc', '2026-06-01T23:10:00.000Z', {
    category: 'scoring_change', label: 'Scoring change', gamePk: 824027,
  });
  const alert = row('824027:1:chal', '2026-06-01T23:40:00.000Z');
  FeedLog.saveScoring('2026-06-01', [pending, change, alert]);
  assert.notEqual(FeedLog.SCORING_PREFIX, FeedLog.PREFIX,
    'scoring log must not share the alert feed key');
  const stored = ctx.localStorage.getItem(FeedLog.SCORING_PREFIX + '2026-06-01');
  assert.ok(stored, 'scoring rows are written to their own key');
  const back = FeedLog.readScoring('2026-06-01');
  assert.deepEqual(back.map((r) => r.id).sort(), [pending.id, change.id].sort(),
    'only scoring records are kept, and the alert row is not copied into the log');
  assert.ok(!back.some((r) => r.id === alert.id));
});

check('clearing or corrupting the alert feed cannot empty the Official Scoring log', () => {
  ctx.localStorage.removeItem(FeedLog.PREFIX + '2026-06-01');
  ctx.localStorage.setItem(FeedLog.PREFIX + '2026-06-01', '{not json');
  assert.equal(FeedLog.loadDate('2026-06-01').entries.length, 0,
    'alert feed is empty after the key is corrupted');
  assert.equal(FeedLog.readScoring('2026-06-01').length, 2,
    'the two scoring records are still there');
});

check('a corrupt scoring key degrades to an empty log instead of throwing', () => {
  ctx.localStorage.setItem(FeedLog.SCORING_PREFIX + '2026-06-02', '["nope", 7, null]');
  assert.deepEqual(FeedLog.readScoring('2026-06-02'), []);
});

check('unknown event time is preserved as unknown, never re-stamped from fetch time', () => {
  const undated = {
    id: '824027:status:U1:9:top', category: 'os_pending', label: 'Official Scorer Ruling Pending',
    timestamp: null, timestampSource: null, observedAt: '2026-06-01T23:59:58.000Z', gamePk: 824027,
  };
  FeedLog.saveScoring('2026-06-03', [undated]);
  const back = FeedLog.readScoring('2026-06-03')[0];
  assert.equal(back.timestamp, null);
  assert.equal(back.timestampSource, null);
  assert.equal(back.observedAt, undated.observedAt, 'retrieval time stays in observedAt only');
});

console.log('\nreviews-feed-test: ' + passed + ' checks passed');
