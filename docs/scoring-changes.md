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
| `reviews.html` → **Official Scoring Log** panel | Separate refresh-persistent table for `Official Scorer Ruling Pending` and observed scoring changes; each row links to its game feed and remains outside ordinary alert playback | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) · [MLB `eventTypes` Registry](https://statsapi.mlb.com/api/v1/eventTypes) |
| `reviews.html` → **Flagged** tab | Payload edits without reclassification, vanished plays, or backwards-moving challenge counters | [Published Replay Feed (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/reviews.html) · [MLB `gameStatus` Registry](https://statsapi.mlb.com/api/v1/gameStatus) |
| `game.html` → **Challenges & Reviews** tab | Structured reviews, Official Scorer Ruling Pending entries, and tab badge count | [Published Game View (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/game.html?gamePk=775296) · [MLB Feed (`775296`)](https://statsapi.mlb.com/api/v1.1/game/775296/feed/live) |
| `index.html` → Scoreboard cards | `✏️ N scoring change(s)` badge read from persisted per-date `FeedLog` | [Published Scoreboard (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/) · [MLB Schedule (`2024-10-30`)](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2024-10-30&hydrate=linescore) |

Replay rows use the source play's `about.endTime` (or `about.startTime` when no end time is supplied) as the event timestamp. `observedAt` records when this browser processed the response and is not shown or substituted for event time; when the official feed has no event time, the row has no event timestamp and sorts after timestamped rows (stable by ID), never by retrieval time. A missing prior play/score is left unknown rather than rendered as 0–0. See the official [MLB live feed](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live).

### Explicit Verification Limits

1. **Observation window required:** A scoring change can only be detected if the browser observed the play's earlier classification before MLB updated the payload. Opening a Final game after a ruling has already been applied shows the final official play state, not a synthetic historical diff.
2. **Static Pages persistence:** On GitHub Pages (`https://snapquast73-boop.github.io/LIVPBP1/`), `assets/js/feed-log.js` persists up to 7 dates / 500 entries in browser `localStorage`; the optional local `server.mjs` disk/SSE bridge is not active on static Pages hosting and fails open cleanly.
3. **The Official Scoring log has its own storage key** (`livpbp_official_scoring_<date>`, up to 30 dates / 600 rows per date). It is read and written separately from the replay-alert envelope (`livpbp_feed_log_<date>`), so clearing, pruning or corrupting the alert log cannot empty the log, and a storage error while writing the log can never suppress an alert that has already chimed. `tools/reviews-feed-test.mjs` and `tools/page-render-test.mjs` prove both directions.
4. **Fast review sweep:** while any game is Live, a projected status-only schedule request (`fields=…statusCode…`, no game feeds) runs every 3 s; a game whose official `statusCode` is a review state (`M*`, `N*`, `IH`) gets its own `feed/live` request immediately instead of waiting for the next full scan. Its total request volume therefore rises. The interval is this page's polling target, not an MLB latency promise: the API's HTTP 429 quiet window always wins, and MLB's publication delay per ruling is not measurable from the browser. A row seen only through the schedule status shows MLB's own `detailedState`/`reason` with a deliberately blank event time until the feed publishes the matching detail.
