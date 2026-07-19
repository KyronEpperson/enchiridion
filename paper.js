// Paper trading engine — DRY_RUN deploys become tracked virtual positions.
//
// Valuation model (single-sided SOL DLMM, per bin):
//   Deposit is distributed across [min_bin, entry_bin] with strategy-shaped weights
//   (bid_ask ramps toward the far edge, curve toward the active bin, spot uniform).
//   When price falls through a bin its SOL converts to base token at that bin's
//   price; the converted slice is then marked to the current price. Bins the price
//   hasn't reached remain SOL. Fees accrue only while the price is inside the range,
//   at the pool's live 24h fee/TVL rate pro-rated per evaluation tick.
//
// This is an approximation: real DLMM fills, dynamic fees, and slippage will differ.
// It exists to answer "would this strategy have made money" before risking SOL.

import fs from "fs";
import { log } from "./logger.js";
import { config } from "./config.js";
import { writeJsonAtomic } from "./atomic-json.js";
import { repoPath } from "./repo-root.js";
import { requiredTrailingDrop } from "./state.js";
import { sendMessage } from "./telegram.js";

const PAPER_FILE = repoPath("paper-positions.json");
const POOL_API = "https://dlmm.datapi.meteora.ag/pools";

function load() {
  if (!fs.existsSync(PAPER_FILE)) return { positions: {}, closed: [] };
  try {
    return JSON.parse(fs.readFileSync(PAPER_FILE, "utf8"));
  } catch {
    return { positions: {}, closed: [] };
  }
}

function save(data) {
  writeJsonAtomic(PAPER_FILE, data);
}

function binPriceRatio(binStep, binDelta) {
  return Math.pow(1 + binStep / 10000, binDelta);
}

// Distribute 1.0 across bins [minBin..entryBin] by strategy shape.
function binWeights(strategy, minBin, entryBin) {
  const n = entryBin - minBin + 1;
  const raw = [];
  for (let b = minBin; b <= entryBin; b++) {
    if (strategy === "bid_ask") raw.push(entryBin - b + 1);      // heavier at far edge
    else if (strategy === "curve") raw.push(b - minBin + 1);     // heavier near active
    else raw.push(1);                                            // spot: uniform
  }
  const total = raw.reduce((a, x) => a + x, 0);
  return raw.map((w) => w / total);
}

/**
 * Open a paper position from a dry-run deploy that passed every safety check.
 * entry: { pool_address, pool_name, strategy, amount_sol, bins_below, entry_bin,
 *          bin_step, entry_price, min_bin, max_bin, ...entry market stats }
 *
 * NOTE: entry.entry_price is the SDK's raw bin price — a different unit scale
 * (token decimals) than the pool API's current_price the evaluator polls. We
 * therefore fetch the API price at open and use THAT as the drift baseline
 * (entry_price_api); the SDK price is kept only as metadata.
 */
export async function openPaperPosition(entry) {
  const data = load();
  if (data.positions[entry.pool_address]) {
    log("paper", `Paper position already open on ${entry.pool_name || entry.pool_address} — skipping duplicate`);
    return null;
  }
  let entryPriceApi = null;
  try {
    const res = await fetch(`${POOL_API}/${entry.pool_address}`);
    if (res.ok) {
      const pool = await res.json();
      const p = Number(pool.current_price);
      if (Number.isFinite(p) && p > 0) entryPriceApi = p;
    }
  } catch { /* first evaluation tick will set the baseline instead */ }

  const pos = {
    id: `paper_${Date.now()}`,
    pool: entry.pool_address,
    pool_name: entry.pool_name || entry.pool_address.slice(0, 8),
    strategy: entry.strategy || "bid_ask",
    amount_sol: Number(entry.amount_sol) || 0,
    bins_below: entry.bins_below,
    bin_step: entry.bin_step,
    entry_bin: entry.entry_bin,
    min_bin: entry.min_bin,
    max_bin: entry.max_bin,
    entry_price: entry.entry_price,       // SDK bin price (metadata only — different unit scale)
    entry_price_api: entryPriceApi,       // pool-API price baseline used for drift/valuation
    entry_mcap: entry.entry_mcap ?? null,
    entry_tvl: entry.entry_tvl ?? null,
    entry_volume: entry.entry_volume ?? null,
    entry_holders: entry.entry_holders ?? null,
    entry_fee_tvl_24h: entry.fee_tvl_ratio ?? null,
    volatility: entry.volatility ?? null,
    opened_at: new Date().toISOString(),
    last_eval_at: new Date().toISOString(),
    // live state
    pnl_pct: 0,
    value_sol: Number(entry.amount_sol) || 0,
    fees_est_sol: 0,
    peak_pnl_pct: 0,
    trailing_active: false,
    current_price: entry.entry_price,
    current_bin: entry.entry_bin,
    in_range: true,
    minutes_in_range: 0,
    oor_above_since: null,
    oor_below_since: null,
    underwater_since: null,
  };
  data.positions[entry.pool_address] = pos;
  save(data);
  log("paper", `📄 PAPER OPEN ${pos.pool_name}: ${pos.amount_sol} SOL, ${pos.strategy}, bins ${pos.min_bin}→${pos.max_bin} @ price ${pos.entry_price}`);
  sendMessage(
    `📄 PAPER deploy: ${pos.pool_name}\n` +
    `${pos.amount_sol} SOL | ${pos.strategy} | ${pos.bins_below} bins below\n` +
    `entry price ${fmtNum(pos.entry_price)} | fee/TVL 24h: ${pos.entry_fee_tvl_24h ?? "?"}%\n` +
    `(simulated — no transaction sent)`
  ).catch(() => {});
  return pos;
}

