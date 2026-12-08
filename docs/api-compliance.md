# API Compliance and Request Budget

## 1. Governing Notices Verified Against Official Sources (2026-11-22)

Every MLB StatsAPI JSON payload carries the following copyright header (verified live on `2026-11-22` at [`GET https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2024-10-30&hydrate=linescore`](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2024-10-30&hydrate=linescore)):

> `"Copyright 2026 MLB Advanced Media, L.P.  Use of any content on this page acknowledges agreement to the terms posted here http://gdx.mlb.com/components/copyright.txt"`

The linked MLBAM copyright notice ([`http://gdx.mlb.com/components/copyright.txt`](http://gdx.mlb.com/components/copyright.txt), verified live `2026-11-22`) states verbatim:

> `"The accounts, descriptions, data and presentation in the referring page (the \"Materials\") are proprietary content of MLB Advanced Media, L.P (\"MLBAM\"). Only individual, non-commercial, non-bulk use of the Materials is permitted and any other use of the Materials is prohibited without prior written authorization from MLBAM."`

MLB.com's Terms of Use §1 ([`https://www.mlb.com/official-information/terms-of-use`](https://www.mlb.com/official-information/terms-of-use), verified live `2026-11-22`) further states:

> `"Except for downloading one copy of the MLB Digital Properties on any single device for your personal, non-commercial home use, you must not reproduce, prepare derivative works based upon, distribute, perform or display the MLB Digital Properties without first obtaining the written permission of MLB or otherwise as expressly set forth in the terms and conditions of the MLB Digital Properties."`

**Flagged for review:** Whether public GitHub Pages hosting falls within individual non-commercial use without separate written authorization is **UNVERIFIED** and cannot be resolved by software; this open legal question is published on [`flagged.html`](../flagged.html) with links to both official documents.

---

## 2. Enforced Request Budget (Updated 2026-12-07)

| Surface | Polling Cadence | Requests per Poll | Official Endpoint |
| --- | --- | --- | --- |
| `index.html` scoreboard (hydrated) | Every **5 s** while any game is `Live`; **60 s** otherwise (`LIVE_POLL_MS` / `IDLE_POLL_MS` in `assets/js/scoreboard.js`) | 1 | [MLB Schedule Hydrated](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-06-01&hydrate=team,linescore,probablePitcher,decisions,review,flags) |
| `index.html` status sweep | Every **2 s** while any game is `Live` (`STATUS_SWEEP_MS` in `assets/js/scoreboard.js`) | 1 (projected) | [MLB Schedule Status Projection](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-06-01&fields=dates,games,gamePk,status,statusCode,detailedState,abstractGameState,reason) |
| `game.html` game view | Every **2 s** while `Live` (**1.5 s** when actively in review); **30 s** for `Preview` / `Final` (`LIVE_POLL_MS` / `REVIEW_POLL_MS` / `FINAL_POLL_MS` in `assets/js/game.js`) | 1 | [MLB Live Game Feed](https://statsapi.mlb.com/api/v1.1/game/775296/feed/live) |
| `reviews.html` Replay Feed | Default **2 s** while any game is `Live` (**1.5 s** during active reviews; user-selectable **2 s / 5 s / 10 s**); **30 s** for recently-Final games (30-min post-final grace window); settled Final games skipped on repeat live ticks; **60 s** idle (`assets/js/reviews-feed.js`) | 1 schedule + active/grace `fields`-projected feeds | [MLB Projected Review Feed](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=gamePk,metaData,wait,timeStamp,gameData,review,absChallenges,away,home,used,remaining,usedSuccessful,usedFailed,liveData,plays,allPlays,about,atBatIndex,startTime,endTime,reviewDetails,reviewType,challengeTeamId,isOverturned,inProgress,playEvents,index) |
| `reviews.html` live status sweep | Every **1.5 s** while any game is `Live` (`STATUS_SWEEP_MS` in `assets/js/reviews-feed.js`); triggers immediate single-game fetch when a `statusCode` enters a review state | 1 (projected) | [MLB Schedule Status Projection](https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=2026-09-10&fields=dates,games,gamePk,status,statusCode,detailedState,abstractGameState,reason) |
| `scoring.html` Official Scoring Log (decoupled) | Default **3 s** while `Live` (user-selectable **3 s / 5 s / 15 s**; pauseable); **30 s** post-final grace window; **60 s** idle (`assets/js/scoring-page.js`) | 1 schedule + active/grace `fields`-projected feeds | [MLB Live Feed (`824027`)](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live) |
| `scoring.html` delayed-changes probe | On-demand button click (`Check game/changes API`) | 1 | [MLB `game/changes` API](https://statsapi.mlb.com/api/v1/game/changes?sportId=1&updatedSince=2026-06-01T00:00:00Z) |
| `gameStatus` registry lookup | Once per page load (`MLBAPI.getGameStatusRegistry()`), cached 24 h in memory | 1 | [MLB `gameStatus` Registry](https://statsapi.mlb.com/api/v1/gameStatus) |
| Hit-forecast player inputs | On-demand when active matchup or `Props & Matchup` tab is visible; cached 10 minutes in memory | Up to 3 per active batter/pitcher pair | [MLB People Stats](https://statsapi.mlb.com/api/v1/people/660271/stats?stats=season,statSplits,gameLog&group=hitting&sitCodes=vl,vr&season=2026) |

**Server advisory note (`metaData.wait`):** Live `feed/live` payloads include `metaData.wait: 10` (verified `2026-12-07` on [`824027`](https://statsapi.mlb.com/api/v1.1/game/824027/feed/live?fields=metaData,wait,timeStamp) and [`775296`](https://statsapi.mlb.com/api/v1.1/game/775296/feed/live?fields=metaData,wait,timeStamp)). Because MLB publishes no public unauthenticated WebSocket/SSE stream, the Replay Feed defaults to `2 s` for low alert latency while offering a `10 s` selector matching `metaData.wait` and automatic HTTP `429` backoff.

---

## 3. Built-in Rate-Limit, Latency & Polite-Client Guards

- **CORS-simple GET requests:** `assets/js/api.js` sends zero custom request headers so browsers skip `OPTIONS` preflight round-trips on every poll.
- **Hidden tab = zero requests:** Every page listens to `document.visibilitychange` and pauses timers whenever `document.hidden` is `true`.
- **Two-tier slate polling:** Already-settled `Final` games (>30 min past conclusion) are skipped on automatic live ticks so bandwidth scales only with active games.
- **HTTP 429 backoff:** `assets/js/api.js` honours `Retry-After` (clamped between `1 s` and `5 min`, defaulting to `60 s`) and suppresses outbound requests during the quiet window.
- **Bounded retries & timeouts:** Default requests abort at `15 s` (1 retry after `350 ms`); fast live ticks abort at `8 s` with `0` retries so a hung socket never stalls the next poll.
- **Optional incremental endpoints:** `MLBAPI.getGameTimestamps`, `MLBAPI.getGameDiffPatch`, and `MLBAPI.applyDiffPatch` expose official incremental patch support with automatic fallback to full `feed/live`.
- **No scraping, no API keys, no server proxy:** Browser requests go directly to `https://statsapi.mlb.com`; the optional local `server.mjs` only persists the client's own per-date logs (`/api/feed-log` and isolated `/api/scoring-log`) and never contacts MLB servers.
