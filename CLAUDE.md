# Enchiridion — CLAUDE.md

Autonomous DLMM liquidity provider agent for Meteora pools on Solana.

---

## Architecture Overview

```
index.js            Main entry: REPL + cron orchestration + Telegram bot polling
agent.js            ReAct loop (OpenRouter/OpenAI-compatible): LLM → tool call → repeat
config.js           Runtime config from user-config.json + .env; exposes config object
prompt.js           Builds system prompt per agent role (SCREENER / MANAGER / GENERAL)
state.js            Position registry (state.json): tracks bin ranges, OOR timestamps, notes
lessons.js          Learning engine: records closed-position perf, derives lessons, evolves thresholds
pool-memory.js      Per-pool deploy history + snapshots (pool-memory.json)
strategy-library.js Saved LP strategies (strategy-library.json)
briefing.js         Daily Telegram briefing (HTML)
telegram.js         Telegram bot: polling, notifications (deploy/close/swap/OOR)
hivemind.js         Agent Enchiridion HiveMind sync
smart-wallets.js    KOL/alpha wallet tracker (smart-wallets.json)
token-blacklist.js  Permanent token blacklist (token-blacklist.json)
logger.js           Daily-rotating log files + action audit trail

tools/
  definitions.js    Tool schemas in OpenAI format (what LLM sees)
  executor.js       Tool dispatch: name → fn, safety checks, pre/post hooks
  dlmm.js           Meteora DLMM SDK wrapper (deploy, close, claim, positions, PnL)
  screening.js      Pool discovery from Meteora API
  wallet.js         SOL/token balances (Helius) + Jupiter swap
  token.js          Token info/holders/narrative (Jupiter API)
  study.js          Top LPer study via LPAgent API
```

---

## Agent Roles & Tool Access

Three agent roles filter which tools the LLM can call:

| Role | Purpose | Key Tools |
|------|---------|-----------|
| `SCREENER` | Find and deploy new positions | deploy_position, get_top_candidates, get_token_holders, check_smart_wallets_on_pool |
| `MANAGER` | Manage open positions | close_position, claim_fees, swap_token, get_position_pnl, set_position_note |
| `GENERAL` | Chat / manual commands | All tools |

Sets defined in `agent.js:6-7`. If you add a tool, also add it to the relevant set(s).

---

## Adding a New Tool

1. **`tools/definitions.js`** — Add OpenAI-format schema object to the `tools` array
2. **`tools/executor.js`** — Add `tool_name: functionImpl` to `toolMap`
3. **`agent.js`** — Add tool name to `MANAGER_TOOLS` and/or `SCREENER_TOOLS` if role-restricted
4. If the tool writes on-chain state, add it to `WRITE_TOOLS` in executor.js for safety checks

---

## Config System

`config.js` loads `user-config.json` at startup. Runtime mutations go through `update_config` tool (executor.js) which:
- Updates the live `config` object immediately
- Persists to `user-config.json`
- Restarts cron jobs if intervals changed

**Valid config keys and their sections:**

| Key | Section | Default |
|-----|---------|---------|
| minFeeActiveTvlRatio | screening | 0.05 |
| minTvl / maxTvl | screening | 10k / 150k |
| minVolume | screening | 500 |
| minOrganic | screening | 60 |
| minHolders | screening | 500 |
| minMcap / maxMcap | screening | 150k / 10M |
| minBinStep / maxBinStep | screening | 80 / 125 |
| timeframe | screening | "5m" |
| category | screening | "trending" |
| minTokenFeesSol | screening | 30 |
| maxBundlersPct | screening | 30 |
| maxTop10Pct | screening | 60 |
| blockedLaunchpads | screening | [] |
| deployAmountSol | management | 0.5 |
| maxDeployAmount | risk | 50 |
| maxPositions | risk | 3 |
| gasReserve | management | 0.2 |
| positionSizePct | management | 0.35 |
| minSolToOpen | management | 0.55 |
| outOfRangeWaitMinutes | management | 30 |
| maxUnderwaterMinutes | management | 120 |
| underwaterThresholdPct | management | -5 |
| downsideOorWaitMinutes | management | 10 |
| feeCollapseFeePerTvl | management | 12 |
| managementIntervalMin | schedule | 10 |
| screeningIntervalMin | schedule | 30 |
| managementModel / screeningModel / generalModel | llm | openrouter/healer-alpha |

**`computeDeployAmount(walletSol, openPositionsSol = 0)`** — scales position size with total account equity (liquid + value locked in open positions), so concurrent positions size equally and sizing only moves with real account growth, not opens/closes shuffling capital between liquid/locked. Formula: `clamp((totalEquity - gasReserve) × positionSizePct, floor=deployAmountSol, ceil=maxDeployAmount)`, capped at what's currently liquid (`walletSol - gasReserve`). `openPositionsValueSol(positions, solPrice)` in `tools/wallet.js` computes the open-position SOL value from `getMyPositions()` output.

