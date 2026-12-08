/* Deterministic regression checks for MLB Live PBP updates (session 36bc2190):
 *   1. Technical bloat stripping (no `code MC`, no `Official payload: reviewType ...`,
 *      no `Before-review score was not observed for ...`)
 *   2. Official event timestamps (playEvents[].startTime / about.startTime /
 *      metaData.timeStamp) rather than poll retrieval time, displayed to the second
 *   3. Stable non-jumping chronological ordering (newest first, immutable anchor,
 *      deterministic tiebreakers across repeated polls & mid-PA pitch additions)
 *   4. Latency & polling helpers (game.js startTimer invokes loadGame, deduplicated
 *      FEED_FIELDS, parseTimecodeToIso, RFC-6902 applyDiffPatch)
 *   5. ~3-second Web Audio raindrop chime, testSound(), alertability of all alert
 *      feed events (challenge, review, boundary, os_pending, scoring_change)
 *   6. Live before/after official game state capture (preserved across inProgress ->
 *      resolved, including ABS pitch overturn "Ball" -> "Called Strike", skipping
 *      incomplete live PA first completion, catching earned/unearned changes,
 *      and play-level os_ruling_pending_primary)
 *   7. Decoupled persistent ScoringLog (isolated localStorage prefix, 30-day cap,
 *      pending->resolved reconciliation, multi-step history, CSV/JSON round-trip,
 *      scoring.html jsdom render with official source links, zero FeedLog writes)
 *   8. server.mjs flat-entry & /api/scoring-log disk merge round-trip
 *
 * Run: node tools/updates-test.mjs */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { JSDOM } from 'jsdom';
import { createSandbox, loadScripts, readFixture, REPO_ROOT } from './lib/browser-env.mjs';

let passed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    console.error('FAIL ' + name + '\n     ' + (err && err.stack ? err.stack : err));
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
const { UI, MLBAPI, Reviews, FeedLog, ScoringLog } = ctx;
Reviews.buildStatusMap(readFixture('game-status.json'));

// Official payload excerpt matching game 823088 (2026-09-10, TEX @ SEA, atBatIndex 66)
const feed823088 = {
  gamePk: 823088,
  metaData: { wait: 10, timeStamp: '20260910_224035' },
  gameData: {
    game: { pk: 823088, season: '2026' },
    datetime: { dateTime: '2026-09-10T20:10:00Z', officialDate: '2026-09-10' },
    status: { abstractGameState: 'Final', statusCode: 'F', detailedState: 'Final' },
    teams: {
      away: { id: 140, abbreviation: 'TEX', teamName: 'Rangers', name: 'Texas Rangers' },
      home: { id: 136, abbreviation: 'SEA', teamName: 'Mariners', name: 'Seattle Mariners' },
    },
    review: { away: { used: 1, remaining: 0 }, home: { used: 0, remaining: 1 } },
  },
  liveData: {
    plays: {
      allPlays: [
        {
          atBatIndex: 65,
          about: { atBatIndex: 65, inning: 9, halfInning: 'top', isComplete: true,
            startTime: '2026-09-10T22:36:48.316Z', endTime: '2026-09-10T22:38:22.066Z' },
          result: { event: 'Walk', eventType: 'walk', description: 'Evan Carter walks.',
            awayScore: 3, homeScore: 4, isOut: false },
          count: { balls: 4, strikes: 1, outs: 2 },
          matchup: {
            batter: { id: 694497, fullName: 'Evan Carter' },
            pitcher: { id: 662253, fullName: 'Andrés Muñoz' },
            postOnFirst: { id: 694497, fullName: 'Evan Carter' },
            postOnSecond: { id: 694671, fullName: 'Wyatt Langford' },
          },
          playEvents: [],
        },
        {
          atBatIndex: 66,
          about: { atBatIndex: 66, inning: 9, halfInning: 'top', isComplete: true,
            startTime: '2026-09-10T22:38:53.691Z', endTime: '2026-09-10T22:40:35.578Z' },
          result: {
            event: 'Forceout',
            eventType: 'force_out',
            description: 'Rangers challenged (force play), call on the field was upheld: Jake Burger grounds into a force out, fielded by second baseman Cole Young. Evan Carter out at 2nd.',
            awayScore: 3,
            homeScore: 4,
            isOut: true,
          },
          count: { balls: 2, strikes: 2, outs: 3 },
          matchup: {
            batter: { id: 669394, fullName: 'Jake Burger' },
            pitcher: { id: 662253, fullName: 'Andrés Muñoz' },
          },
          playEvents: [
            { index: 0, pitchNumber: 1, isPitch: true, count: { balls: 0, strikes: 1, outs: 2 },
              details: { description: 'Foul' },
              startTime: '2026-09-10T22:39:01.122Z', endTime: '2026-09-10T22:39:04.591Z' },
            { index: 5, pitchNumber: 5, isPitch: true, count: { balls: 2, strikes: 2, outs: 2 },
              details: { description: 'In play, out(s)' },
              startTime: '2026-09-10T22:40:25.502Z', endTime: '2026-09-10T22:40:35.578Z' },
          ],
          reviewDetails: { isOverturned: false, inProgress: false, reviewType: 'MC', challengeTeamId: 140 },
        },
      ],
    },
  },
};

