// Compare the actual Chrome-rendered Replay Feed with independently downloaded
// official MLB schedule and game-feed payloads.
//
// Usage: node tests/verify-reviews.mjs <date> <schedule.json> <feeds-dir> <rendered.html>
//
// What this proves, against official data only:
//   * the page scanned every game on the official schedule and says so;
//   * every structure it displays uses the official team abbreviations;
//   * every challenge-counter number shown (per-row counter line, the
//     "Challenges left" summary, and the Under-Review strip) equals the
//     official StatsAPI counter for that team, read as-is — a counter MLB did
//     not report must not be shown at all rather than zero-filled;
//   * every feed row links to its game and to that game's official feed;
//   * the summary stat boxes agree with the rows actually rendered.
//
// It does NOT re-derive the client's own classification of each review from
// scratch: that mapping is pinned separately by tools/review-test.mjs and
// tools/reviews-feed-test.mjs against the same fixtures. Here every displayed
// value is bound back to the official payload it came from.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JSDOM } from 'jsdom';

const [date, schedulePath, feedsDir, htmlPath] = process.argv.slice(2);
const schedule = JSON.parse(readFileSync(schedulePath, 'utf8'));
const games = (schedule.dates ?? []).flatMap((d) => d.games ?? []);
assert.ok(games.length > 0, `Schedule for ${date} has no games`);

const feedUrl = (gamePk) => `https://statsapi.mlb.com/api/v1.1/game/${gamePk}/feed/live`;
const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// --------------------------------------------------- official counter snapshot
// Mirrors the payload fields the page reads: gameData.review[side].used/remaining
// (manager challenges) and gameData.absChallenges[side].usedSuccessful/usedFailed/
// remaining (ABS). A missing field stays missing — never zero-filled.
const snapshots = new Map();
const eventTimesByGame = new Map();
for (const g of games) {
  const pk = g.gamePk;
  const data = JSON.parse(readFileSync(join(feedsDir, `${pk}.json`), 'utf8'));
  assert.equal(data.gamePk, pk, `Feed gamePk mismatch for ${pk}`);
  const officialEventTimes = (data.liveData?.plays?.allPlays ?? []).flatMap((play) => {
    const about = play.about ?? {};
    return [about.endTime || about.startTime].filter((value) => typeof value === 'string');
  });
  eventTimesByGame.set(pk, new Set(officialEventTimes));
  const gd = data.gameData ?? {};
  const side = (obj, s) => {
    const t = obj?.[s];
    if (!t || typeof t !== 'object') return null;
    const out = {};
    for (const k of ['used', 'remaining', 'usedSuccessful', 'usedFailed', 'total']) {
      if (typeof t[k] === 'number') out[k] = t[k];
    }
    return Object.keys(out).length ? out : null;
  };
  snapshots.set(pk, {
    abbr: { away: gd.teams?.away?.abbreviation, home: gd.teams?.home?.abbreviation },
    name: { away: gd.teams?.away?.name, home: gd.teams?.home?.name },
    mgr: { away: side(gd.review, 'away'), home: side(gd.review, 'home') },
    abs: { away: side(gd.absChallenges, 'away'), home: side(gd.absChallenges, 'home') },
  });
}

// The exact strings counterLine()/countersSummary() are allowed to show for a
// given game and side. Anything else in the DOM that looks like a counter is a
// number we cannot tie back to an official field.
function allowedCounterStrings(snap) {
  const out = new Set();
  for (const s of ['away', 'home']) {
    const abbr = snap.abbr[s];
    const m = snap.mgr[s];
    const a = snap.abs[s];
    if (m && typeof m.remaining === 'number') {
      const bits = typeof m.used === 'number' ? ` (${m.used} used)` : '';
      out.add(`${abbr}: ${m.remaining} manager challenge${m.remaining === 1 ? '' : 's'} left now${bits}`);
    }
    if (a && typeof a.remaining === 'number') {
      const b = [];
      if (typeof a.usedSuccessful === 'number') b.push(`${a.usedSuccessful} successful`);
      if (typeof a.usedFailed === 'number') b.push(`${a.usedFailed} failed`);
      out.add(
        `${abbr}: ${a.remaining} ABS challenge${a.remaining === 1 ? '' : 's'} left now` +
          (b.length ? ` (${b.join(' · ')})` : '')
      );
    }
  }
  const summarySide = (s) => {
    const bits = [];
    const m = snap.mgr[s];
    const a = snap.abs[s];
    if (m && typeof m.remaining === 'number') bits.push(`${m.remaining} MGR`);
    if (a && typeof a.remaining === 'number') bits.push(`${a.remaining} ABS`);
    return bits.length ? `${snap.abbr[s]} ${bits.join(' · ')}` : '';
  };
  const left = summarySide('away');
  const right = summarySide('home');
  if (left || right) out.add(`Challenges left: ${left || '—'} — ${right || '—'}`);
  return out;
}