---

## Position Lifecycle

1. **Deploy**: `deploy_position` → executor safety checks → `trackPosition()` in state.js → Telegram notify
2. **Monitor**: management cron → `getMyPositions()` → `getPositionPnl()` → OOR detection → pool-memory snapshots
3. **Close**: `close_position` → `recordPerformance()` in lessons.js → auto-swap base token to SOL → Telegram notify
4. **Learn**: `evolveThresholds()` runs on performance data → updates config.screening → persists to user-config.json

---

## Deterministic Close Rules (MANAGER)

Evaluated every management cycle before the LLM is consulted. Two layers:

**`getDeterministicCloseRule()` (index.js)** — bin/fee based:
- Rule 1/2 — stop loss (`stopLossPct`) / take profit (`takeProfitPct`)
- Rule 3 — `pumped far above range` / `dumped far below range` (active_bin past range ± `outOfRangeBinsToClose`, instant)
- Rule 4 — `OOR` (above range, after `outOfRangeWaitMinutes`) / `OOR below range (downside)` (below range, after `downsideOorWaitMinutes` — faster, a downside break bleeds)
- Rule 5 — `low yield` (`fee_per_tvl_24h < minFeePerTvl24h`, age ≥ 60m)
- Rule 6 — `fee collapse while underwater` (negative PnL + `fee_per_tvl_24h < feeCollapseFeePerTvl`, age ≥ `minAgeBeforeYieldCheck`)

**`updatePnlAndCheckExits()` (state.js)** — PnL/peak based:
- `STOP_LOSS`, `PEAK_FLOOR` (ratchet once peak ≥ `peakFloorMinPeak`), `TRAILING_TP`
- `UNDERWATER_TIMEOUT` — PnL stuck ≤ `underwaterThresholdPct` for ≥ `maxUnderwaterMinutes`; `underwater_since` timestamp tracked on the position, cleared by any tick back above threshold

---

## Screener Safety Checks (executor.js)

Before `deploy_position` executes:
- `bin_step` must be within `[minBinStep, maxBinStep]`
- `volatility` must be a positive finite number when provided; fresh pool detail with volatility 0/null is rejected
- Total range must be at least `max(35, minBinsBelow)` bins; 1-bin/tiny deploys are refused
- Position count must be below `maxPositions` (force-fresh scan, no cache)
- No duplicate pool allowed (same pool_address)
- No duplicate base token allowed (same base_mint in another pool)
- `amount_x > 0` is rejected. Deploys are single-side SOL only (`amount_y` / `amount_sol`)
- SOL balance must cover `amount_y + gasReserve`
- `blockedLaunchpads` enforced in `getTopCandidates()` before LLM sees candidates

---

## bins_below Calculation (SCREENER)

Linear formula based on positive pool volatility (set in screener prompt, `index.js`):

```
bins_below = round(minBinsBelow + (volatility / 5) * (maxBinsBelow - minBinsBelow)), clamped to [minBinsBelow, maxBinsBelow]
```

- Default clamp is `[35, 69]`
- `volatility <= 0`, null, or non-finite → skip/refuse deploy
- High volatility (5+) → maxBinsBelow
- Any value in between is valid (continuous, not tiered)

---

## Telegram Commands

Handled directly in `index.js` (bypass LLM):

| Command | Action |
|---------|--------|
| `/positions` | List open positions with progress bar |
| `/close <n>` | Close position by list index |
| `/set <n> <note>` | Set note on position by list index |

Progress bar format: `[████████░░░░░░░░░░░░] 40%` (no bin numbers, no arrows)

---

## Race Condition: Double Deploy

`_screeningLastTriggered` in index.js prevents concurrent screener invocations. Management cycle sets this before triggering screener. Also, `deploy_position` safety check uses `force: true` on `getMyPositions()` for a fresh count.

---

## Bundler Detection (token.js)

Two signals used in `getTokenHolders()`:
- `common_funder` — multiple wallets funded by same source
- `funded_same_window` — multiple wallets funded in same time window

**Thresholds in config**: `maxBundlersPct` (default 30%), `maxTop10Pct` (default 60%)
Jupiter audit API: `botHoldersPercentage` (5–25% is normal for legitimate tokens)

---

## Base Fee Calculation (dlmm.js)

Read from pool object at deploy time:
```js
const baseFactor = pool.lbPair.parameters?.baseFactor ?? 0;
const actualBaseFee = baseFactor > 0
  ? parseFloat((baseFactor * actualBinStep / 1e6 * 100).toFixed(4))
  : null;
```

---

## Model Configuration

