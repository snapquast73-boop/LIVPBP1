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
| `result.eventType`, `result.isOut`, `count.outs`, `runners[].details.movementReason`, `runners[].details.earned` | Official play reclassification (`scoring_change` row with exact before/after official wording, score, outs, count, pitch count, earned/unearned run count changes, official play occurrence timestamp, and `metaData.timeStamp`). Incomplete live plate appearances transitioning from empty `eventType` to their first outcome are skipped unless previously marked pending. | [MLB Live Feed Schema (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=liveData,plays,allPlays,about,atBatIndex,isComplete,startTime,endTime,result,event,eventType,isOut,awayScore,homeScore,count,outs,runners,details,movementReason,earned) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) |
| `result.eventType` or `playEvents[].details.eventType` in `{"os_ruling_pending_primary", "os_ruling_pending_prior"}` | Active `"Official Scorer Ruling Pending"` notice (never removes a run from the score); reconciled automatically to `resolved` with duration when the official call lands | [MLB `eventTypes` Registry](https://statsapi.mlb.com/api/v1/eventTypes) |
| `GET /api/v1/game/changes?sportId=1&updatedSince={ISO}` | On-demand list of games modified after a UTC timestamp for detecting delayed post-game or next-day official scoring revisions | [MLB `game/changes` API](https://statsapi.mlb.com/api/v1/game/changes?sportId=1&updatedSince=2026-06-01T00:00:00Z) |
| Payload description / RBI / score edit with **no** classification change (on an already-scored play) | Flagged as an **irregularity** (`"payload edit without reclassification"`), never silently rewritten or inferred | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) |
| Previously observed `atBatIndex` absent on a later poll | Flagged as an **irregularity** (`"play disappeared from payload"`), never hidden | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) |

---

## 3. UI Surfaces & Decoupled Persistence

| Surface | Rendered Output | Official Source |
| --- | --- | --- |
| `scoring.html` (**Dedicated Official Scoring Log**, decoupled) | Isolated, persistent table of `os_pending` (open & resolved) and `scoring_change` rows under its own `localStorage` namespace (`livpbp_scoring_log_YYYY-MM-DD`, 30 days / 1,000 rows per date), optional `/api/scoring-log` disk endpoint in `server.mjs`, independent live scanner (3s/5s/15s + 30-min post-final grace), `game/changes` probe, and CSV/JSON export & JSON import — never disrupts Replay Feed alerts | [Published Scoring Log (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/scoring.html) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) |
| `reviews.html` → **✏️ Scoring Changes** & **All** tabs | Observed `Initial call` → `Final ruling`, verbatim before/after wording, official play timestamp (down to the second), `Score after play`, revision trail, and direct `MLB feed` link | [Published Replay Feed (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/reviews.html) · [MLB Scoring Changes Log](https://www.mlb.com/official-information/scoring-changes) |
| `reviews.html` → **Flagged** tab | Payload edits without reclassification, vanished plays, or backwards-moving challenge counters | [Published Replay Feed (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/reviews.html) · [MLB `gameStatus` Registry](https://statsapi.mlb.com/api/v1/gameStatus) |
| `game.html` → **Challenges & Reviews** tab | Structured reviews with second-precision official event timestamps, live-captured before/after state, and tab badge count | [Published Game View (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/game.html?gamePk=775296) · [MLB Feed (`775296`)](https://statsapi.mlb.com/api/v1.1/game/775296/feed/live) |
| `index.html` → Scoreboard cards | `✏️ N scoring change(s)` badge read from persisted per-date `FeedLog` | [Published Scoreboard (`LIVPBP1`)](https://snapquast73-boop.github.io/LIVPBP1/) · [MLB Schedule (`2024-10-30`)](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2024-10-30&hydrate=linescore) |

### Explicit Verification Limits

1. **Real-time observation window required:** A scoring change can only be detected if the client observed the play's earlier classification before MLB updated the payload. Empirical check on archived game `823088` (`2026-09-10`, `atBatIndex: 66`) confirms MLB consolidates archived timecodes (`20260910_224025` → `20260910_224035`), so historical `?timecode=` snapshots cannot recover intermediate rulings retroactively.
2. **Static Pages persistence:** On GitHub Pages (`https://snapquast73-boop.github.io/LIVPBP1/`), `assets/js/scoring-log.js` persists up to **30 dates / 1,000 rows per date** in its isolated `localStorage` namespace (plus CSV/JSON export & import), separate from `assets/js/feed-log.js` (**7 dates / 500 rows**). For 24/7 browser-off capture, run the optional local `server.mjs` (`data/scoring-log-YYYY-MM-DD.json` & `data/feed-log-YYYY-MM-DD.json`) on `localhost`.