/* ----------------------------------------------------- 1. Technical bloat */

await check('UI.sanitizeBloat removes raw debug payload strings & legacy notes', () => {
  const dirty1 = 'Official payload: reviewType MC · inProgress false · isOverturned false · challengeTeamId 140.';
  const dirty2 = 'Before-review score was not observed for 823088:66:p:MC (page opened after the ruling).';
  assert.equal(UI.sanitizeBloat(dirty1), '');
  assert.equal(UI.sanitizeBloat(dirty2), '');
  assert.equal(UI.sanitizeBloat('Clean note. ' + dirty1), 'Clean note.');

  const normalized = FeedLog.normalize({
    v: 1,
    date: '2026-09-10',
    entries: [{
      id: '823088:66:play:MC',
      timestamp: '2026-09-10T22:40:25.502Z',
      category: 'challenge',
      note: dirty1 + ' ' + dirty2,
    }],
  }, '2026-09-10');
  assert.equal(normalized.entries[0].note, '');
});

await check('reviews-feed.js no longer prints raw "code <reviewType>" bloat', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'assets/js/reviews-feed.js'), 'utf8');
  assert.ok(!src.includes("'code ' + e.reviewType"), 'raw code prefix still present');
  assert.ok(!src.includes('Official payload:'), 'Official payload string found');
  assert.ok(!src.includes('Before-review score was not observed'), 'legacy warning found');
  assert.ok(!src.includes('MBLAPI_QUIET_TAIL'), 'typo MBLAPI_QUIET_TAIL still present');
});

/* ------------------------------------------- 2. Official event timestamps */

await check('extractGameReviews uses official play & pitch timestamps, never retrieval time', () => {
  const rows = Reviews.extractGameReviews(feed823088);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].timestamp, '2026-09-10T22:40:35.578Z');
  assert.equal(rows[0].timestampSource, 'about.endTime');
  assert.equal(rows[0].anchorTimestamp, '2026-09-10T22:38:53.691Z');
  assert.equal(rows[0].pitchStartTime, '2026-09-10T22:40:25.502Z');
  assert.equal(rows[0].resolvedTimestamp, '2026-09-10T22:40:35.578Z');
  assert.equal(rows[0].feedTimeStamp, '2026-09-10T22:40:35Z');
  assert.equal(rows[0].outsBefore, 2);
  assert.equal(rows[0].outsAfter, 3);
  assert.equal(rows[0].runnersBefore.first, 'Evan Carter');
  assert.equal(rows[0].runnersBefore.second, 'Wyatt Langford');
});

await check('pitch-level review keeps its immutable anchor & pitch startTime as later pitches happen', () => {
  const livePa = {
    gamePk: 900,
    metaData: { timeStamp: '20260602_014605' },
    gameData: {
      game: { pk: 900 },
      status: { abstractGameState: 'Live', statusCode: 'I', detailedState: 'In Progress' },
      teams: { away: { id: 1, abbreviation: 'AWY' }, home: { id: 2, abbreviation: 'HOM' } },
    },
    liveData: {
      plays: {
        allPlays: [{
          atBatIndex: 4,
          about: { atBatIndex: 4, inning: 1, halfInning: 'top', isComplete: false,
            startTime: '2026-06-02T01:45:00.000Z', endTime: '2026-06-02T01:46:04.750Z' },
          result: { awayScore: 0, homeScore: 0 },
          playEvents: [{
            index: 2, pitchNumber: 3, isPitch: true,
            startTime: '2026-06-02T01:45:37.730Z', endTime: '2026-06-02T01:46:04.750Z',
            count: { balls: 1, strikes: 2, outs: 1 },
            details: { description: 'Called Strike' },
            reviewDetails: { isOverturned: true, inProgress: false, reviewType: 'MJ', challengeTeamId: 1 },
          }],
        }],
      },
    },
  };
  const r1 = Reviews.extractGameReviews(livePa)[0];
  assert.equal(r1.anchorTimestamp, '2026-06-02T01:45:00.000Z');
  assert.equal(r1.pitchStartTime, '2026-06-02T01:45:37.730Z');

  // Later pitches advance about.endTime by 90 seconds — pitch 3's anchor & pitchStartTime MUST NOT move!
  livePa.liveData.plays.allPlays[0].about.endTime = '2026-06-02T01:47:30.000Z';
  livePa.liveData.plays.allPlays[0].playEvents.push({
    index: 3, pitchNumber: 4, isPitch: true,
    startTime: '2026-06-02T01:47:20.000Z', endTime: '2026-06-02T01:47:30.000Z',
    details: { description: 'Foul' },
  });
  const r2 = Reviews.extractGameReviews(livePa)[0];
  assert.equal(r2.anchorTimestamp, '2026-06-02T01:45:00.000Z');
  assert.equal(r2.pitchStartTime, '2026-06-02T01:45:37.730Z');
});

