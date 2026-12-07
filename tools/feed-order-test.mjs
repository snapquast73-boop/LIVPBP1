/* Regression checks for the Replay Feed's ordering, alert sound and the
 * separate Official Scoring log. Network-free.
 *
 *   node tools/feed-order-test.mjs
 *
 * Every expectation is either a property of the code (pure function) or a
 * value read back from the official fixtures in tools/fixtures/, never a
 * hand-typed baseball fact.
 */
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
loadScripts(ctx, [
  'assets/js/ui.js', 'assets/js/feed-order.js', 'assets/js/alert-sound.js',
  'assets/js/api.js', 'assets/js/reviews.js', 'assets/js/feed-log-scoring.js',
]);
const Order = ctx.FeedOrder;
const AlertSound = ctx.AlertSound;
const ScoringLog = ctx.ScoringLog;
const Reviews = ctx.Reviews;

/* ------------------------------------------------------------- timestamps */

check('the event time comes from the payload, never from "now"', () => {
  const row = {
    id: 'a',
    eventStart: '2026-06-01T23:45:00.000Z',
    eventEnd: '2026-06-01T23:49:00.000Z',
    timestampBasis: 'official',
    timestamp: '2026-06-01T23:45:00.000Z',
    firstSeen: Date.parse('2026-06-01T23:59:59.000Z'),
  };
  const t = Order.eventTime(row);
  assert.equal(t.iso, '2026-06-01T23:45:00.000Z');
  assert.equal(t.basis, 'official');
  assert.match(Order.clockText(t.iso), /\d{1,2}:\d{2}:\d{2}/, 'seconds are shown');
});

check('a row with no payload time is labelled as reported, not official', () => {
  const t = Order.eventTime({ id: 'x', timestampBasis: 'reported', timestamp: '2026-06-01T23:00:00.000Z' });
  assert.equal(t.basis, 'reported');
  assert.equal(Order.isOfficialTime({ id: 'x' }), false);
});

check('ago text is measured from the event time', () => {
  const now = Date.parse('2026-06-01T23:45:30.000Z');
  assert.equal(Order.agoText('2026-06-01T23:45:00.000Z', now), '30s ago');
  assert.equal(Order.agoText('2026-06-01T23:44:00.000Z', now), '1m 30s ago');
  assert.equal(Order.agoText('2026-06-01T23:45:29.000Z', now), 'just now');
});

/* ------------------------------------------------------------- the sound */

check('the alert sound is about three seconds and needs no audio file', () => {
  assert.ok(AlertSound.LENGTH_S >= 2.8 && AlertSound.LENGTH_S <= 3.5,
    'length is ' + AlertSound.LENGTH_S + 's');
});

check('sound is off by default and respected once switched on', () => {
  assert.equal(AlertSound.isEnabled(), false);
  const silent = AlertSound.play();
  assert.equal(silent, false, 'nothing plays while sound is off');
  AlertSound.setEnabled(true);
  assert.equal(AlertSound.isEnabled(), true);
  AlertSound.setEnabled(false);
});

check('the sound preference persists in storage', () => {
  AlertSound.setEnabled(true);
  assert.equal(ctx.localStorage.getItem(AlertSound.STORAGE_KEY), '1');
  AlertSound.setEnabled(false);
  assert.equal(ctx.localStorage.getItem(AlertSound.STORAGE_KEY), '0');
});

/* ------------------------------------------------------- scoring log store */

check('the scoring log uses its own storage keys, separate from the alert log', () => {
  assert.notEqual(ScoringLog.PREFIX, 'livpbp_feed_log_');
  const saved = ScoringLog.record('2026-06-01', [{
    id: '824027:2:score',
    category: 'scoring_change',
    label: 'Official Scoring Change',
    gamePk: 824027,
    eventStart: '2026-06-01T23:50:00.000Z',
    timestampBasis: 'official',
    from: { event: 'Double' }, to: { event: 'Error' },
  }]);
  assert.equal(saved.rows.length, 1);
  assert.ok(ctx.localStorage.getItem('livpbp_scoring_log_2026-06-01'));
  assert.equal(ctx.localStorage.getItem('livpbp_feed_log_2026-06-01'), null,
    'writing the scoring log must not touch the alert log');
  const back = ScoringLog.readLocal('2026-06-01');
  assert.equal(back.rows.length, 1);
  assert.equal(back.rows[0].from.event, 'Double');
});

