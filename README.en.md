# HouChao · 候潮

A-share market quant system · local-first · human-in-the-loop · self-calibrating closed loop

The whole chain runs on one machine: collection → factors → strategy → signals → ledger reconciliation → parameter suggestions. Data stays local. No paid data feed, no server.

> **Hard line: the system never places orders.** You place them by hand in your broker's app and fill the execution back in on the positions page.
> Automation waits until broker permissions are in place **and** paper mode has run a full quarter and met its targets. There is no order-placing capability in the frontend, and no config hook left for one.

[![CI](https://github.com/hjhjw1991/ai_pantrader/actions/workflows/ci.yml/badge.svg)](https://github.com/hjhjw1991/ai_pantrader/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

*[中文版 README](README.md)*

---

## One-command install

Requires **Node ≥ 22**. Check with `node -v`; if you don't have it, `nvm install 22 && nvm use 22` (the `.nvmrc` at the repo root gives the recommended version).

> The upper bound used to be pinned too (`>=22 <23`), because `better-sqlite3` v11 used `prebuild-install`, whose prebuilt artifacts are **split by Node ABI** — a major version bump failed to load.
> Upgrading to v13 removed that premise: it is N-API, and its artifacts are split by **platform** (`darwin-arm64` / `linux-x64` / `win32-x64`…), so one `.node` loads across Node major versions.
> Verified: the same install passes all 1136 tests under both Node 22 (ABI 127) and Node 24 (ABI 137), and reads the real 2.4 GB database under both.
>
> The lower bound stays: the code is written against Node 22's syntax and built-ins.
>
> Two layers catch problems: `engine-strict=true` in `.npmrc` makes **any `pnpm` entry point** fail at startup if the version is too low (instead of printing one WARN line and running anyway); `node scripts/setup.mjs --check` additionally loads the `.node` for real, which also catches "right version number, broken artifact" (copying `node_modules` from another machine does that). If it still slips through to runtime, the web UI's 503 translates the ABI number into the concrete action ("switch back to Node N").

**Environment check-up**: `node scripts/doctor.mjs` reports, for your platform, the state of each requirement, whether it is actually needed, and how to fix it — compiler toolchain (macOS Xcode CLT / Windows VS Build Tools / Linux build-essential), free disk space, and whether the Node your scheduled tasks point at still exists. Read-only; it changes nothing.

```bash
git clone <repo-url> pantrader
cd pantrader
node scripts/setup.mjs --start
```

That command will: check the environment → install dependencies → create the database and run migrations → load the security list and trading calendar (hits the network, 1–3 minutes) → build → start the web UI at **http://localhost:3111**

Windows uses the same command, from PowerShell or CMD — the script is pure Node, there is no separate `.sh` / `.ps1` implementation.

### Other switches

| Command | Purpose |
|---|---|
| `node scripts/doctor.mjs` | Environment check-up: what's missing on your platform and how to fix it. **Read-only**, runs before dependencies are installed |
| `node scripts/setup.mjs --check` | Pre-install gate: only checks whether installation can proceed, **changes nothing** |
| `node scripts/setup.mjs --no-data` | Skip data loading, no network. Look at the UI structure first |
| `node scripts/setup.mjs --dev` | Start in dev mode (hot reload, slower than production) |
| `node scripts/setup.mjs` | Install and stop, don't start |

After that, day to day you only need `pnpm start`.

### Manual install (if you want to see each step)

```bash
pnpm install             # dependencies
pnpm run migrate         # create the database + run migrations (lands in ~/PanTraderData/)
pnpm run seed-strategies # seed real strategy files from config/strategies/*.yaml.example
pnpm run bootstrap       # load the security list + trading calendar. Interruptible; reruns resume
pnpm build               # build
pnpm start               # start → http://localhost:3111
```

`seed-strategies` is not optional: **the real strategy files are not in git** — the repo only ships `.yaml.example` templates. The reason is that the keys under `持仓:` (positions) are your own account ids, which is personal data and doesn't belong in a published source tree. This step is idempotent — if the real file already exists it is skipped, so your edited thresholds are never overwritten.

No `pnpm`? `npm i -g pnpm`. npm works too, but the repo ships a `pnpm-lock.yaml` and npm ignores the pinned versions in it.

---

## Three things to do after installing

**1. Create an account** → bottom of http://localhost:3111/positions

The system **ships with no accounts**. How you organise your money is yours to name; the program has no business picking for you.

Three fields: `account id` (the ledger's primary key — don't change it after creating), `display name`, and `type label` (free text, used only for grouping in the UI).

**2. Rename the account keys in your strategy to match your ids** → the `持仓:` section of `config/strategies/default.yaml`

Per-account stop-loss rules come from that section, **keyed by account id**. If a key doesn't match, that account has no hard-line rules — the positions page calls this out in a red panel listing which YAML keys don't exist in the `account` table, alongside the accounts that did get rules. It never fails silently.

Two ways to edit: the file directly, or the "strategy source editor" at http://localhost:3111/settings — the latter runs schema validation before saving, shows a diff, and backs the original up to `~/PanTraderData/strategy-backups/<filename>.YYYYMMDD-HHmmss`.

> This file is gitignored (only the `default.yaml.example` template is tracked), so editing it won't dirty `git status`.
> The cost is that you can no longer read the strategy's evolution with `git diff` — that role moves to the backup directory above, which keeps a full timestamped copy on every write-back and is backed up along with `~/PanTraderData`, so it survives `git clean` or a project reinstall.

**3. Glance at data health** → http://localhost:3111/settings

Every data source is a free, unofficial endpoint: they drop out, rate-limit, and change fields. This page lays out per-source health and the gap list. Staleness is its own category — it never gets folded into "healthy".

---

## Pages

There is one main page, `/`, the cockpit. The top row shows the market environment (gear, sentiment-cycle stage, limit-up temperature, shadow-book summary; details expand on click). Below, the watchlist sits on the left (today's candidates / holdings / watchlist as separate blocks, with sparklines; click to select, ↑↓ to move) and the right shows the decision card for the selected stock (action, current / trigger / stop / target prices, reward-to-risk, rationale, technical hints, next step), or a side-by-side comparison of up to 4 ticked stocks (`c` to tick, `v` to switch), with the interactive candlestick chart underneath. The left navigation collapses to an icon rail (`[` key); the top bar shows the snapshot time, gap badges and a notification bell. Everything else is a drawer that slides in from the right, opened with a number key and closed with Esc; drawer URLs survive reloads and bookmarks:

| Key | Path | Drawer |
|---|---|---|
| 1 | `/positions` | My stocks: holdings, P&L, distance to stop, execution fill-back, **account management**; watchlist (click "分析" on a row for trend + entry/exit levels) |
| 2 | `/shadow` | Shadow book: per-combination results, graduation progress, pending switches, rollback |
| 3 | `/market` | Market: limit-up aggregates, board ladder, sector moves, dragon-tiger list |
| 4 | `/ledger` | Review and backtest: prediction ledger and reconciliation, hit rate, parameter suggestions; backtesting and walk-forward |
| 5 | `/pick` | Stock picking. Top: "multi-idea picks" — the latest top 10 (after risk screening) from each of the 14 pick-arena ideas, each shown next to its real 2025+ validation record (passed / significantly behind / no edge); refreshed automatically when the daemon writes the research report. Below: one click runs the "trend pool, sector inferred bottom-up" method over the whole market and lists candidate industries and stocks; a funnel shows how many names survive each step, and each stock lists every condition with its actual value against the threshold; past runs stay in a history list with each pick's return since, against the market. Still under historical validation: treat it as a watchlist only |
| 6 | `/settings` | Source health, gaps, scheduler status, **strategy management**, parameter panel, import/export |

Pages refresh themselves every 60 seconds, plus an SSE push — gear changes, new buy candidates, and hard-line breaks raise a desktop notification; routine data refreshes do not.

---

## Data collection

**Collection starts automatically as soon as the system is running.** Scheduling is cross-platform and in-process; it does not depend on launchd / cron / Task Scheduler.

| Time (Shanghai) | Job | Contents | Backfillable across days |
|---|---|---|---|
| 08:50 | `selfcheck` | Gap scan + coverage | ✅ |
| 09:00 | `preopen` | Sync trading calendar | ✅ |
| 09:15 | `plan` | Pre-open battle plan: run the strategy, push today's candidates | ❌ |
| 09:35–11:30 / 13:00–14:55, every 5 min | `intraday` | Whole-market snapshot + minute bars for watchlist ∪ holdings ∪ live candidates ∪ today's plan (cap 120) | ❌ |
| 15:05 | `close` | Closing snapshot + limit-up pool | ❌ |
| 18:40 | `post` | Dragon-tiger list + broker seats | ✅ |
| 22:00 | `night` | Full daily bars + gap backfill + dragon-tiger label refresh + ledger reconciliation | ✅ |

The "backfillable across days" column is a real constraint, not a labelling convention: **an intraday snapshot is a moment that has passed, and the sources offer no historical endpoint — miss a day and it is missing forever.** So a missed slot is honestly recorded as `missed`, never as a success; recording it as success would be forging the coverage number.

There is only the in-process scheduler: starting the web server spawns the collection daemon (`scripts/daemon.ts`), which keeps running after the web UI closes and holds a PID lock so it cannot start twice.
Nothing is installed into the operating system (no launchd / schtasks / cron) — such tasks do not move with the code to another computer, and they hard-code the Node path from install time.
During collection windows (pre-open through close, plus the two evening slots) the daemon itself prevents idle sleep and lets go outside them; with the lid closed (unless on power with an external display) or the machine off, nothing can collect.
The Settings page's scheduler panel shows whether the daemon is running and each job's latest result, and turns red when the daemon is not running.

To collect without opening the web UI:

```bash
pnpm run daemon          # standalone daemon with a PID lock, so it can't start twice
pnpm run daemon:stop     # stop it (macOS / Windows)
```

**The daemon does not exit when the web server does** (it is spawned detached, so a crashed or restarted web server never interrupts collection); stop it with `pnpm run daemon:stop`.
It first checks that the process in the lock file really is the collection daemon, and leaves it alone if the PID has been reused by another program; shutdown, restart and log-out end it too.

If an older install left launchd / schtasks tasks on a machine, `pnpm env:doctor` says how to remove them.

### Wake compensation

When the system comes back to life (process restart, or the machine waking from sleep), it first asks: when did I last do work, and what did I miss?

- Reclaim slots stuck in `running` (sleep interrupting a process leaves these behind; without reclaiming they are never rerun and never recorded as missed)
- Sync the trading calendar **first**, then work out which trading days were missed — the calendar is derived from historical index bars and never contains future dates, so without syncing first you cannot see any day during the sleep
- For backfillable data, run `night` once for structural coverage (pull 1023 daily bars + refresh the last 30 trading days of dragon-tiger data) rather than replaying day by day
- Honestly record non-backfillable slots as `missed`

The criterion is "backfillable data for a trading day never landed", not "asleep for more than N hours". The latter gets it wrong in both directions: a 60-hour weekend shutdown misses nothing, while Thursday to Friday is only 10 hours apart and misses all of Friday.

---

## Strategy

A strategy is a file, not a database row:

```
config/strategies/<id>.yaml           editable source of truth, add or delete freely. **Not in git**
config/strategies/<id>.yaml.example   de-personalised template, in git, seeded by seed-strategies
config/strategies/ACTIVE              single line of text: which one is currently in effect
```

The real file stays out of git because the keys under `持仓:` are your own account ids. History is preserved in `~/PanTraderData/strategy-backups/<filename>.YYYYMMDD-HHmmss`: every write-back (including changing one number in the panel) backs up first, consecutive saves within the same second get a `-2` suffix, and nothing is auto-pruned.

**The YAML is the single source of truth for parameters.** The parameter panel is only a projection of it; there is no second copy of state. Changing one number in the panel replaces one scalar in the source text and leaves comments and layout byte-for-byte intact — those comments record where each threshold came from, which is worth more than the convenience of editing parameters in a panel.

Add / switch / delete under the "strategy" panel in `/settings`. Adding **copies an existing strategy's source text** (comments and all) and changes only the `id:` line; it does not generate a blank template, which would start you from "I have no idea what these numbers should be".

When the first prediction is produced, the strategy source is automatically snapshotted into the `strategy` table (idempotent, only the first copy is kept). That is what makes deletion safe: `prediction.strategy_id` is the ledger's attribution key, and as long as the snapshot exists the file can be deleted freely while historical conclusions remain explainable.

---

## Where the data lives

```
~/PanTraderData/
├── pantrader.db          SQLite (WAL mode)
├── snapshots/            raw response archive
└── *.ptbak               export bundles
```

`PANTRADER_DATA_DIR` relocates the whole thing.

**Deliberately outside the repo**: free data sources can be cut off at any time, so the history you accumulate is a non-reproducible asset. It has to be independently backup-able and movable, and it should not be deleted as collateral damage by `git clean` or a project reinstall.

```bash
pnpm db:export                      # VACUUM-consistent snapshot + meta + sha256
pnpm db:import <f.ptbak> dry-run    # see what would happen first
pnpm db:import <f.ptbak> merge newer
```

---

## Common commands

| Command | Purpose |
|---|---|
| `pnpm start` / `pnpm dev` | Start the web UI (production / development) |
| `pnpm run daemon` | Standalone collection daemon |
| `pnpm run daemon:stop` | Stop the collection daemon (it keeps running after the web server exits) |
| `pnpm run job <name>` | Run one job by hand: `selfcheck` `preopen` `plan` `intraday` `close` `post` `night` |
| `pnpm run backfill <job> --at <time>` | Backfill a past run: `--at` is the "pretend it is" clock, every date inside the job derives from it, and the run claims that day's slot. Accepts `2026-10-08` or `2026-10-08T22:00:00+08:00` (bare times are read as Shanghai wall clock). `night` also takes `--derived=light` (sentiment + cross-section only, no shadow settlement, no strategy file writes) or `=skip`. Jobs with no historical endpoint (`close` `intraday` `plan`) are refused for a non-today date unless you add `--force` |
| `pnpm run parity [days]` | v1 vs v2 engine parity: real factors over the last N trading days, field-by-field card diff. Non-zero exit on any mismatch |
| `pnpm policy:lab` | Strategy lab (read-only): replays entry discount / trigger window / take-profit and stop-loss over settled ledger positions, reporting an offset profile (detects chasing), a random-entry control (percentile < 0.75 means no entry alpha) and leave-one-out generalisation expectancy. `--trials=300` `--window=15` |
| `pnpm shadow:sweep` | Re-sweeps discount and exit rules over the shadow-prediction history (~19k rows) with a 7:3 time split: parameters chosen in-sample, scored out-of-sample — use it when the ledger sample is too small to justify a parameter change |
| `pnpm factor:eval` | Factor evaluation: turns stored factor readings into cross-sectional IC / IR / t / verdict, plus per-quantile means and the head-group edge (A-shares cannot be shorted, so only the long leg is realisable). `--horizon=5` restricts to one horizon, `--groups=5` sets the quantile count. Below 30 samples it reports "insufficient sample" and refuses to give a usability verdict |
| `pnpm source:attrib` | Source attribution: splits shadow predictions by sentiment stage / gear / strategy variant / score quantile / momentum quantile and reports expectancy per group with SE and t, plus a time-split consistency check and drop-one experiments. For deciding which signals to stop issuing. `--tp=5` `--cost=0.15` |
| `pnpm horizon:sweep` | Holding-period sweep (time stop): scans "how many days to hold" over one fixed sample, reporting both per-signal expectancy and return per occupied trading day. The point is the **half-year weighted stability table plus walk-forward** — parameters for each segment are chosen using only earlier segments. `--maxh=5` sets the horizon, `--cost=0.15` |
| `pnpm signal:report` | Alert-signal reconciliation and effective parameters: first lists the buy point actually in force (strategy config or engine default) and the ledger vs shadow holding periods; then reports market-reversal / stock oversold-rebound alerts by event × rule version at T+1 and T+3 — **t clustered by trading day, first/second half, and for stocks the excess over the equal-weight market**; only \|t\|≥2 with both halves agreeing counts as "credible". The nightly job settles automatically; `--settle` settles by hand (first-time backfill of past alerts), `--since=YYYY-MM-DD` sets a start date |
| `pnpm research:report` | Write today's research report by hand (the daemon normally writes it): `--slot=pre\|post\|night`, default night, to `<dataDir>/reports/research-today.txt` |
| `pnpm reversal:replay` | Historical replay of the stock oversold-rebound alert: runs the old and new rules over every past trading day in the daily klines and reports T+1 / T+3 absolute and excess returns (day-clustered t, two halves). Daily approximation: the intraday first-hit gain is replaced by the close gain and the volume ratio uses full-day volume. Read-only. `--since=` / `--until=` limit the range |
| `pnpm bounce:filter` | Whether the "don't chase the bounce" pattern should exclude picks: on past shadow recommendations, compares picks whose base day was a bounce (prior day ≤ −2%, that day +5~8%) with other picks of the same day — **same-day paired difference**, day-clustered, two halves — plus the change in portfolio return after excluding them. Main exit is the live ledger rule (D1 + 5% take-profit); D5 is a robustness check. Read-only |
| `pnpm edge:attr` | Which part of stock selection makes or loses money, on past shadow recommendations: ① excess return of the picks over the same-period equal-weight market (T+1/3/5); ② waiting for the trigger price vs buying at the next open (paired per pick); ③ that excess split by variant, gear, stage, score, risk/reward, trigger discount and base-day shape. Day-clustered with two halves; with dozens of buckets only \|t\|≥3 ("strong") justifies changing selection. The daemon runs it into the daily research report after the close. Read-only |
| `pnpm intraday:entry` | Re-scores past shadow recommendations at the two times you actually trade (10:40 and 14:30), using full-market intraday snapshots: buy same-day 14:30 / next-day 10:40 / next-day 14:30 against several exits, after cost and minus the same-window equal-weight market; picks already at limit-up when buying count as unfillable. Also split by variant and base-day move. Snapshots only exist since collection began, so the sample grows daily. The daemon runs it into the daily research report after the close. Read-only |
| `pnpm pick:arena` | Stock-selection arena: a dozen selection ideas (short-term reversal, 20-day losers, low volatility, low turnover, small cap, value, low-volume pullback to MA20, intermediate momentum, margin buying, institutional LHB buying, laggards in leading industries, stocks after a loss / decline pre-announcement, plus "chase strength" and the trend pool as controls) replayed daily on full-market klines, top 10 each per day, scored the same way (buy next day near close / morning, hold k days, after cost, minus market). 2024 and earlier is the training window, 2025 on the test window; passing needs a Bonferroni-corrected t on the test window. Each idea is also scored after a risk screen (CSRC investigation / penalty / qualified audit opinion within 180 days, large unlock within 30 days, active share-reduction plan; loss / decline pre-announcements are tracked but no longer screened out, since flagged stocks went on to outperform), and screened stocks are scored on their own. The daemon runs it into the daily research report after the close. Read-only |
| `pnpm pm:screen` | 14:30 intraday selection arena: picks at 14:30 from full-market intraday snapshots (strong but not limit-up, at the intraday high, late-session run-up, heavy volume, one-way up day, weakest of the day, plus near-limit-up as a control), buys at that 14:30 price and sells next day 10:40 as the main rule (next-day 14:30 and T+3 14:30 for reference), after cost and minus the same-window equal-weight universe; names pinned at limit-up count as unfillable. Passing needs a Bonferroni-corrected t and both halves positive. Snapshots only exist since collection began, so early results show direction only. The daemon runs it into the daily research report after the close. Read-only |
| `pnpm buy:points` | Review of the three rebound buy points from a Douyin video: market panic (SSE drop and full-market limit-down count both ≥ 2× the mean of the 3 worst days in the prior 60), four-index resonance (SSE / SZSE Component / ChiNext / STAR 50 all on shrinking volume with no new low for 3+ days) with the SSE 5/10/20-day move afterwards; per-stock confirmation buys (a high-volume mid-size up day within 10 days of a left-side signal, before the rebound has run) tested two ways (buy that day's close, or buy the next close after volume stays high), held 3/10 days minus the same-day equal-weight market, after cost, split into train and validation. The chart's "算买点" button computes the same rules on demand (live Sina daily bar intraday). The daemon runs it into the daily research report. Read-only |
| `pnpm trend:pool` | Full-market historical replay of the "trend pool, sector inferred bottom-up" selection method (from a Douyin creator's review-and-pick routine): pool of once-strong names (≥3 limit-ups) → daily uptrend on mild volume, not in an acceleration leg, weekly uptrend, monthly position not high → same-industry clustering with the industry beating the market (resonance) → picked on several consecutive days. Each layer reports T+3/5/10 excess over the market, plus an acceleration-leg control. Day-clustered, two halves. Verdict is in (every layer significantly underperforms); dropped from the daily research report on 2026-12-30, run it by hand. Read-only |
| `pnpm deploy:time-exit` | Deploys the time-stop convention to the live ledger: re-settles already-settled rows under the new holding period (idempotent; a second run must return 0), backing up the prediction / outcome tables first. `--restore=<backup.json>` rolls back. Guarded by a dbPath check — refuses to write unless this is the live ledger |
| `pnpm backtest:tearsheet` | Export a stored backtest as one self-contained HTML (equity / drawdown / monthly returns / benchmark). `--list` lists archives, `--latest` takes the newest, `--id <id>` picks one, `--bench sh000300` switches benchmark, `--no-bench` omits it |
| `pnpm backtest:walkforward` | Rolling out-of-sample validation: tune on the train slice → evaluate the test slice exactly once → verdict, in/out decay, parameter stability. `--plan` prints how many backtests it would run, `--grid path=v1,v2` sets the search grid, `--aggregated` stitches every OOS slice into one curve (double the compute). Non-zero exit when OOS fails |
| `pnpm backtest:cost-stress` | Cost stress test: scales slippage and fees by a multiplier and **re-runs a full backtest per level** (no analytic extrapolation — slippage changes fill price → equity → position sizing → lot rounding, so the whole path shifts). Reports at which cost multiplier net return hits zero and how much of the frictionless return costs consume. `--plan` prints the plan only, `--levels 0,1,1.5,2,3` sets levels (`x0` is the frictionless ceiling), `--save` archives the x1 run, `--strict` also fails on fragile. Non-zero exit when unprofitable at current costs |
| `pnpm backtest:exit-timing` | Exit timing comparison: runs the current backtest (not archived, rules unchanged) and re-prices every "decide after close, sell at next open" exit at the decision day's close instead; compares win rate, mean return and overnight gap, split by losing (stop-type) vs winning exits on the decision day. `--from/--to/--cash` set range and capital, `--rows 20` lists the biggest differences |
| `pnpm test` | Unit tests (**no network**) |
| `pnpm test:watch` | Unit tests, watch mode |
| `pnpm test:live` | Smoke tests against the real endpoints |
| `pnpm run migrate` | Run migrations |
| `pnpm run seed-strategies` | Seed real strategy files from `*.yaml.example` (idempotent, never overwrites) |
| `pnpm env:doctor` | Environment check-up (read-only): Node / toolchain / disk / scheduled tasks |
| `pnpm env:setup --check` | Install gate (read-only). Without flags it really installs: deps → database → data → build. For a first deployment see [One-command install](#one-command-install), which uses `node scripts/setup.mjs` because pnpm and the dependencies may not be in place yet |

> `import` / `setup` / `doctor` are built-in pnpm commands and **hijack** scripts of the same name: what runs is
> pnpm's own, and it **still exits 0** — it looks like it passed while our script never ran at all. Silent false pass,
> the hardest kind to notice. Hence the prefixes: `db:import` / `env:setup` / `env:doctor`.
> `db:export` just mirrors `db:import` (`export` isn't a pnpm command, so a typo fails loudly rather than lying).
> `tests/package-scripts.test.ts` pins this down, so new scripts get checked automatically.

---

## Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `PANTRADER_DATA_DIR` | `~/PanTraderData` | Where the database and snapshots live |
| `PANTRADER_CONFIG_ROOT` | repo root | Where `config/` lives (used by tests) |
| `PANTRADER_NO_SCHEDULER` | — | Set to `1` to disable the in-process collector. Use when running backtests or import/export, to avoid competing for the rate-limit budget |
| `PORT` | `3111` | Web UI port |

---

## Architectural constraints

These are hard constraints with assertions guarding them in CI. Read them before changing anything:

- **`lib/data/` is the only directory allowed to make network requests**
- **The factor and strategy layers may not touch the database or read the system clock.** Data enters only through `PointInTimeView`, and "now" can only be `view.asOf` — otherwise a backtest peeks at the future, and you cannot tell that it did
- **A failed collection never silently returns empty.** It must throw or record a `data_gap`. An empty response body is a classic symptom of rate limiting, not "no data today"
- **All timestamps are Shanghai wall-clock time**, to millisecond precision (`source_health`'s primary key needs it)
- **The ledger is append-only.** Same id with the same content is treated as a duplicate delivery; same id with different content is an error

## Known limitations

- **A few BSE tickers have no adjustment factors**: Sina does not serve `hfq.js` for the "directed transfer" codes (measured: 3 of 5,888 return a stable 404 — 810011/810013/810014). Those names are treated as factor 1.0 — any that paid dividends will be off, and technical indicators need to know it. A non-recoverable `adj_factor:unsupported` gap records this
- **Adjustment comes from Sina only**: Sina and East Money do not share a back-adjustment algorithm (measured on 600000: identical in 1999, 2.5% apart in 2005, 61% apart in 2026, with the ratio drifting — i.e. the two series disagree on returns themselves). The stored daily bars are Sina's, so the factors must be Sina's too; weekly/monthly bars are **aggregated locally** from the adjusted dailies. Mixing the two would put daily and weekly MACD on different price series, silently
- **ST status only exists from 2026-08-04**: ST intervals are observed from the security's short name, and observation began the day the system went live — all 328 ST names have intervals starting on that date. Earlier dates mean "not seen", not "not ST"; the ST check reports undetermined instead of letting a replay happily buy a name that was flagged at the time
- **Reduction plans work live, not for deep backtests**: East Money's datacenter has no reduction-plan report (its `RPT_SHARE_HOLDER_INCREASE` is after-the-fact disclosure with no future dates), so the pipeline is two-step — filter pre-disclosure titles from East Money's announcement list, then parse the templated sentence on Tonghuashun's F10 page. Tonghuashun keeps only the latest ~2 plans per name, so the table accumulates from 2026-09-23 and earlier dates report "not observed"
- **Northbound flow has activity but no direction**: exchanges stopped publishing northbound net buying on 2024-08-16; only turnover and the top-10 traded list remain. The two northbound factors say whether foreign money is busy or watching a name, not whether it is buying or selling, so they are shown on cards but never drive decisions. Southbound net buying is still published and is recorded too
- **Margin and Stock Connect data lag one day**: margin data for T is published before T+1's open, and HKEX publishes turnover after the close, so the PIT view only returns rows strictly before the evaluation date. Per-stock margin is backfilled for two years (from 2024-09); earlier dates report no data
- **Capital-flow factors do not drive decisions yet**: margin sentiment, per-stock margin, northbound activity/attention and executed shareholder changes only produce readings for now; their thresholds are placeholders until rolling-percentile thresholds are learned
- **Sentiment-cycle inputs are rebuilt from daily bars**: promotion rates, limit-up premiums, top-board premium, failed-seal premium, daily failed-seal rate and median change live in the `sentiment_daily` derived table (from 2022-05, where the trading calendar starts), rebuilt nightly after daily bars land. Limit-up detection was checked against East Money's limit-up pool: 17 of 31 days match name-for-name, the rest differ by 1–2 names (the extras are names East Money's pool itself misses). Two limits: daily bars cannot see "opened then resealed", so the failed-seal rate is a lower bound; ST history is only observed from 2026-08-04, so earlier ST limit-ups cannot be excluded and limit-up stats for that period run slightly high
- **Price-limit thresholds follow rule changes**: ChiNext is 10% (ST 5%) before the 2020-08-24 registration reform; main-board ST widened from 5% to 10% on 2026-07-06. An exact limit-price check (previous close × limit, rounded to the cent) backs up the percentage threshold, otherwise limit-ups in ~2-yuan stocks are missed
- **Technical-structure conventions**: daily/weekly MACD, ATR, structure levels and double tops/bottoms are computed on back-adjusted prices, then divided by the current adjustment factor for display and pricing (equivalent to the forward-adjusted view in broker apps); crossover and pivot positions are unaffected. Weekly bars use completed weeks only, so weekly signals can lag up to a week. Pivots need 3 bars on each side, so the last 3 bars are never pivots and levels/patterns lag by 3 bars. Double-top/bottom defaults (≥10 bars apart, neckline ≥6% deep, break valid for 10 bars) are provisional until the shadow book has enough samples to calibrate them
- **The valuation filter is coarse and only half-built**: it vetoes only when PE is in the top 5% of its SW level-1 industry *and* at least 2× the industry median (falling back to the whole market when there are fewer than 10 peers). Both conditions are required — percentile alone would flag ICBC (PE 8.27, 95th percentile among banks, median 5.2) as overvalued. Valuation snapshots only exist from 2026-09-23, so earlier dates leave this filter unevaluated; the earnings half (revenue / net profit) still has no data source, so the filter is always marked partial
- **Structure pricing is an opt-in strategy, not the default**: the v2 evaluator slot "结构位定价" adds a target price (the nearest prior high; trigger + 3 × ATR when that high is already below the trigger or there is none) and a reward/risk ratio to baseline candidates, and drops those below 1.5. Enable it with `槽位: { 评估器: { 用: 结构位定价 } }` in the YAML. Over the last 60 trading days baseline produced 162 candidates and structure pricing kept 94, median reward/risk 2.3. Accounts without a stop cannot get a ratio; those candidates are kept but ranked last
- **The five-stage state machine is an opt-in timer**: seven sentiment percentiles are averaged into a composite heat, smoothed with a 5-day EMA, then ranked against their own 250-day history and fed to a state machine that labels 冰点 / 启动 / 发酵 / 高潮 / 退潮 (ice / start / ferment / climax / ebb), with a 0.1 hysteresis band on climax and ice and a "meaningful move" threshold of half the standard deviation of heat changes. Default mapping: ice neutral, start and ferment attack, climax neutral, ebb defensive; hard defensive triggers still override the stage. Enable with `槽位: { 择时器: { 用: 五段状态机 } }`. It needs about 370 trading days of sentiment history, so no stage before 2023-11. In-sample check (689 days, next-day limit-up premium): ebb days are significantly lower (−0.45 pp, t = −2.4) and climax days significantly higher (+0.49, t = 2.1); the other three stages are indistinguishable from average. The climax result contradicts the default "don't chase the climax" mapping and is left for the shadow book to settle on real candidates
- **The shadow book is recorded and settled separately from the main ledger**: after the 09:15 plan, nine slot combinations (baseline, structure pricing, five-stage timer, both, both with climax-attack, start/ferment-only with structure pricing, and three that swap in the SW mainline detector) each produce buy candidates from the same inputs into `shadow_pred`; each night they are settled by simulated stop/target exits (fill only if the next day reaches the trigger, T+1, gaps fill at the open, stop wins when both are hit the same day, locked limit-down days defer the exit, day-5 close otherwise), net of slippage and fees on both sides. Each combination's **own exit slot** also runs inside settlement: it is asked once after every close using bars up to that day, and an exit it calls fills at the next tradable open (trims are size-weighted and happen at most once per trade); it can only exit earlier, never hold past day 5. Baseline's account discipline (−10% close-confirmed stop, take-profit tiers, defensive-gear liquidation, etc.) is neutralised in settlement — running it as-is would rewrite every historical baseline number, which is still an open decision — so baseline settles trade-for-trade as before and differences come only from layered rules such as the hot-money or path discipline (failed limit-up, close below MA5, trailing stop…). Every outcome records the exit slot it was settled with (`shadow_outcome.exit_slot`); samples settled under the old regime for combinations that swapped their exit slot are left out of stats and graduation until re-settled: `pnpm shadow:resettle` lists stale combinations, `--apply` re-settles them (idempotent, voided rows untouched). The main ledger still settles as "hold 5 days, close to close", so win rates from the two books are not directly comparable. The shadow book only evaluates new entries, not holdings
- **Shadow-book replay samples rank variants but never count toward graduation**: `pnpm shadow:replay [from] [to]` replays every variant day by day from 2023-11-22 (resumable). Replay runs tuned parameters over history whose outcome is known, so it only flags clearly bad combinations; graduation uses live shadow samples only. Cold-start results (690 days, net per trade after ~0.66% round-trip costs): baseline −0.63%, five-stage −0.55%, structure pricing −0.59%, both −0.27% (t = 1.3 vs baseline), both with climax-attack −0.24% (t = 1.4), start/ferment-only + structure pricing +0.13% (t = 2.1, 575 trades). That last one was **picked after looking at per-stage results** (both: +0.40%/trade in 启动, −0.67% in 冰点), so its t above 2 proves nothing; only live shadow samples can test it
- **Mainlines no longer have to come from a hard-coded chain list**: the baseline mainline detector is "top sectors by average move + four hard-coded must-check chains (semiconductors, defence, power grid, resources)", and it stays as the control group. The new detector 「申万聚集」 has no preset list: it groups the day's limit-up stocks by SW level-1 industry, takes the top 3 industries with at least 3 limit-ups ranked by count, highest board streak and limit-up share, and always includes the industry of the market's highest board (3+ in a row) even when the count is small — the miss the chain list was meant to prevent is now judged by "is there a high-streak leader there" rather than "is it on the list". It forms three new combinations in the shadow book and replaces the live detector only through graduation. In the 690-day cold-start replay all three trail their chain-list counterparts: SW mainline −1.02%/trade (baseline −0.63%, t = −1.4), SW + five-stage + structure pricing −1.05%, SW + start/ferment-only + structure pricing −0.84%, none significant. The replay favours the chain list: those four chains were picked with today's knowledge and happen to be the last two years' leaders, so they look right in hindsight; only live shadow samples can settle it. Enable it directly with `槽位: { 主线识别器: { 用: 申万聚集 } }`
- **Shadow-book graduation and switching**: checked every night after settlement. A challenger graduates only on live trading days it shares, fully settled, with the **incumbent** (the combination the live strategy uses; baseline before the first switch): ≥ 30 settled trades, ≥ 20 trading days, higher expectancy with Welch t ≥ 2, and max drawdown no deeper; samples from older slot versions do not count. Only the best-t challenger is taken. The first 2 switches are proposed by notification and wait for approval; after that they apply automatically. A switch rewrites the `槽位:` section of the strategy YAML and bumps the patch version, effective from the next pre-open plan; `strategy_switch` records the evidence and history. `pnpm shadow:switch` shows graduation progress and history, `approve <id>` / `reject <id>` decide, `rollback` undoes the last switch (the version still moves forward; auto-switching pauses until 2 more human approvals). A rejected or rolled-back combination needs 20 new trading days before it is considered again; if the strategy file was edited by hand while a proposal waited, the proposal is voided rather than overwriting the edit. The live engine is therefore v2 now: without a `槽位:` section it runs the baseline combination, field-for-field identical to v1
- **Combinations can be added or replaced any time**: `pnpm shadow:switch add <id> <name> '<slot JSON>'` registers one, producing signals from the next pre-open; `retire <id>` retires one (samples kept). An id can never be changed or reused — to tune parameters, register a new id and retire the old one. Baseline and the incumbent cannot be retired
- **Days without intraday snapshots use a cross-section rebuilt from daily bars**: real limit-up pool and sector-rank snapshots exist only from 2026-08. Earlier days (replay, backtests) use proxies built from daily bars plus historical SW L3 membership: `zt_proxy` (closed at the limit price, board streak counted from bars) and `sector_rank_proxy` (equal-weight member return; industries with < 5 members are left out). Proxies are used only when that day has no real snapshot; on a day with a real limit-up pool but no real sector rank, limit-up names are remapped to SW so both sides use one naming set. Proxies have no seal amount or open count (NaN, not 0); mainline confidence is ×0.75 and the leader thermometer says the open count is unknown
- **Valuations have no history**: East Money only serves the current PE/PB; there is no historical endpoint. `valuation_daily` accumulates from the day it was wired in (2026-09-23); everything before that is blank and unrecoverable. Replays to earlier dates report "no data" for valuation checks rather than **back-filling today's PE** — that would be a lookahead, and one biased toward names that look cheap today. The "PE vs market percentile" check only needs the **cross-sectional** percentile (this name vs the whole market today), which a single day's snapshot already supports
- **Industry membership before 2021-12-13 returns null**: 74.6% of names carry a `beginningdate` of the 2021 revision's base date, and that taxonomy simply did not exist earlier. Null means "unknown", **not "not on the main line"** — anything keying off industry must treat it as undetermined, never as a rejection
- **Weekly/monthly bars only exist once the period closes**: the in-progress week is not stored. Storing it would let tomorrow's data overwrite it, so a replay to Tuesday would read a bar containing Friday's close — not a read past the boundary, but history itself changing under you
- **The engine has no access to account funds — a design decision, not a TODO**: `StrategyEngineInput` deliberately carries no equity or cash figure, and won't. The engine emits ratios; turning a ratio into an amount of money is the human's job. That boundary also backstops the "never places orders" hard line: an engine that cannot compute an order size cannot be casually wired to automated trading. The cost is that the new-position budget is issued against the full target exposure without subtracting existing holdings, and the signal card says so explicitly and asks you to check
- **Two other portfolio risk limits cannot be computed**: industry classification and core/satellite tagging have no input source. The engine lists them under "unevaluated conditions" on the signal card and **never quietly treats them as passed**
- **Backtests only exercise one of the three candidate sources**: the code→industry map has no historical versions, so injecting it into a replay would leak the future. With it absent, the "sector leader" and "volume-price" sources switch themselves off and only the limit-up pool is tested. The backtest report states how many days actually produced candidates, alongside data coverage
- **The limit-up pool has a short history and cannot be backfilled**: it is a same-day-only snapshot, so ledger samples can only accumulate going forward
- **macOS clamshell sleep cannot be blocked**: `caffeinate` cannot prevent it. If you want complete intraday data, keep the lid open
- A handful of securities have no real-time snapshot (long suspensions / some Beijing Stock Exchange names); whole-market coverage is about 99.9%

## Planned features

- **AI advisor** (design still open): have Claude suggest adjustments to the engine's signal card before the open — gear override, candidate score nudges, missed sectors, risk notes. The old implementation was never wired into the cockpit and was removed in 2026-12; constraints for a redo (fill predefined slots only, snapshot every call so backtests replay, A/B against non-AI signals) are in `docs/ARCHITECTURE.md` §5

## Contributing

PRs welcome. Read these two before touching core logic:

| Doc | What's in it |
|---|---|
| [CONTRIBUTING.md](CONTRIBUTING.md) | Getting it running, the four hard constraints, comment conventions, data-source etiquette, what won't be accepted |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The rules behind the 193 `spec §N` citations in the code, indexed by section |

Also: [SECURITY.md](SECURITY.md) (report privately, not as a public issue) ·
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

---

## Disclaimer

This project does not constitute investment advice. The data sources are free, unofficial endpoints that drop out, rate-limit, and change fields — they are **not trading grade**.
Your gains and losses are your own.