- Default model: `process.env.LLM_MODEL` or `openrouter/healer-alpha`
- Fallback on 502/503/529: `stepfun/step-3.5-flash:free` (2nd attempt), then retry
- Per-role models: `managementModel`, `screeningModel`, `generalModel` in user-config.json
- LM Studio: set `LLM_BASE_URL=http://localhost:1234/v1` and `LLM_API_KEY=lm-studio`
- `maxOutputTokens` minimum: 2048 (free models may have lower limits causing empty responses)

---

## Lessons System

`lessons.js` records closed position performance and auto-derives lessons. Key points:
- `getLessonsForPrompt({ agentType })` — injects relevant lessons into system prompt
- `evolveThresholds()` — adjusts screening thresholds based on winners vs losers
- Performance recorded via `recordPerformance()` called from executor.js after `close_position`
- **Known issue**: `evolveThresholds()` references `maxVolatility` and `minFeeTvlRatio` but config.js uses `minFeeActiveTvlRatio` and has no `maxVolatility` key — the evolution of these keys is a no-op

---

## HiveMind

Agent Enchiridion HiveMind sync is handled by `hivemind.js`. It uses built-in Agent Enchiridion defaults unless overridden by config or env.

---

## Environment Variables

| Var | Required | Purpose |
|-----|----------|---------|
| `WALLET_PRIVATE_KEY` | Yes | Base58 or JSON array private key |
| `RPC_URL` | Yes | Solana RPC endpoint |
| `OPENROUTER_API_KEY` | Yes | LLM API key |
| `TELEGRAM_BOT_TOKEN` | No | Telegram notifications |
| `TELEGRAM_CHAT_ID` | No | Telegram chat target |
| `LLM_BASE_URL` | No | Override for local LLM (e.g. LM Studio) |
| `LLM_MODEL` | No | Override default model |
| `DRY_RUN` | No | Skip all on-chain transactions |
| `HIVE_MIND_URL` | No | Collective intelligence server |
| `HIVE_MIND_API_KEY` | No | Hive mind auth token |
| `HELIUS_API_KEY` | No | Enhanced wallet balance data |

---

## Known Issues / Tech Debt

- `lessons.js evolveThresholds()` evolves `maxVolatility` + `minFeeTvlRatio` (wrong key names — should be `minFeeActiveTvlRatio`; `maxVolatility` doesn't exist in config at all). The evolution is a no-op for those keys.
- `get_wallet_positions` tool (dlmm.js) is in definitions.js but not in MANAGER_TOOLS or SCREENER_TOOLS — only available in GENERAL role.

---

## Upstream Merge 2026-07 (meridian main)

New components adopted from upstream (see `git log` for details):

- **`tools/pnl.js`** — RPC-derived PnL: live position value from on-chain reads (`config.pnl.rpcUrl`, default public pump.helius endpoint), cost basis from Meteora /pnl API, USD via Jupiter. `getMyPositions()` uses this as its primary path.
- **Fast PnL poller (index.js)** — fixed `config.pnl.pollIntervalSec` (3s) interval; replaces the old hot/cold setTimeout poller. Exits need `config.pnl.confirmTicks` (2) consecutive confirming ticks (`registerExitSignal`/`confirmPeak` in state.js) instead of the old 15s setTimeout recheck. Confirmed exits close DIRECTLY (no LLM, no management-cooldown gate).
- **Deterministic management** — CLOSE/CLAIM run via `executeManagementActions()` without the LLM; only free-text INSTRUCTION positions go to the MANAGER LLM.
- **Opportunity poller** — every `config.opportunity.pollIntervalSec` (45s), top candidates are scored with `degenScore()` (0–100, geometric mean of trading/LP/fee/liquidity sub-scores, 30m-normalized); clearing `minScore` (40) triggers a screening deploy decision. A tracked smart wallet on a borderline pool lowers the bar by `smartWalletScoreBonus` (20).
- **PnL sanity gate fix** — `pnl_pct_suspicious` now fires only when a tick is genuinely unpriceable, not on reported-vs-derived divergence (which used to silently freeze stop-loss/trailing exits).
- **GMGN fee source** — `getGmgnTokenFees()`/`hasGmgnApiKey()` in tools/gmgn.js feed the `minTokenFeesSol` gate (`config.gmgn.feeSource`, default "gmgn", falls back to Jupiter).
- **Swap retry** — base→SOL auto-swap after close/claim retries 3x with backoff and treats `success:false` as failure.
- **Jupiter referral** — `config.jupiter.referralAccount`/`referralFeeBps` (default 50 bps to upstream's account; override/disable via `JUPITER_REFERRAL_*` env).

Kept from the fork (not in upstream): peak-scaled trailing TP (`requiredTrailingDrop`), peak-ratchet floor, underwater timeout, OKX enrichment + ATH filter, GMGN token-first screening (`discoverGmgnPools`), upstream-watch, atomic JSON writes, positionUpdateTask cron.