/* ------------------------------------------- 3. Non-jumping stable sorting */

await check('compareEntries sorts newest-first with deterministic total tie-breaking', () => {
  const e1 = { id: '1:5:pitch1:MJ', gamePk: 1, inning: 2, halfInning: 'top', atBatIndex: 5,
    reviewScope: 'event', playIndex: 1, timestamp: '2026-06-01T20:00:00Z', timestampSource: 'about.endTime' };
  const e2 = { id: '1:5:play:MC', gamePk: 1, inning: 2, halfInning: 'top', atBatIndex: 5,
    reviewScope: 'play', playIndex: null, timestamp: '2026-06-01T20:00:00.000Z', timestampSource: 'about.endTime' };
  const e3 = { id: '2:10:play:MA', gamePk: 2, inning: 4, halfInning: 'bottom', atBatIndex: 10,
    reviewScope: 'play', playIndex: null, timestamp: '2026-06-01T20:00:00Z', timestampSource: 'about.endTime' };
  const e4 = { id: '3:1:play:NH', gamePk: 3, inning: 1, halfInning: 'top', atBatIndex: 1,
    timestamp: '2026-06-01T20:05:12.500Z', timestampSource: 'about.endTime' };
  const e5 = { id: '4:1:play:MF', gamePk: 4, inning: 9, halfInning: 'bottom', atBatIndex: 70,
    timestamp: null, timestampSource: null };

  const forward = [e1, e2, e3, e4, e5].sort(Reviews.compareEntries).map((x) => x.id);
  const reverse = [e5, e4, e3, e2, e1].sort(Reviews.compareEntries).map((x) => x.id);
  const shuffled = [e3, e5, e1, e4, e2].sort(Reviews.compareEntries).map((x) => x.id);
  assert.deepEqual(forward, ['3:1:play:NH', '2:10:play:MA', '1:5:play:MC', '1:5:pitch1:MJ', '4:1:play:MF']);
  assert.deepEqual(reverse, forward);
  assert.deepEqual(shuffled, forward);
});

await check('FeedLog.mergeLogs preserves immutable anchorTimestamp when review resolves', () => {
  const gameAInProg = {
    id: '100:10:play:MC', gamePk: 100, category: 'challenge', inProgress: true, outcome: 'Under Review',
    timestamp: '2026-06-01T19:10:05Z', eventTimestamp: '2026-06-01T19:10:05Z',
    anchorTimestamp: '2026-06-01T19:10:05Z', timestampSource: 'playEvent',
    beforeState: { observedLive: true, description: 'Safe at first (call on field)', score: { away: 1, home: 0 } },
  };
  const gameB = {
    id: '200:12:play:MA', gamePk: 200, category: 'challenge', inProgress: false, outcome: 'Overturned',
    timestamp: '2026-06-01T19:11:20Z', eventTimestamp: '2026-06-01T19:11:20Z',
    anchorTimestamp: '2026-06-01T19:11:20Z', timestampSource: 'playEvent',
  };
  const gameAResolved = {
    id: '100:10:play:MC', gamePk: 100, category: 'challenge', inProgress: false, outcome: 'Overturned',
    timestamp: '2026-06-01T19:12:40Z', eventTimestamp: '2026-06-01T19:10:05Z',
    resolvedTimestamp: '2026-06-01T19:12:40Z', anchorTimestamp: '2026-06-01T19:12:40Z',
    afterState: { description: 'Out at first after review', score: { away: 0, home: 0 } },
  };
  const first = FeedLog.normalize({ v: 1, date: '2026-06-01', entries: [gameAInProg, gameB] }, '2026-06-01');
  const merged = FeedLog.mergeLogs(first, { v: 1, date: '2026-06-01', entries: [gameAResolved] });
  // Game B (19:11:20) MUST remain above Game A (19:10:05) — zero jumping!
  assert.deepEqual(merged.entries.map((r) => r.id), ['200:12:play:MA', '100:10:play:MC']);
  const updatedA = merged.entries[1];
  assert.equal(updatedA.outcome, 'Overturned');
  assert.equal(updatedA.inProgress, false);
  assert.equal(updatedA.beforeState.description, 'Safe at first (call on field)');
  assert.equal(updatedA.afterState.description, 'Out at first after review');
});