function fmtNum(x) {
  if (x == null || !Number.isFinite(Number(x))) return "?";
  const n = Number(x);
  if (n >= 1000) return n.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (n >= 1) return n.toFixed(4);
  return n.toPrecision(4);
}

function minutesSince(iso) {
  return iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 60000) : 0;
}

// Mark a position to the current pool price; returns { valueSol, curBin }.
// Drift is measured against entry_price_api — the same price source the
// evaluator polls — never against the SDK bin price (different unit scale).
function valuePosition(pos, curPrice) {
  const step = pos.bin_step;
  const drift = Math.log(curPrice / pos.entry_price_api) / Math.log(1 + step / 10000);
  const curBin = pos.entry_bin + Math.round(drift);
  const weights = binWeights(pos.strategy, pos.min_bin, pos.entry_bin);
  let valueSol = 0;
  for (let i = 0; i < weights.length; i++) {
    const b = pos.min_bin + i;
    const slice = pos.amount_sol * weights[i];
    if (curBin > b) {
      valueSol += slice;                                   // price above bin — still SOL
    } else if (curBin === b) {
      valueSol += slice * (0.5 + 0.5 * binPriceRatio(step, curBin - b)); // half converted
    } else {
      valueSol += slice * binPriceRatio(step, curBin - b); // converted at bin price, marked to current
    }
  }
  return { valueSol, curBin };
}

function checkExit(pos, mgmt) {
  const pnl = pos.pnl_pct;
  if (mgmt.stopLossPct != null && pnl <= mgmt.stopLossPct) {
    return `STOP_LOSS: PnL ${pnl.toFixed(2)}% <= ${mgmt.stopLossPct}%`;
  }
  const floorMinPeak = mgmt.peakFloorMinPeak ?? 20;
  if (pos.peak_pnl_pct >= floorMinPeak && pnl <= pos.peak_pnl_pct * (mgmt.peakFloorRatio ?? 0.5)) {
    return `PEAK_FLOOR: peak ${pos.peak_pnl_pct.toFixed(2)}% → ${pnl.toFixed(2)}%`;
  }
  if (pos.trailing_active) {
    const drop = pos.peak_pnl_pct - pnl;
    const required = requiredTrailingDrop(pos.peak_pnl_pct, mgmt.trailingDropPct);
    if (drop >= required) {
      return `TRAILING_TP: peak ${pos.peak_pnl_pct.toFixed(2)}% → ${pnl.toFixed(2)}% (dropped ${drop.toFixed(2)}% >= ${required.toFixed(2)}%)`;
    }
  }
  if (pos.underwater_since && mgmt.maxUnderwaterMinutes != null) {
    const m = minutesSince(pos.underwater_since);
    if (m >= mgmt.maxUnderwaterMinutes) {
      return `UNDERWATER_TIMEOUT: <= ${mgmt.underwaterThresholdPct}% for ${m}m`;
    }
  }
  const past = mgmt.outOfRangeBinsToClose ?? 10;
  if (pos.current_bin > pos.max_bin + past) return `PUMPED_PAST_RANGE: ${pos.current_bin - pos.max_bin} bins above`;
  if (pos.current_bin < pos.min_bin - past) return `DUMPED_PAST_RANGE: ${pos.min_bin - pos.current_bin} bins below`;
  if (pos.oor_above_since && minutesSince(pos.oor_above_since) >= (mgmt.outOfRangeWaitMinutes ?? 30)) {
    return `OOR_ABOVE: ${minutesSince(pos.oor_above_since)}m out of range (upside)`;
  }
  if (pos.oor_below_since && minutesSince(pos.oor_below_since) >= (mgmt.downsideOorWaitMinutes ?? 10)) {
    return `OOR_BELOW: ${minutesSince(pos.oor_below_since)}m out of range (downside)`;
  }
  return null;
}