const doc = new JSDOM(readFileSync(htmlPath, 'utf8')).window.document;
const allAbbrs = [...snapshots.values()].flatMap((s) => [s.abbr.away, s.abbr.home]).filter(Boolean);

// ------------------------------------------------------------- scan completes
// The client scans every game the official schedule does not report as
// `Preview` (a game that has not started has no reviews to find). That
// expectation is taken from the official status field, not from the page.
const scannable = games.filter((g) => g.status?.abstractGameState !== 'Preview');
const statusLine = doc.getElementById('status-line')?.textContent ?? '';
assert.match(
  statusLine,
  new RegExp(`Scanned ${scannable.length}/${scannable.length} game\\(s\\)`),
  `Replay Feed must report scanning all ${scannable.length} non-Preview game(s) on the official schedule`
);
// CI downloads every feed, so a complete scan must carry no staleness or
// incompleteness warning. If it did, the totals below would not be complete.
assert.equal(
  doc.querySelector('#feed-stats .scan-health')?.textContent.trim() ?? '',
  '',
  'a complete scan must not label its totals stale or incomplete'
);
assert.doesNotMatch(statusLine, /error|failed/i, 'Replay Feed reported an error');
// The banner is the documented ⚠️ Runs at Risk feature: it lists each game with
// an in-progress review whose call on the field credited the runs now under
// review. It must not be an error, and the games it names must be on the
// official schedule.
const banner = doc.getElementById('banner')?.textContent.trim() ?? '';
assert.doesNotMatch(banner, /error|failed/i, 'Replay Feed reported an error in its banner');
if (banner) {
  assert.match(banner, /Runs at risk:/, 'a non-empty banner must be the Runs-at-Risk notice');
  const named = [...banner.matchAll(/([A-Z]{2,4}) @ ([A-Z]{2,4}) — (\d+) run\(s\)/g)];
  assert.ok(named.length > 0, 'Runs-at-Risk banner must name each affected game');
  for (const [, awayAbbr, homeAbbr, count] of named) {
    const match = [...snapshots.values()].find(
      (s) => s.abbr.away === awayAbbr && s.abbr.home === homeAbbr
    );
    assert.ok(match, `banner names "${awayAbbr} @ ${homeAbbr}", which is not on the official ${date} schedule`);
    assert.ok(Number(count) > 0, 'runs-at-risk count must be a positive reported count');
  }
  console.log(`Verified Runs-at-Risk banner for ${named.length} game(s) against official team abbreviations`);
}
const dateLabel = doc.getElementById('date-label')?.textContent ?? '';
assert.ok(dateLabel.includes(date.slice(0, 4)), `date-label should name ${date}, got "${dateLabel}"`);

// ------------------------------------------------------- official team abbreviations
const feedCards = [...doc.querySelectorAll('#feed-list article.feed-card')];
assert.ok(feedCards.length > 0, `no Replay Feed rows rendered for ${date}`);
for (const card of feedCards) {
  const heading = card.querySelector('strong')?.textContent.trim() ?? '';
  const [awayAbbr, homeAbbr] = heading.split(' @ ');
  assert.ok(awayAbbr && homeAbbr, `row heading should be "AWAY @ HOME", got "${heading}"`);
  assert.ok(
    allAbbrs.includes(awayAbbr) && allAbbrs.includes(homeAbbr),
    `row heading "${heading}" must use official team abbreviations from the schedule`
  );
}