/* ------------------------------------------- 4. Latency & diffPatch tests */

await check('game.js startTimer schedules loadGame() and FEED_FIELDS has zero duplicates', () => {
  const gameSrc = fs.readFileSync(path.join(REPO_ROOT, 'assets/js/game.js'), 'utf8');
  const fnMatch = gameSrc.match(/function startTimer\(delayMs\) \{[\s\S]*?\n  \}/);
  assert.ok(fnMatch, 'startTimer not found in game.js');
  assert.ok(fnMatch[0].includes('loadGame()'), 'startTimer must trigger loadGame() on poll timeout');

  const feedSrc = fs.readFileSync(path.join(REPO_ROOT, 'assets/js/reviews-feed.js'), 'utf8');
  const m = feedSrc.match(/var FEED_FIELDS = \[([\s\S]*?)\]\.join/);
  const keys = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  assert.equal(keys.length, new Set(keys).size, 'FEED_FIELDS contains duplicate keys');
});

await check('MLBAPI.parseTimecodeToIso and applyDiffPatch handle live patches accurately', () => {
  assert.equal(MLBAPI.parseTimecodeToIso('20260910_224035'), '2026-09-10T22:40:35Z');
  assert.equal(MLBAPI.parseTimecodeToIso('bad'), '');
  const base = {
    gamePk: 824027,
    metaData: { timeStamp: '20260602_040507' },
    liveData: { plays: { allPlays: [{ atBatIndex: 0 }] }, linescore: { balls: 2, strikes: 1 } },
  };
  const patched = MLBAPI.applyDiffPatch(base, [{
    diff: [
      { op: 'replace', path: '/metaData/timeStamp', value: '20260602_040537' },
      { op: 'replace', path: '/liveData/linescore/balls', value: 0 },
      { op: 'add', path: '/liveData/plays/allPlays/1', value: { atBatIndex: 1 } },
      { op: 'remove', path: '/liveData/linescore/strikes' },
    ],
  }]);
  assert.equal(patched.metaData.timeStamp, '20260602_040537');
  assert.equal(patched.liveData.linescore.balls, 0);
  assert.equal('strikes' in patched.liveData.linescore, false);
  assert.equal(patched.liveData.plays.allPlays.length, 2);
  // Original base object was not mutated.
  assert.equal(base.metaData.timeStamp, '20260602_040507');
  assert.equal(base.liveData.plays.allPlays.length, 1);
  // Full-feed fallback object returned directly.
  assert.equal(MLBAPI.applyDiffPatch(base, base).gamePk, 824027);
});

/* ------------------------------------------- 5. Live before/after & diffs */

await check('live snapshot preserves pre-overturn ABS call ("Ball" -> "Called Strike")', () => {
  const beforeFeed = {
    gamePk: 822974,
    metaData: { timeStamp: '20260602_015010' },
    gameData: {
      game: { pk: 822974 },
      status: { abstractGameState: 'Live', statusCode: 'I', detailedState: 'In Progress' },
      teams: { away: { id: 116, abbreviation: 'DET' }, home: { id: 139, abbreviation: 'TB' } },
    },
    liveData: {
      plays: {
        allPlays: [{
          atBatIndex: 81,
          about: { atBatIndex: 81, inning: 9, halfInning: 'top', isComplete: false,
            startTime: '2026-06-02T01:49:40Z' },
          result: { awayScore: 9, homeScore: 9 },
          matchup: {
            batter: { id: 10, fullName: 'Jahmai Jones' },
            pitcher: { id: 20, fullName: 'Garrett Cleavinger' },
          },
          playEvents: [{
            index: 4, pitchNumber: 4, isPitch: true,
            startTime: '2026-06-02T01:50:08Z', endTime: '2026-06-02T01:50:10Z',
            count: { balls: 2, strikes: 2, outs: 1 },
            details: { description: 'Ball' },
          }],
        }],
      },
    },
  };
  const snapBefore = Reviews.snapshotPlays(beforeFeed);

  const afterFeed = JSON.parse(JSON.stringify(beforeFeed));
  afterFeed.metaData.timeStamp = '20260602_015032';
  afterFeed.liveData.plays.allPlays[0].playEvents[0].details.description = 'Called Strike';
  afterFeed.liveData.plays.allPlays[0].playEvents[0].count = { balls: 1, strikes: 3, outs: 2 };
  afterFeed.liveData.plays.allPlays[0].playEvents[0].reviewDetails = {
    isOverturned: true, inProgress: false, reviewType: 'MJ', challengeTeamId: 139,
  };
  const items = Reviews.extractGameReviews(afterFeed, snapBefore);
  assert.equal(items.length, 1);
  assert.equal(items[0].beforeState.observedLive, true);
  assert.equal(items[0].beforeState.description, 'Ball');
  assert.equal(items[0].beforeState.count.balls, 2);
  assert.equal(items[0].afterState.description, 'Called Strike');
  assert.equal(items[0].afterState.count.strikes, 3);
});

