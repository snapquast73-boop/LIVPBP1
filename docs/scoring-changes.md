# Official Scoring Changes — Detection, Scope, and Verification Limits

## 1. Official Definition & Source

An **official scoring change** reclassifies a completed play (for example, changing a hit to a fielding error or vice versa, changing a fielder's choice to a single, changing an earned run to unearned, or changing defensive indifference to a stolen base).

MLB publishes official post-game scoring changes on [`https://www.mlb.com/official-information/scoring-changes`](https://www.mlb.com/official-information/scoring-changes) (verified live `2026-11-22`), stating verbatim:

> `"The below details all Official Scoring changes that have occurred following the conclusion of the listed games. Changes can be made by the Official Scorer, Elias Sports Bureau, or following a review initiated by a player or club."`

That page is a human-readable log rather than a JSON endpoint, and the MLB StatsAPI `feed/live` payload carries **no dedicated scoring-change flag** (verified against [`https://statsapi.mlb.com/api/v1.1/game/822974/feed/live`](https://statsapi.mlb.com/api/v1.1/game/822974/feed/live) and [`https://statsapi.mlb.com/api/v1/eventTypes`](https://statsapi.mlb.com/api/v1/eventTypes)). Separately, undecided in-game rulings carry explicit official event codes `os_ruling_pending_primary` and `os_ruling_pending_prior` (`"Official Scorer Ruling Pending"` in [`GET /api/v1/eventTypes`](https://statsapi.mlb.com/api/v1/eventTypes)).

---

## 2. Consecutive-Poll Snapshot Diffing (`assets/js/reviews.js`)

Because the StatsAPI exposes no historical diff marker inside a single snapshot, `Reviews.snapshotPlays` records the official classification fields of each completed play on each poll and `Reviews.diffSnapshots` compares consecutive polls:

| Compared Field / Condition | What Is Detected | Official Source |
| --- | --- | --- |
| `result.eventType`, `result.isOut`, `count.outs`, `runners[].details.movementReason` | Official play reclassification (`scoring_change` row showing observed initial call, observed final ruling, and official `awayScore`/`homeScore` after the play) | [MLB Live Feed Schema (`822974`)](https://statsapi.mlb.com/api/v1.1/game/822974/feed/live?fields=liveData,plays,allPlays,about,atBatIndex,result,event,eventType,isOut,awayScore,homeScore,count,outs,runners,details,movementReason) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) |
| `result.eventType` or `playEvents[].details.eventType` in `{"os_ruling_pending_primary", "os_ruling_pending_prior"}` | Active `"Official Scorer Ruling Pending"` notice (never removes a run from the score) | [MLB `eventTypes` Registry](https://statsapi.mlb.com/api/v1/eventTypes) |
| Payload description / RBI / score edit with **no** classification change | Flagged as an **irregularity** (`"payload edit without reclassification"`), never silently rewritten or inferred | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) |
| Previously observed `atBatIndex` absent on a later poll | Flagged as an **irregularity** (`"play disappeared from payload"`), never hidden | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) |

---

## 3. UI Surfaces & Persistence

| Surface | Rendered Output | Official Source |
| --- | --- | --- |
| `reviews.html` → **Official Scoring** tab | Dedicated section for `Official Scorer Ruling Pending` and observed scoring changes; these records share the refresh-persistent log but are filtered out of the ordinary review/challenge alert stream | [Published Replay Feed (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/reviews.html) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) · [MLB `eventTypes` Registry](https://statsapi.mlb.com/api/v1/eventTypes) |
| `reviews.html` → **Flagged** tab | Payload edits without reclassification, vanished plays, or backwards-moving challenge counters | [Published Replay Feed (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/reviews.html) · [MLB `gameStatus` Registry](https://statsapi.mlb.com/api/v1/gameStatus) |
| `game.html` → **Challenges & Reviews** tab | Structured reviews, Official Scorer Ruling Pending entries, and tab badge count | [Published Game View (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/game.html?gamePk=775296) · [MLB Feed (`775296`)](https://statsapi.mlb.com/api/v1.1/game/775296/feed/live) |
| `index.html` → Scoreboard cards | `✏️ N scoring change(s)` badge read from persisted per-date `FeedLog` | [Published Scoreboard (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/) · [MLB Schedule (`2024-10-30`)](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2024-10-30&hydrate=linescore) |

Replay rows use the source play's `about.endTime` (or `about.startTime` when no end time is supplied) as the event timestamp. `observedAt` records when this browser processed the response and is not shown or substituted for event time; when the official feed has no event time, the row has no event timestamp and sorts after timestamped rows (stable by ID), never by retrieval time. A missing prior play/score is left unknown rather than rendered as 0–0. See the official [MLB live feed](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live).

### Explicit Verification Limits

1. **Observation window required:** A scoring change can only be detected if the browser observed the play's earlier classification before MLB updated the payload. Opening a Final game after a ruling has already been applied shows the final official play state, not a synthetic historical diff.
2. **Static Pages persistence:** On GitHub Pages (`https://snapquast73-boop.github.io/LIVPBP1/`), `assets/js/feed-log.js` persists up to 7 dates / 500 entries in browser `localStorage`; the optional local `server.mjs` disk/SSE bridge is not active on static Pages hosting and fails open cleanly.

---

## 4. The separate Official Scoring section (`assets/js/scoring-log.js`)

Pending rulings and scoring changes are logged in their **own section** of the
Replay Feed page, deliberately isolated from the alert path:

| Property | Implementation | Why |
| --- | --- | --- |
| Own script | `assets/js/scoring-log.js`, loaded by `reviews.html` after `feed-log.js` | A regression in the alert code cannot empty the log, and a log error cannot block an alert | [LIVPBP1 reviews.html](https://github.com/snapquast73-boop/LIVPBP1/blob/main/reviews.html) · [scoring-log.js](https://github.com/snapquast73-boop/LIVPBP1/blob/main/assets/js/scoring-log.js) |
| Own storage | `localStorage` key `livpbp_official_scoring_v1` (600 records, 30 days) | Survives a refresh, a tab close and a later visit; separate from the Replay Feed's per-date envelopes | [LIVPBP1 reviews.html](https://github.com/snapquast73-boop/LIVPBP1/blob/main/reviews.html) |
| No alert coupling | the module never calls `ReplayFeed.chime()` and never touches `Notification` | Logging a ruling can never make a sound fire, be swallowed, or be counted as an event | [reviews-feed.js](https://github.com/snapquast73-boop/LIVPBP1/blob/main/assets/js/reviews-feed.js) |
| Event time, not fetch time | each record carries the play's official `about.endTime`/`startTime` via `Reviews.eventTimeOf` (`assets/js/reviews.js`) | You asked for the time the event happened; the retrieval time is stored separately as `observedAt` and only used to break ties | [MLB Feed (824027 times)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=liveData,plays,allPlays,about,atBatIndex,startTime,endTime) |
| History kept | a pending record is closed with `resolvedAs` + `resolvedSeenAt`; the first-seen time is preserved | A ruling that resolves later stays reviewable instead of being overwritten | [MLB `eventTypes` Registry](https://statsapi.mlb.com/api/v1/eventTypes) |

A scoring change still requires the browser to have observed the earlier
classification (limit 1 above); opening a game after the ruling shows the final
official state and is labelled as such rather than reconstructed.

Official sources for the event codes: [MLB `eventTypes`](https://statsapi.mlb.com/api/v1/eventTypes) ·
[MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) ·
[MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live).