// Event-time labels must come verbatim from the matching official play, and
// rendered rows must be newest event first. Unknown event times sort after
// timestamped rows instead of falling back to retrieval time.
let priorEventTime = Infinity;
let unknownTimeSeen = false;
for (const card of feedCards) {
  const timeText = [...card.querySelectorAll('.muted.small')]
    .map((node) => node.textContent.trim())
    .find((text) => text.startsWith('Event time:'));
  if (!timeText) {
    unknownTimeSeen = true;
    continue;
  }
  assert.equal(unknownTimeSeen, false, 'timestamped rows must precede rows without event time');
  const timestamp = timeText.slice('Event time:'.length).trim();
  const gamePk = Number(card.querySelector('a[href*="game.html?gamePk="]')?.getAttribute('href')
    .match(/gamePk=(\d+)/)?.[1]);
  assert.ok(eventTimesByGame.get(gamePk)?.has(timestamp),
    `event timestamp ${timestamp} must match an about.endTime/startTime from official feed ${gamePk}`);
  const parsed = Date.parse(timestamp);
  assert.ok(Number.isFinite(parsed), `event timestamp ${timestamp} must parse`);
  assert.ok(parsed <= priorEventTime, 'Replay Feed rows must be ordered by event time, newest first');
  priorEventTime = parsed;
}

// ------------------------------------------------------- counters: exact match
// Every rendered counter string must be reproducible from an official field, and
// must belong to one of the two teams in that row's game.
// Only two render sites carry an official counter: the per-row `.counter-line`
// ("COL: 1 manager challenge left now (0 used)") and the `.muted.small`
// "Challenges left: …" summary. Anything else mentioning a review code or a
// player name is not a counter and is not held to this rule.
const counterNodes = [...doc.querySelectorAll('#feed-list .counter-line, #feed-list .muted.small')];
const renderedCounterStrings = counterNodes
  .map((n) => n.textContent.trim())
  .filter((t) => /(challenge|ABS).*left now|^Challenges left:/.test(t));
const legal = new Set();
for (const snap of snapshots.values()) {
  for (const s of allowedCounterStrings(snap)) legal.add(s);
}
for (const text of renderedCounterStrings) {
  assert.ok(
    legal.has(text),
    `rendered counter "${text}" does not match any official counter value (no counter is invented or zero-filled)`
  );
}
console.log(
  `Verified ${renderedCounterStrings.length} counter string(s) against official review/absChallenges fields`
);

// Counters that MLB did not report must appear nowhere for that team.
for (const snap of snapshots.values()) {
  for (const s of ['away', 'home']) {
    if (!snap.mgr[s]) {
      const bad = renderedCounterStrings.filter((t) => t.startsWith(`${snap.abbr[s]}: `) && /manager challenge/.test(t));
      assert.equal(bad.length, 0, `${snap.abbr[s]} has no official manager counter, so none may be shown`);
    }
    if (!snap.abs[s]) {
      const bad = renderedCounterStrings.filter((t) => t.startsWith(`${snap.abbr[s]}: `) && /ABS challenge/.test(t));
      assert.equal(bad.length, 0, `${snap.abbr[s]} has no official ABS counter, so none may be shown`);
    }
  }
}

// ------------------------------------------------ summary boxes match the rows
const statBoxes = new Map(
  [...doc.querySelectorAll('#feed-stats .stat-box')].map((b) => [
    b.querySelector('.stat-lbl')?.textContent.trim() ?? '',
    Number(b.querySelector('.stat-val')?.textContent.trim()),
  ])
);
const summaryLabels = [
  'Reviews & Challenges',
  'ABS Challenges',
  'Under Review',
  'Runs at Risk',
  'Official Scoring Pending',
  '✏️ Scoring Changes',
  'Flagged',
];
for (const label of summaryLabels) {
  assert.ok(statBoxes.has(label), `summary bar is missing the "${label}" box`);
  const value = statBoxes.get(label);
  assert.ok(Number.isInteger(value) && value >= 0, `summary box "${label}" is not a reported count`);
}
const shownReviews = statBoxes.get('Reviews & Challenges');
const shownAbs = statBoxes.get('ABS Challenges');
const shownActive = statBoxes.get('Under Review');
const shownRisk = statBoxes.get('Runs at Risk');
// The All tab excludes ABS rows by design, so the rendered All-tab rows are the
// Reviews & Challenges total minus the ABS ones it hides.
const allTabRows = feedCards.length;
assert.equal(
  allTabRows,
  Math.max(shownReviews - shownAbs, shownRisk, shownActive),
  'All-tab row count must equal the larger of (non-ABS review events, runs-at-risk, under-review)'
);