await check('diffSnapshots ignores first completion of live PA, catches earned/unearned & pending resolution, uses play time', () => {
  const baseLive = {
    gamePk: 700,
    metaData: { timeStamp: '20260602_020000' },
    gameData: {
      game: { pk: 700 },
      status: { abstractGameState: 'Live', statusCode: 'I', detailedState: 'In Progress' },
      teams: { away: { id: 1, abbreviation: 'AWY' }, home: { id: 2, abbreviation: 'HOM' } },
    },
    liveData: {
      plays: {
        allPlays: [
          {
            atBatIndex: 0,
            about: { atBatIndex: 0, inning: 1, halfInning: 'top', isComplete: false,
              startTime: '2026-06-02T01:59:30Z' },
            result: { awayScore: 0, homeScore: 0 },
            count: { balls: 0, strikes: 0, outs: 0 },
            playEvents: [],
          },
          {
            atBatIndex: 1,
            about: { atBatIndex: 1, inning: 1, halfInning: 'top', isComplete: true,
              startTime: '2026-06-02T02:01:00Z', endTime: '2026-06-02T02:01:25Z' },
            result: { event: 'Single', eventType: 'single', description: 'Runner scores.',
              awayScore: 1, homeScore: 0, isOut: false },
            runners: [{ details: { isScoringEvent: true, earned: true, playIndex: 0,
              runner: { fullName: 'Runner A' } } }],
            playEvents: [{ index: 0, pitchNumber: 1, isPitch: true, startTime: '2026-06-02T02:01:18Z' }],
          },
          {
            atBatIndex: 2,
            about: { atBatIndex: 2, inning: 1, halfInning: 'top', isComplete: false,
              startTime: '2026-06-02T02:02:00Z' },
            result: { event: 'Official Scorer Ruling Pending', eventType: 'os_ruling_pending_primary',
              description: 'Sharp grounder — scorer ruling pending.', awayScore: 1, homeScore: 0 },
            playEvents: [{ index: 0, pitchNumber: 1, isPitch: true, startTime: '2026-06-02T02:02:10Z' }],
          },
        ],
      },
    },
  };
  // Play-level os_ruling_pending_primary is also detected!
  const pend = Reviews.extractPendingRulings(baseLive);
  assert.equal(pend.length, 1);
  assert.equal(pend[0].eventTimestamp, '2026-06-02T02:02:10Z');

  const s1 = Reviews.snapshotPlays(baseLive);
  const nextLive = JSON.parse(JSON.stringify(baseLive));
  nextLive.metaData.timeStamp = '20260602_020500';
  // Normal first completion of play 0 (must NOT trigger false scoring change!)
  nextLive.liveData.plays.allPlays[0].about.isComplete = true;
  nextLive.liveData.plays.allPlays[0].result = {
    event: 'Groundout', eventType: 'field_out', description: 'Batter grounds out.',
    awayScore: 0, homeScore: 0, isOut: true,
  };
  nextLive.liveData.plays.allPlays[0].count.outs = 1;
  // Earned -> unearned on play 1
  nextLive.liveData.plays.allPlays[1].runners[0].details.earned = false;
  // Pending resolved -> field_error on play 2
  nextLive.liveData.plays.allPlays[2].about.isComplete = true;
  nextLive.liveData.plays.allPlays[2].result = {
    event: 'Field Error', eventType: 'field_error',
    description: 'Reaches on a fielding error by shortstop.', awayScore: 1, homeScore: 0, isOut: false,
  };

  const diff = Reviews.diffSnapshots(s1, Reviews.snapshotPlays(nextLive));
  assert.equal(diff.changes.length, 2, 'expected earned change + pending resolution, not play 0');
  const byAb = Object.fromEntries(diff.changes.map((c) => [c.atBatIndex, c]));
  assert.equal(byAb[0], undefined, 'incomplete PA first completion must not fire scoring_change');
  assert.equal(byAb[1].earnedChanged, true);
  assert.equal(byAb[1].eventTimestamp, '2026-06-02T02:01:18Z');
  assert.equal(byAb[1].feedTimeStamp, '2026-06-02T02:05:00Z');
  assert.equal(byAb[2].fromPending, true);
  assert.equal(byAb[2].to.eventType, 'field_error');
  assert.equal(byAb[2].eventTimestamp, '2026-06-02T02:02:10Z');
  assert.equal(Reviews.OUT_EVENTS.force_out, true);
  assert.equal(Reviews.OUT_EVENTS.grounded_into_double_play, true);
});