check('a scoring row keeps its first observation across polls', () => {
  const first = {
    id: '824027:2:score', category: 'scoring_change',
    eventStart: '2026-06-01T23:50:00.000Z', timestampBasis: 'official',
    timestamp: '2026-06-01T23:50:00.000Z', firstSeen: Date.parse('2026-06-01T23:55:00.000Z'),
    from: { event: 'Double' }, to: { event: 'Error' },
  };
  ScoringLog.record('2026-06-01', [first]);
  // A later poll re-detects the same change with a newer observation stamp.
  ScoringLog.record('2026-06-01', [Object.assign({}, first, {
    firstSeen: Date.parse('2026-06-02T00:10:00.000Z'),
  })]);
  const rows = ScoringLog.readLocal('2026-06-01').rows;
  assert.equal(rows.length, 1, 'the row is not duplicated');
  assert.equal(rows[0].firstSeen, Date.parse('2026-06-01T23:55:00.000Z'));
});

check('malformed scoring rows are dropped, not repaired', () => {
  ctx.localStorage.setItem('livpbp_scoring_log_2026-06-02',
    JSON.stringify({ v: 1, date: '2026-06-02', rows: [{ nope: true }, null, { id: 'ok' }] }));
  const log = ScoringLog.readLocal('2026-06-02');
  assert.equal(log.rows.length, 1);
  assert.equal(log.rows[0].id, 'ok');
});

check('the scoring log never throws when storage is unavailable', () => {
  const broken = createSandbox({
    localStorage: {
      getItem() { throw new Error('denied'); },
      setItem() { throw new Error('denied'); },
      removeItem() {},
      key() { return null; },
      get length() { return 0; },
    },
  });
  loadScripts(broken, ['assets/js/ui.js', 'assets/js/feed-order.js', 'assets/js/api.js',
    'assets/js/reviews.js', 'assets/js/feed-log-scoring.js']);
  assert.doesNotThrow(() => broken.ScoringLog.record('2026-06-01', [{ id: 'a' }]));
});

/* ----------------------------------------------- payload-driven detection */

const feed = readFixture('feed-824027.json');

check('scoring changes are detected from official payload fields', () => {
  const snap1 = Reviews.snapshotPlays(feed);
  const edited = JSON.parse(JSON.stringify(feed));
  edited.liveData.plays.allPlays[1].result.eventType = 'error';
  edited.liveData.plays.allPlays[1].result.event = 'Error';
  const diff = Reviews.diffSnapshots(snap1, Reviews.snapshotPlays(edited), '2026-06-01T23:59:00.000Z');
  assert.equal(diff.changes.length, 1);
  const change = diff.changes[0];
  assert.equal(change.from.eventType, 'double');
  assert.equal(change.to.eventType, 'error');
  // The play's own clock is used when the payload carries it.
  assert.equal(change.timestamp, '2026-06-01T23:56:00.000Z');
  assert.ok(!change.timestampSource || /^about\.(end|start)Time$/.test(change.timestampSource));
});

check('a change with no payload clock reports no event time rather than a fake one', () => {
  const snap1 = Reviews.snapshotPlays(feed);
  delete snap1.plays['1'].endTime;
  delete snap1.plays['1'].startTime;
  const edited = JSON.parse(JSON.stringify(feed));
  delete edited.liveData.plays.allPlays[1].about.endTime;
  delete edited.liveData.plays.allPlays[1].about.startTime;
  edited.liveData.plays.allPlays[1].result.eventType = 'error';
  const diff = Reviews.diffSnapshots(snap1, Reviews.snapshotPlays(edited), '2026-06-01T23:59:00.000Z');
  assert.equal(diff.changes.length, 1);
  assert.notEqual(diff.changes[0].timestamp, '2026-06-01T23:59:00.000Z',
    'the observation instant must never be presented as the event time');
});

console.log('\nfeed-order-test: ' + passed + ' checks passed');