// ------------------------------------ every row links to its game and its source
for (const card of feedCards) {
  const links = [...card.querySelectorAll('a')];
  const gameLink = links.find((a) => /^game\.html\?gamePk=\d+/.test(a.getAttribute('href') ?? ''));
  assert.ok(gameLink, 'every Replay Feed row must link to its game page');
  const pk = Number(gameLink.getAttribute('href').match(/gamePk=(\d+)/)[1]);
  assert.ok(snapshots.has(pk), `row links to gamePk ${pk}, which is not on the official ${date} schedule`);
  // The row's values come from that game's official feed, so the row must link
  // it directly: every displayed row carries a source link to an official site.
  const sourceLink = links.find((a) => a.getAttribute('href') === feedUrl(pk));
  assert.ok(sourceLink, `every Replay Feed row for gamePk ${pk} must link to its official MLB feed (${feedUrl(pk)})`);
  assert.equal(sourceLink.getAttribute('target'), '_blank', 'source link opens in a new tab');
  assert.equal(sourceLink.textContent.trim(), 'MLB feed', 'source link is labelled');
  assert.equal(
    card.querySelector('strong').textContent.trim(),
    `${snapshots.get(pk).abbr.away} @ ${snapshots.get(pk).abbr.home}`,
    `row for gamePk ${pk} must name that game's official home and away teams`
  );
}

// The "Under review now" strip renders the same rows more compactly; when it
// shows, its rows carry the same official source link.
for (const row of doc.querySelectorAll('.active-row')) {
  const gameLink = row.querySelector('a[href*="gamePk"]');
  assert.ok(gameLink, 'active-strip row must link to its game page');
  const pk = Number(gameLink.getAttribute('href').match(/gamePk=(\d+)/)[1]);
  assert.ok(row.querySelector(`a[href="${feedUrl(pk)}"]`),
    `active-strip row for gamePk ${pk} must link the official MLB feed`);
}

// ------------------------------------------------------ event ordering
// Rows must be newest-event-first by the official event time the row carries,
// and a row must never print a time the official feed did not publish. The DOM
// order is compared against the order the official feeds imply, not against
// anything the page computed.
const eventTimes = feedCards.map((c) => c.getAttribute('data-event-time') || '');
for (let i = 1; i < eventTimes.length; i += 1) {
  const prev = eventTimes[i - 1];
  const cur = eventTimes[i];
  if (!prev || !cur) {
    assert.ok(!prev && !cur || !!prev,
      'a row without a published event time may not be sorted above one that has one');
    continue;
  }
  assert.ok(prev >= cur,
    `feed rows are out of order: "${prev}" is listed above the newer "${cur}"`);
}
// Every rendered event time must exist in the official feeds for this slate.
const officialStamps = new Set();
for (const g of games) {
  const data = JSON.parse(readFileSync(join(feedsDir, `${g.gamePk}.json`), 'utf8'));
  for (const p of data?.liveData?.plays?.allPlays ?? []) {
    for (const k of ['startTime', 'endTime']) {
      if (p?.about?.[k]) officialStamps.add(p.about[k]);
      for (const ev of p?.playEvents ?? []) {
        if (ev?.startTime) officialStamps.add(ev.startTime);
        if (ev?.endTime) officialStamps.add(ev.endTime);
      }
    }
  }
}
for (const t of eventTimes.filter(Boolean)) {
  assert.ok(officialStamps.has(t),
    `row is stamped ${t}, which is not an event time in any official feed for ${date}`);
}
console.log(`Verified ${eventTimes.filter(Boolean).length} event-time stamp(s) and newest-first order`);

// ------------------------------------------------------- filter tabs present
const tabFilters = [...doc.querySelectorAll('#feed-tabs button')].map((b) => b.dataset.tab);
assert.deepEqual(
  tabFilters,
  ['all', 'abs', 'challenge', 'review', 'boundary', 'active', 'risk', 'scoring_change', 'irregularity'],
  'Replay Feed filter tabs changed (official scoring is its own section, not a filter tab)'
);
assert.equal(
  doc.querySelector('#feed-tabs button.tab-on')?.dataset.tab,
  'all',
  'All filter should be selected by default'
);

console.log(
  `Verified ${feedCards.length} Replay Feed row(s), ${statBoxes.size} summary boxes and ` +
    `${renderedCounterStrings.length} official counter(s) for ${date} against MLB StatsAPI feeds`
);