/* ------------------------------------------- 6. Sound alert & all events */

await check('ReplayFeed ~3s raindrop chime works via Test Sound & suppresses initial baseline chime', async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'reviews.html'), 'utf8');
  const oscStopped = [];
  const dom = new JSDOM(html, {
    url: 'https://example.test/reviews.html?date=2026-09-10',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  w.AudioContext = class FakeAudioContext {
    constructor() { this.currentTime = 10; this.sampleRate = 8000; this.state = 'running'; this.destination = {}; }
    resume() { return Promise.resolve(); }
    createGain() {
      return {
        gain: { value: 1, setValueAtTime() {}, linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {}, cancelScheduledValues() {} },
        connect(t) { return t; },
      };
    }
    createBiquadFilter() {
      return {
        type: 'lowpass',
        frequency: { setValueAtTime() {} },
        Q: { setValueAtTime() {} },
        connect(t) { return t; },
      };
    }
    createBuffer(ch, len) { return { getChannelData: () => new Float32Array(len) }; }
    createBufferSource() {
      return { buffer: null, connect(t) { return t; }, start() {}, stop(t) { oscStopped.push(t); } };
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect(t) { return t; },
        start() {},
        stop(t) { oscStopped.push(t); },
      };
    }
  };
  w.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/feed-log')) return { ok: false, status: 404, json: async () => ({}) };
    if (u.includes('/gameStatus')) return { ok: true, status: 200, json: async () => readFixture('game-status.json') };
    if (u.includes('/schedule')) {
      return { ok: true, status: 200, json: async () => ({
        dates: [{ date: '2026-09-10', games: [{ gamePk: 823088, status: { abstractGameState: 'Final' } }] }],
      }) };
    }
    if (u.includes('/feed/live')) return { ok: true, status: 200, json: async () => feed823088 };
    throw new Error('Unexpected URL: ' + u);
  };
  for (const s of ['assets/js/api.js', 'assets/js/ui.js', 'assets/js/reviews.js',
    'assets/js/feed-log.js', 'assets/js/reviews-feed.js']) {
    w.eval(fs.readFileSync(path.join(REPO_ROOT, s), 'utf8'));
  }
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 80));

  // Rendered card for 823088:66 has event <time> and ZERO technical bloat!
  const cardText = w.document.querySelector('#feed-list article.feed-card').textContent;
  assert.ok(!cardText.includes('code MC'), 'card must not contain raw code MC');
  assert.ok(!cardText.includes('Official payload:'), 'card must not contain Official payload');
  assert.ok(!cardText.includes('Before-review score was not observed'), 'card must not contain legacy note');
  const timeEl = w.document.querySelector('#feed-list article.feed-card time[datetime]');
  assert.ok(timeEl, 'card must render an official <time datetime="...">');
  assert.equal(timeEl.getAttribute('datetime'), '2026-09-10T22:40:35.578Z');

  // Test sound button plays ~3.0s raindrop audio even when sound is muted!
  assert.equal(oscStopped.length, 0, 'initial baseline scan must not chime spuriously');
  assert.ok(w.ReplayFeed.testSound(), 'testSound() should return true');
  const maxDur = Math.max(...oscStopped) - 10.01;
  assert.ok(maxDur >= 2.8 && maxDur <= 3.3, 'expected ~3s raindrop sound, got ' + maxDur.toFixed(2) + 's');
  // Test button click in DOM updates feedback & poll-rate selector exists.
  w.document.getElementById('sound-test-btn').click();
  assert.match(w.document.getElementById('sound-feedback').textContent, /raindrop/i);
  assert.ok(w.document.getElementById('poll-rate-select'), 'poll-rate selector present');
  dom.window.close();
});

/* ------------------------------------------- 7. Decoupled ScoringLog */