function closePaperPosition(data, pos, reason) {
  delete data.positions[pos.pool];
  const minutesHeld = minutesSince(pos.opened_at);
  const closed = {
    ...pos,
    closed_at: new Date().toISOString(),
    close_reason: reason,
    minutes_held: minutesHeld,
    final_pnl_pct: pos.pnl_pct,
    final_pnl_sol: (pos.value_sol + pos.fees_est_sol) - pos.amount_sol,
  };
  data.closed.push(closed);
  const sign = closed.final_pnl_sol >= 0 ? "+" : "";
  log("paper", `📄 PAPER CLOSE ${pos.pool_name}: ${sign}${closed.final_pnl_sol.toFixed(4)} SOL (${sign}${pos.pnl_pct.toFixed(2)}%) after ${minutesHeld}m — ${reason}`);
  const s = paperStats(data);
  sendMessage(
    `📄 PAPER close: ${pos.pool_name} ${closed.final_pnl_pct >= 0 ? "🟢" : "🔴"}\n` +
    `PnL: ${sign}${closed.final_pnl_sol.toFixed(4)} SOL (${sign}${closed.final_pnl_pct.toFixed(2)}%) | fees est: ${pos.fees_est_sol.toFixed(4)} SOL\n` +
    `held ${minutesHeld}m | in range ${Math.round(pos.minutes_in_range)}m | ${reason}\n` +
    `— paper totals: ${s.wins}W/${s.losses}L, ${s.total_pnl_sol >= 0 ? "+" : ""}${s.total_pnl_sol.toFixed(4)} SOL`
  ).catch(() => {});
  return closed;
}

export function paperStats(data = null) {
  const d = data || load();
  const closed = d.closed || [];
  const wins = closed.filter((c) => c.final_pnl_sol > 0).length;
  const totalPnl = closed.reduce((a, c) => a + (c.final_pnl_sol || 0), 0);
  const avgHold = closed.length ? closed.reduce((a, c) => a + (c.minutes_held || 0), 0) / closed.length : 0;
  return {
    open: Object.keys(d.positions || {}).length,
    closed: closed.length,
    wins,
    losses: closed.length - wins,
    total_pnl_sol: totalPnl,
    avg_hold_minutes: Math.round(avgHold),
  };
}

/**
 * Evaluation tick — mark every open paper position to market and apply exit rules.
 */
