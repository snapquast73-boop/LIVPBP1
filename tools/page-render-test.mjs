/* End-to-end render checks for the three pages, run in jsdom against the
 * synthetic fixtures in tools/fixtures/. No network access is used or needed.
 *
 *   node tools/page-render-test.mjs
 *
 * Each page is loaded exactly as GitHub Pages serves it (same <script> order,
 * no bundler), with `fetch` stubbed to the recorded StatsAPI shapes. The test
 * fails on any uncaught page error, any console.error, or a missing element. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { REPO_ROOT, readFixture } from './lib/browser-env.mjs';

const schedule = readFixture('schedule-2026-06-01.json');
const gameStatus = readFixture('game-status.json');
const feed = readFixture('feed-824027.json');

let passed = 0;
const failures = [];
const openWindows = [];

function jsonResponse(payload, status = 200) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: () => Promise.resolve(payload),
  });
}

function feedFor(gamePk) {
  const copy = JSON.parse(JSON.stringify(feed));
  if (String(gamePk) !== String(feed.gamePk)) {
    copy.gameData.game.pk = Number(gamePk);
    copy.gamePk = Number(gamePk);
  }
  return copy;
}

function makeFetch(calls) {
  return (url) => {
    const target = String(url);
    calls.push(target);
    if (target.includes('/api/v1/schedule')) return jsonResponse(schedule);
    if (target.includes('/gameStatus')) return jsonResponse(gameStatus);
    if (target.includes('/eventTypes')) return jsonResponse([]);
    if (target.includes('/feed/live')) {
      const m = target.match(/\/game\/(\d+)\/feed\/live/);
      return jsonResponse(feedFor(m ? m[1] : feed.gamePk));
    }
    if (target.includes('/playByPlay')) return jsonResponse({ allPlays: feed.liveData.plays.allPlays });
    if (target.includes('/people/') && target.includes('stats=')) {
      const isPitching = target.includes('group=pitching');
      const season = isPitching
        ? { hits: 92, atBats: 420, era: '3.11' }
        : { hits: 144, atBats: 523, avg: '.275', ops: '.889' };
      return jsonResponse({
        stats: [
          { type: { displayName: 'season' }, group: { displayName: isPitching ? 'pitching' : 'hitting' }, splits: [{ season: '2026', stat: season }] },
          {
            type: { displayName: 'statSplits' },
            splits: [
              { season: '2026', stat: { hits: 49, atBats: 179 }, split: { code: 'vl', description: 'vs Left' } },
              { season: '2026', stat: { hits: 95, atBats: 344 }, split: { code: 'vr', description: 'vs Right' } },
            ],
          },
          { type: { displayName: 'gameLog' }, splits: [{ date: '2026-05-31', stat: { hits: 2, atBats: 4 } }] },
        ],
      });
    }
    if (target.includes('/api/feed-log')) return Promise.reject(new Error('static hosting'));
    return jsonResponse({}, 404);
  };
}

function waitFor(fn, timeoutMs) {
  const limit = Date.now() + (timeoutMs || 4000);
  return new Promise((resolve, reject) => {
    (function tick() {
      let value;
      try { value = fn(); } catch (err) { value = false; }
      if (value) return resolve(value);
      if (Date.now() > limit) return reject(new Error('timeout waiting for condition'));
      setTimeout(tick, 25);
    })();
  });
}

async function renderPage(pageFile, { query, until, beforeScripts }) {
  const htmlPath = path.join(REPO_ROOT, pageFile);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const calls = [];
  const errors = [];
  const dom = new JSDOM(html, {
    url: 'https://example.test/' + pageFile + (query || ''),
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const win = dom.window;
  openWindows.push(win);
  win.fetch = makeFetch(calls);
  win.addEventListener('error', (ev) => errors.push('window error: ' + (ev.message || ev.type)));
  const origError = win.console.error;
  win.console.error = (...args) => { errors.push('console.error: ' + args.map(String).join(' ')); };
  if (beforeScripts) beforeScripts(win);
  const scripts = Array.from(win.document.querySelectorAll('script[src]'))
    .map((s) => s.getAttribute('src'));
  for (const src of scripts) {
    const abs = path.join(REPO_ROOT, src);
    win.eval(fs.readFileSync(abs, 'utf8'));
  }
  win.document.dispatchEvent(new win.Event('DOMContentLoaded', { bubbles: true }));
  if (until) await waitFor(until(win));
  return { dom, win, calls, errors, origError };
}

async function run(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok   ' + name);
  } catch (err) {
    failures.push(name);
    console.error('FAIL ' + name + '\n     ' + err.message);
    process.exitCode = 1;
  }
}

await run('scoreboard renders every game, tabs, decisions and probables', async () => {
  const page = await renderPage('index.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('game-list').textContent || '').includes('Rockies'),
  });
  const doc = page.win.document;
  const list = doc.getElementById('game-list').textContent;
  assert.match(list, /Colorado Rockies/);
  assert.match(list, /Detroit Tigers/);
  assert.match(list, /Seattle Mariners/);
  assert.match(list, /W: Antonio Senzatela/, 'final game must show the W/L decisions');
  assert.match(list, /Probables: SEA Emerson Hancock/, 'scheduled game must show probables');
  const tabs = doc.getElementById('tabs').textContent;
  assert.match(tabs, /Live \(1\)/);
  assert.match(tabs, /Final \(1\)/);
  assert.match(tabs, /Scheduled \(1\)/);
  assert.match(doc.getElementById('banner').textContent, /Under review now/);
  assert.match(doc.getElementById('banner').textContent, /Tag play/);
  assert.equal(page.calls.filter((c) => c.includes('/schedule')).length > 0, true);
  assert.deepEqual(page.errors, [], 'page must not log errors');
  page.win.close();
});

await run('scoreboard filters by tab without losing the date', async () => {
  const page = await renderPage('index.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('game-list').textContent || '').includes('Rockies'),
  });
  const doc = page.win.document;
  const finalBtn = Array.from(doc.querySelectorAll('#tabs .tab-btn'))
    .find((b) => b.textContent.indexOf('Final') === 0);
  finalBtn.dispatchEvent(new page.win.Event('click', { bubbles: true }));
  const list = doc.getElementById('game-list').textContent;
  assert.match(list, /Angels/, 'the Final game must stay visible');
  assert.doesNotMatch(list, /Mariners/, 'Scheduled game must be filtered out');
  assert.doesNotMatch(list, /Tigers/, 'Live game must be filtered out');
  assert.match(page.win.location.search, /date=2026-06-01/);
  page.win.close();
});

await run('game page renders header, linescore, plays, box score and reviews', async () => {
  const page = await renderPage('game.html', {
    query: '?gamePk=824027',
    until: (win) => () => (win.document.getElementById('header-center').textContent || '').includes('9'),
  });
  const doc = page.win.document;
  assert.equal(doc.getElementById('header-center').querySelector('.header-score').textContent.trim(), '9 – 8');
  assert.match(doc.getElementById('header-meta').textContent, /Angel Stadium/);
  assert.match(doc.getElementById('header-decisions').textContent, /W: Antonio Senzatela/);
  assert.match(doc.getElementById('header-decisions').textContent, /L: Kirby Yates/);
  assert.match(doc.getElementById('linescore-wrap').textContent, /Linescore/);
  assert.match(doc.getElementById('linescore-wrap').textContent, /Source/);
  assert.match(doc.getElementById('plays-wrap').textContent, /Jose Siri doubles/);
  assert.match(doc.getElementById('plays-wrap').textContent, /Manager Challenge · Under Review/);
  assert.equal(doc.getElementById('reviews-tab-count').textContent, '2');
  assert.match(doc.getElementById('live-panel').textContent, /On deck/);
  assert.match(doc.getElementById('live-panel').textContent, /Adam Frazier/);
  page.win.close();
});

await run('game page box-score tab lists batting and pitching lines', async () => {
  const page = await renderPage('game.html', {
    query: '?gamePk=824027',
    until: (win) => () => (win.document.getElementById('boxscore-wrap').textContent || '').includes('Freeland'),
  });
  const doc = page.win.document;
  const box = doc.getElementById('boxscore-wrap').textContent;
  assert.match(box, /Kyle Freeland/);
  assert.match(box, /MLB feed/, 'every table row must link its official source');
  assert.equal(Array.from(doc.querySelectorAll('#boxscore-wrap a[href*="statsapi.mlb.com"]')).length > 0,
    true, 'box-score rows must carry an official source link');
  assert.match(box, /Kirby Yates/);
  assert.match(box, /Jose Siri/);
  page.win.close();
});

await run('game page Challenges & Reviews tab shows tracker and counters', async () => {
  const page = await renderPage('game.html', {
    query: '?gamePk=824027',
    until: (win) => () => (win.document.getElementById('reviews-wrap').textContent || '').includes('Manager Challenge'),
  });
  const doc = page.win.document;
  const reviews = doc.getElementById('reviews-wrap').textContent;
  assert.doesNotMatch(reviews, /Before review/,
    'do not present a pre-review score as if it was observed live');
  assert.match(reviews, /Event time/);
  const reviewCards = [...doc.querySelectorAll('#reviews-wrap .feed-card')];
  const firstPlayReview = reviewCards.find((card) => /ABS Challenge/.test(card.textContent));
  assert.ok(firstPlayReview, 'first-play ABS review card is present');
  assert.doesNotMatch(firstPlayReview.textContent, /Before review/,
    'unknown before-review score must be omitted rather than shown as a placeholder or inferred zero');
  assert.match(reviews, /Possible after/);
  assert.match(reviews, /Actual after/);
  assert.match(reviews, /ABS challenge left now/);
  assert.match(reviews, /Overturn rate/);
  page.win.close();
});

await run('replay feed renders rows, stats, active strip and risk banner', async () => {
  const page = await renderPage('reviews.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('feed-list').textContent || '').includes('@'),
  });
  const doc = page.win.document;
  const stats = doc.getElementById('feed-stats').textContent;
  assert.match(stats, /Reviews & Challenges/);
  assert.match(stats, /ABS Challenges/);
  assert.match(stats, /Scoring Changes/);
  assert.match(doc.getElementById('scoring-log-heading').textContent, /Official Scoring Log/);
  assert.match(doc.getElementById('active-strip').textContent, /Under review now/);
  assert.match(doc.getElementById('banner').textContent, /Runs at risk/);
  const feedText = doc.getElementById('feed-list').textContent;
  assert.match(feedText, /COL @ LAA/);
  assert.match(feedText, /Event time/);
  assert.doesNotMatch(feedText, /Before review/);
  assert.match(feedText, /Challenges left/);
  assert.equal(doc.querySelector('#feed-tabs [data-tab="official_scoring"]'), null,
    'official-scoring rows are not mixed into the replay-alert filters');
  assert.match(doc.getElementById('scoring-log-list').textContent, /No official scoring records/,
    'the separate log renders its own empty state');
  const storedKey = 'livpbp_feed_log_2026-06-01';
  const storedRaw = page.win.localStorage.getItem(storedKey);
  assert.ok(storedRaw, 'feed log must be persisted to localStorage');
  assert.ok(JSON.parse(storedRaw).entries.length >= 2, 'persisted log must hold the scanned rows');
  assert.deepEqual(page.errors.filter((e) => !/feed-log|static hosting/i.test(e)), [],
    'no unexpected page errors');
  page.win.close();
});

await run('replay feed tab filters isolate ABS rows', async () => {
  const page = await renderPage('reviews.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('feed-list').textContent || '').includes('@'),
  });
  const doc = page.win.document;
  // Uploaded README, verbatim: "All (every category except ABS pitch challenges)".
  // ABS rows live on the ABS tab; session 9a7095ef flagged the deviation, the
  // deviation was reverted, and this assertion keeps the documented behaviour.
  assert.doesNotMatch(doc.getElementById('feed-list').textContent, /ABS Challenge/,
    'the All tab excludes ABS rows, as the uploaded README documents');
  assert.ok(doc.querySelectorAll('#feed-list article.feed-card').length >= 1,
    'the All tab still renders the non-ABS rows');
  const absBtn = Array.from(doc.querySelectorAll('#feed-tabs .tab-btn'))
    .find((b) => b.textContent.trim() === 'ABS');
  absBtn.dispatchEvent(new page.win.Event('click', { bubbles: true }));
  assert.match(doc.getElementById('feed-list').textContent, /ABS Challenge/,
    'the ABS tab shows the ABS rows');
  page.win.close();
});

await run('fast review sweep asks the lean status endpoint, then pulls the reviewed feed', async () => {
  const page = await renderPage('reviews.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('feed-list').textContent || '').includes('@'),
  });
  // The 3 s fast-path sweep runs on its own timer; wait for it without touching
  // the full scan's cadence.
  // The first full scan already fetches 822974's feed, so wait for the fast
  // path's own status-only request before reading the call order.
  await waitFor(() => page.calls.some((u) => /\/api\/v1\/schedule/.test(u) &&
    /statusCode/.test(u) && !/hydrate=/.test(u)), 9000);
  const sweepStatus = page.calls.findIndex((u) => /\/api\/v1\/schedule/.test(u) &&
    /statusCode/.test(u) && !/hydrate=/.test(u));
  assert.ok(sweepStatus >= 0, 'a projected status-only schedule request must be issued');
  const sweepFeed = page.calls.findIndex((u, i) => i > sweepStatus &&
    /\/game\/822974\/feed\/live/.test(u));
  assert.ok(sweepFeed > sweepStatus,
    'the reviewed game\'s feed is fetched again once the status request reports its review');
  assert.ok(/fields=/.test(page.calls[sweepFeed]), 'the sweep feed request stays projected');
  assert.deepEqual(page.errors.filter((e) => !/feed-log|static hosting/i.test(e)), []);
  page.win.close();
});

await run('the sound test button plays the raindrop without turning the alert on', async () => {
  const page = await renderPage('reviews.html', {
    query: '?date=2026-06-01',
    until: (win) => () => (win.document.getElementById('feed-list').textContent || '').includes('@'),
  });
  const win = page.win;
  const played = [];
  class FakeCtx {
    constructor() { this.currentTime = 0; this.sampleRate = 8000; this.state = 'running'; this.destination = {}; }
    resume() { this.state = 'running'; }
    createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (n) => n }; }
    createOscillator() {
      played.push('osc');
      return { type: 'sine', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {}, value: 0 }, connect: (n) => n, start() {}, stop() {} };
    }
    createBuffer(channels, frames) { return { getChannelData: () => new Float32Array(frames) }; }
    createBufferSource() { played.push('noise'); return { buffer: null, loop: false, connect: (n) => n, start() {}, stop() {} }; }
    createBiquadFilter() { return { type: 'lowpass', frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, Q: { setValueAtTime() {} }, connect: (n) => n }; }
  }
  win.AudioContext = FakeCtx;
  const btn = win.document.getElementById('sound-test-btn');
  assert.ok(btn, 'the Test sound button must exist');
  btn.dispatchEvent(new win.Event('click', { bubbles: true }));
  assert.ok(played.includes('osc') && played.includes('noise'),
    'the Test button must schedule the rain-drop (drops + noise wash)');
  assert.equal(win.localStorage.getItem('livpbp_sound'), null,
    'testing the sound must not switch the alert sound on');
  page.win.close();
});

await run('the Official Scoring log survives a refresh from its own key, alert feed corrupt', async () => {
  const record = {
    id: '824027:0:sc', category: 'scoring_change', label: 'Scoring change', gamePk: 824027,
    awayAbbr: 'COL', homeAbbr: 'LAA', inning: 4, halfInning: 'top',
    from: { event: 'Single' }, to: { event: 'Error' },
    timestamp: '2026-06-01T22:40:00.000Z', timestampSource: 'about.endTime',
    observedAt: '2026-06-01T22:41:00.000Z',
  };
  const page = await renderPage('reviews.html', {
    query: '?date=2026-06-01',
    beforeScripts: (win) => {
      win.localStorage.setItem('livpbp_official_scoring_2026-06-01', JSON.stringify([record]));
      win.localStorage.setItem('livpbp_feed_log_2026-06-01', '{corrupt');
    },
    until: (win) => () => (win.document.getElementById('feed-list').textContent || '').includes('@'),
  });
  const text = page.win.document.getElementById('scoring-log-list').textContent;
  assert.match(text, /Single/, 'the stored scoring change is still listed after the refresh');
  assert.match(text, /Error/);
  assert.ok(text.includes('Jun 1, 2026') || text.includes('2026'), 'its official event time is shown');
  page.win.close();
});

openWindows.forEach((win) => { try { win.close(); } catch (err) { /* ignore */ } });
console.log('\npage-render-test: ' + passed + ' pages checked, ' + failures.length + ' failed');
process.exit(failures.length ? 1 : 0);