await check('ScoringLog persists separately from FeedLog, reconciles pending, exports CSV/JSON', () => {
  ctx.localStorage.removeItem('livpbp_feed_log_2026-09-10');
  ctx.localStorage.removeItem('livpbp_scoring_log_2026-09-10');
  // Put an alert row inside FeedLog first to verify zero side effects.
  FeedLog.saveDate('2026-09-10', {
    v: 1, date: '2026-09-10',
    entries: [{ id: '823088:66:play:MC', category: 'challenge', timestamp: '2026-09-10T22:40:25Z' }],
  });

  const pendingRow = {
    id: '823088:40:os:0', gamePk: 823088, awayAbbr: 'TEX', homeAbbr: 'SEA',
    inning: 5, halfInning: 'bottom', atBatIndex: 40,
    category: 'os_pending', batter: { name: 'Cal Raleigh' }, pitcher: { name: 'Nathan Eovaldi' },
    description: 'Sharp ground ball to third — ruling pending.',
    eventTimestamp: '2026-09-10T21:20:00Z',
    scoreBefore: { away: 2, home: 2 }, scoreActual: { away: 2, home: 3 },
  };
  let saved = ScoringLog.saveDate('2026-09-10', {
    v: 1, date: '2026-09-10', entries: [pendingRow],
  });
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].status, 'pending');

  // Later poll resolves the pending ruling into a single, then into an error.
  const ch1 = {
    id: '823088:40:score', gamePk: 823088, awayAbbr: 'TEX', homeAbbr: 'SEA',
    inning: 5, halfInning: 'bottom', atBatIndex: 40,
    category: 'scoring_change', fromPending: true, batter: 'Cal Raleigh', pitcher: 'Nathan Eovaldi',
    from: { event: 'Official Scorer Ruling Pending', eventType: 'os_ruling_pending_primary', description: pendingRow.description },
    to: { event: 'Single', eventType: 'single', description: 'Cal Raleigh singles to third.' },
    eventTimestamp: '2026-09-10T21:20:00Z', feedTimeStamp: '2026-09-10T21:21:45Z',
    scoreActual: { away: 2, home: 3 },
  };
  saved = ScoringLog.mergeStores(saved, { v: 1, date: '2026-09-10', entries: [ch1] });
  const pendAfter = saved.entries.find((e) => e.id === '823088:40:os:0');
  assert.equal(pendAfter.status, 'resolved');
  assert.equal(pendAfter.pendingDurationSec, 105);

  const ch2 = Object.assign({}, ch1, {
    from: ch1.to,
    to: { event: 'Field Error', eventType: 'field_error', description: 'Reaches on throwing error.' },
    feedTimeStamp: '2026-09-10T21:35:00Z',
  });
  saved = ScoringLog.mergeStores(saved, { v: 1, date: '2026-09-10', entries: [ch2] });
  ScoringLog.saveDate('2026-09-10', saved);
  const reloaded = ScoringLog.loadDate('2026-09-10');
  const changeRow = reloaded.entries.find((e) => e.id === '823088:40:score');
  assert.equal(changeRow.history.length, 3);
  assert.deepEqual(changeRow.history.map((h) => h.eventType),
    ['os_ruling_pending_primary', 'single', 'field_error']);

  // CSV & JSON round-trip
  const csv = ScoringLog.toCsv(reloaded);
  assert.ok(csv.includes('https://statsapi.mlb.com/api/v1.1/game/823088/feed/live'));
  assert.ok(csv.includes('Cal Raleigh'));
  const jsonText = ScoringLog.toJson(reloaded);
  const reimported = ScoringLog.parseImportJson(jsonText, '2026-09-10');
  assert.equal(reimported.entries.length, 2);

  // Clearing ScoringLog MUST leave FeedLog completely intact!
  ScoringLog.clearDate('2026-09-10');
  const feedStillThere = FeedLog.loadDate('2026-09-10');
  assert.equal(feedStillThere.entries.length, 1);
  assert.equal(feedStillThere.entries[0].id, '823088:66:play:MC');
});