export async function evaluatePaperPositions() {
  const data = load();
  const open = Object.values(data.positions || {});
  if (!open.length) return;
  const mgmt = config.management;

  for (const pos of open) {
    try {
      const res = await fetch(`${POOL_API}/${pos.pool}`);
      if (!res.ok) throw new Error(`pool API ${res.status}`);
      const pool = await res.json();
      const curPrice = Number(pool.current_price);
      if (!Number.isFinite(curPrice) || curPrice <= 0) throw new Error("no price");

      // Baseline missing (open-time API fetch failed): first tick sets it, PnL starts here.
      if (!Number.isFinite(pos.entry_price_api) || pos.entry_price_api <= 0) {
        pos.entry_price_api = curPrice;
      }

      const dtMin = Math.max(0, (Date.now() - new Date(pos.last_eval_at).getTime()) / 60000);
      const { valueSol, curBin } = valuePosition(pos, curPrice);
      pos.current_price = curPrice;
      pos.current_bin = curBin;
      pos.in_range = curBin >= pos.min_bin && curBin <= pos.max_bin;

      // Fees accrue only in range, at the live 24h fee/TVL rate
      const feeTvl24hPct = Number(pool.fee_tvl_ratio?.["24h"]);
      if (pos.in_range && Number.isFinite(feeTvl24hPct) && feeTvl24hPct > 0) {
        pos.fees_est_sol += pos.amount_sol * (feeTvl24hPct / 100) * (dtMin / 1440);
        pos.minutes_in_range += dtMin;
      }

      pos.value_sol = valueSol;
      pos.pnl_pct = ((valueSol + pos.fees_est_sol) - pos.amount_sol) / pos.amount_sol * 100;
      pos.last_eval_at = new Date().toISOString();

      // Peak / trailing / OOR / underwater state
      if (pos.pnl_pct > pos.peak_pnl_pct) pos.peak_pnl_pct = pos.pnl_pct;
      if (!pos.trailing_active && pos.peak_pnl_pct >= (mgmt.trailingTriggerPct ?? 3)) pos.trailing_active = true;
      const uwThreshold = mgmt.underwaterThresholdPct ?? -5;
      if (pos.pnl_pct <= uwThreshold) pos.underwater_since ||= new Date().toISOString();
      else pos.underwater_since = null;
      if (curBin > pos.max_bin) { pos.oor_above_since ||= new Date().toISOString(); pos.oor_below_since = null; }
      else if (curBin < pos.min_bin) { pos.oor_below_since ||= new Date().toISOString(); pos.oor_above_since = null; }
      else { pos.oor_above_since = null; pos.oor_below_since = null; }

      const exitReason = checkExit(pos, mgmt);
      if (exitReason) {
        closePaperPosition(data, pos, exitReason);
      } else {
        data.positions[pos.pool] = pos;
      }
    } catch (e) {
      log("paper_warn", `Paper eval failed for ${pos.pool_name}: ${e.message}`);
    }
  }
  save(data);
}

/**
 * Compact per-position block for the management-cycle report:
 * one line per open paper position with live PnL, plus an all-time totals line.
 */
export function formatPaperOpenLines() {
  const data = load();
  const open = Object.values(data.positions || {});
  const s = paperStats(data);
  if (!open.length && !s.closed) return "";
  const lines = [];
  open.forEach((p, i) => {
    const sign = p.pnl_pct >= 0 ? "+" : "";
    const oor = !p.in_range ? " ⚠️OOR" : "";
    lines.push(`${i + 1}. ${p.pool_name} | ${sign}${p.pnl_pct.toFixed(2)}% | fees ${p.fees_est_sol.toFixed(4)}◎ | ${minutesSince(p.opened_at)}m${oor}`);
  });
  if (!open.length) lines.push("No open paper positions.");
  lines.push(`All-time: ${s.closed} closed (${s.wins}W/${s.losses}L) | realized ${s.total_pnl_sol >= 0 ? "+" : ""}${s.total_pnl_sol.toFixed(4)} SOL`);
  return `📄 Paper positions:\n${lines.join("\n")}`;
}

/**
 * Text summary for the /paper Telegram command.
 */
export function formatPaperSummary() {
  const data = load();
  const open = Object.values(data.positions || {});
  const s = paperStats(data);
  const lines = [`📄 Paper Trading (simulated)`];

  if (open.length) {
    lines.push("", `Open (${open.length}):`);
    open.forEach((p, i) => {
      const sign = p.pnl_pct >= 0 ? "+" : "";
      const oor = !p.in_range ? " ⚠️OOR" : "";
      lines.push(
        `${i + 1}. ${p.pool_name} | ${p.amount_sol} SOL | ${sign}${p.pnl_pct.toFixed(2)}% | ` +
        `fees ${p.fees_est_sol.toFixed(4)}◎ | ${minutesSince(p.opened_at)}m${oor}`
      );
    });
  } else {
    lines.push("", "No open paper positions.");
  }

  if (s.closed) {
    const recent = (data.closed || []).slice(-5).reverse();
    lines.push("", `Closed: ${s.closed} (${s.wins}W/${s.losses}L) | total ${s.total_pnl_sol >= 0 ? "+" : ""}${s.total_pnl_sol.toFixed(4)} SOL | avg hold ${s.avg_hold_minutes}m`);
    lines.push("", "Recent:");
    for (const c of recent) {
      const sign = c.final_pnl_sol >= 0 ? "+" : "";
      lines.push(`• ${c.pool_name}: ${sign}${c.final_pnl_pct.toFixed(2)}% in ${c.minutes_held}m — ${c.close_reason.split(":")[0]}`);
    }
  }
  return lines.join("\n");
}