await check('scoring.html renders persisted entries with official MLB source link on every row', async () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'scoring.html'), 'utf8');
  const dom = new JSDOM(html, {
    url: 'https://example.test/scoring.html?date=2026-09-10',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  w.localStorage.setItem('livpbp_scoring_log_2026-09-10', JSON.stringify({
    v: 1, kind: 'scoring_log', date: '2026-09-10',
    entries: [{
      id: '823088:40:score', gamePk: 823088, awayAbbr: 'TEX', homeAbbr: 'SEA',
      inning: 5, halfInning: 'bottom', atBatIndex: 40,
      category: 'scoring_change', batter: 'Cal Raleigh', pitcher: 'Nathan Eovaldi',
      from: { event: 'Field Error', eventType: 'field_error', description: 'Error by 3B.' },
      to: { event: 'Single', eventType: 'single', description: 'Singles to 3B.' },
      eventTimestamp: '2026-09-10T21:20:00Z', feedTimeStamp: '2026-09-10T21:25:00Z',
      scoreBefore: { away: 2, home: 2 }, scoreActual: { away: 2, home: 3 },
    }],
  }));
  w.fetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/scoring-log')) return { ok: false, status: 404, json: async () => ({}) };
    if (u.includes('/schedule')) {
      return { ok: true, status: 200, json: async () => ({ dates: [{ date: '2026-09-10', games: [] }] }) };
    }
    throw new Error('Unexpected scoring.html URL: ' + u);
  };
  for (const s of ['assets/js/api.js', 'assets/js/ui.js', 'assets/js/reviews.js',
    'assets/js/scoring-log.js', 'assets/js/scoring-page.js']) {
    w.eval(fs.readFileSync(path.join(REPO_ROOT, s), 'utf8'));
  }
  w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
  await new Promise((r) => setTimeout(r, 80));

  const bodyRows = [...w.document.querySelectorAll('#scoring-table-body tr')];
  assert.equal(bodyRows.length, 1);
  assert.ok(bodyRows[0].textContent.includes('Cal Raleigh'));
  assert.ok(bodyRows[0].textContent.includes('Field Error'));
  assert.ok(bodyRows[0].textContent.includes('Single'));
  const mlbLink = bodyRows[0].querySelector('a[href="https://statsapi.mlb.com/api/v1.1/game/823088/feed/live"]');
  assert.ok(mlbLink, 'dynamic scoring row must link directly to official MLB feed');
  dom.window.close();
});

/* ------------------------------------------- 8. server.mjs disk merge */

await check('server.mjs merges flat feed-log rows, object irregularities, and isolated /api/scoring-log', async () => {
  const port = 18740 + Math.floor(Math.random() * 1000);
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'livpbp-srv-'));
  const proc = spawn(process.execPath, [path.join(REPO_ROOT, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: tmpData },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const waitReady = () => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('server start timeout')), 5000);
    proc.stdout.on('data', (d) => {
      if (String(d).includes('listening on')) { clearTimeout(t); resolve(); }
    });
    proc.on('exit', (c) => { clearTimeout(t); reject(new Error('server exited ' + c)); });
  });
  const reqJson = (method, p, body) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(buf) }));
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });

  try {
    await waitReady();
    // 1st POST: flat in-progress feed-log entry + object-shaped irregularity
    const r1 = await reqJson('POST', '/api/feed-log', {
      v: 1, date: '2026-09-10',
      entries: [{
        id: '823088:66:play:MC', gamePk: 823088, inProgress: true, outcome: 'Under Review',
        anchorTimestamp: '2026-09-10T22:40:25.502Z',
        beforeState: { observedLive: true, description: 'Initial play wording' },
      }],
      irregularities: { '823088:10:edit': { id: '823088:10:edit', category: 'irregularity' } },
    });
    assert.equal(r1.status, 200);
    // 2nd POST: merges onto existing disk file (previously dropped flat entries & threw on object irregularities!)
    const r2 = await reqJson('POST', '/api/feed-log', {
      v: 1, date: '2026-09-10',
      entries: [{
        id: '823088:66:play:MC', gamePk: 823088, inProgress: false, outcome: 'Call Stands / Confirmed',
        anchorTimestamp: '2026-09-10T22:40:35.578Z',
      }],
      irregularities: { '823088:11:edit': { id: '823088:11:edit', category: 'irregularity' } },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.entriesCount, 1);

    const gotFeed = await reqJson('GET', '/api/feed-log?date=2026-09-10');
    assert.equal(gotFeed.body.entries.length, 1);
    assert.equal(gotFeed.body.entries[0].outcome, 'Call Stands / Confirmed');
    assert.equal(gotFeed.body.entries[0].anchorTimestamp, '2026-09-10T22:40:25.502Z');
    assert.equal(gotFeed.body.entries[0].beforeState.description, 'Initial play wording');
    assert.equal(Object.keys(gotFeed.body.irregularities).length, 2);

    // Isolated /api/scoring-log round-trip (rejects non-scoring categories)
    const s1 = await reqJson('POST', '/api/scoring-log', {
      v: 1, date: '2026-09-10',
      entries: [
        { id: '823088:40:score', category: 'scoring_change', eventTimestamp: '2026-09-10T21:20:00Z' },
        { id: '823088:66:play:MC', category: 'challenge', eventTimestamp: '2026-09-10T22:40:25Z' },
      ],
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.body.entriesCount, 1);
    const gotScoring = await reqJson('GET', '/api/scoring-log?date=2026-09-10');
    assert.equal(gotScoring.status, 200);
    assert.equal(gotScoring.body.entries.length, 1);
    assert.equal(gotScoring.body.entries[0].id, '823088:40:score');
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

console.log('\nupdates-test: ' + passed + ' checks passed');
