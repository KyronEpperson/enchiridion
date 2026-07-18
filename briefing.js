import fs from "fs";
import { log } from "./logger.js";
import { getPerformanceSummary } from "./lessons.js";
import { repoPath } from "./repo-root.js";

const STATE_FILE = repoPath("state.json");
const LESSONS_FILE = repoPath("lessons.json");

function loadJson(file) {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    log("briefing_error", `Failed to read ${file}: ${err.message}`);
    return null;
  }
}

function startOf(unit) {
  const now = new Date();
  if (unit === "day") {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }
  if (unit === "week") {
    const day = now.getDay(); // 0=Sun
    const diff = now.getDate() - day + (day === 0 ? -6 : 1); // Monday start
    return new Date(now.getFullYear(), now.getMonth(), diff);
  }
  if (unit === "month") {
    return new Date(now.getFullYear(), now.getMonth(), 1);
  }
}

function isLastDayOfMonth() {
  const now = new Date();
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return tomorrow.getMonth() !== now.getMonth();
}

function perfStats(records) {
  const pnl = records.reduce((s, p) => s + (p.pnl_usd || 0), 0);
  const fees = records.reduce((s, p) => s + (p.fees_earned_usd || 0), 0);
  const wins = records.filter(p => p.pnl_usd > 0).length;
  const winRate = records.length > 0 ? Math.round((wins / records.length) * 100) : null;
  const best = records.reduce((b, p) => (p.pnl_usd > (b?.pnl_usd ?? -Infinity) ? p : b), null);
  const worst = records.reduce((w, p) => (p.pnl_usd < (w?.pnl_usd ?? Infinity) ? p : w), null);
  return { pnl, fees, wins, losses: records.length - wins, total: records.length, winRate, best, worst };
}

function formatStats(stats, label) {
  if (stats.total === 0) return `<b>${label}:</b> No closed positions yet`;
  const sign = stats.pnl >= 0 ? "+" : "";
  const lines = [
    `<b>${label}:</b>`,
    `  💰 Net PnL: ${sign}$${stats.pnl.toFixed(2)}`,
    `  💎 Fees: $${stats.fees.toFixed(2)}`,
    `  📈 Win rate: ${stats.winRate}% (${stats.wins}W / ${stats.losses}L)`,
  ];
  if (stats.best) lines.push(`  🏆 Best: ${stats.best.pool_name} ${stats.best.pnl_usd >= 0 ? "+" : ""}$${stats.best.pnl_usd.toFixed(2)}`);
  if (stats.worst && stats.worst !== stats.best) lines.push(`  📉 Worst: ${stats.worst.pool_name} $${stats.worst.pnl_usd.toFixed(2)}`);
  return lines.join("\n");
}

export async function generateBriefing() {
  const state = loadJson(STATE_FILE) || { positions: {}, recentEvents: [] };
  const lessonsData = loadJson(LESSONS_FILE) || { lessons: [], performance: [] };
  const perf = lessonsData.performance || [];

  const now = new Date();
  const last24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const weekStart = startOf("week");
  const monthStart = startOf("month");

  const allPositions = Object.values(state.positions || {});
  const openedLast24h = allPositions.filter(p => new Date(p.deployed_at) > last24h);
  const closedLast24h = allPositions.filter(p => p.closed && new Date(p.closed_at) > last24h);
  const openPositions = allPositions.filter(p => !p.closed);

  const perf24h = perf.filter(p => new Date(p.recorded_at) > last24h);
  const perfWeek = perf.filter(p => new Date(p.recorded_at) >= weekStart);
  const perfMonth = perf.filter(p => new Date(p.recorded_at) >= monthStart);

  const lessonsLast24h = (lessonsData.lessons || []).filter(l => new Date(l.created_at) > last24h);
  const perfSummary = getPerformanceSummary();

  const lines = [
    `☀️ <b>Morning Briefing — ${now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</b>`,
    `────────────────`,
    `<b>Last 24h Activity:</b>`,
    `📥 Opened: ${openedLast24h.length}  |  📤 Closed: ${closedLast24h.length}`,
    `📂 Open now: ${openPositions.length}`,
    ``,
    formatStats(perfStats(perf24h), "24h Performance"),
    ``,
    formatStats(perfStats(perfWeek), "This Week"),
    ``,
    formatStats(perfStats(perfMonth), "This Month"),
    ``,
  ];

  if (lessonsLast24h.length > 0) {
    lines.push(`<b>Lessons Learned:</b>`);
    lessonsLast24h.forEach(l => lines.push(`• ${l.rule.slice(0, 120)}`));
    lines.push(``);
  }

  if (perfSummary) {
    lines.push(
      `<b>All-time:</b>`,
      `  📊 PnL: $${perfSummary.total_pnl_usd.toFixed(2)} | Win rate: ${perfSummary.win_rate_pct}%`,
    );
  }

  lines.push(`────────────────`);
  return lines.filter(l => l !== undefined).join("\n");
}

export async function generateMonthlyRecap() {
  const lessonsData = loadJson(LESSONS_FILE) || { lessons: [], performance: [] };
  const perf = lessonsData.performance || [];

  const now = new Date();
  const monthStart = startOf("month");
  const monthName = now.toLocaleDateString("en-US", { month: "long", year: "numeric" });

  const perfMonth = perf.filter(p => new Date(p.recorded_at) >= monthStart);
  const stats = perfStats(perfMonth);

  if (stats.total === 0) {
    return `📅 <b>Monthly Recap — ${monthName}</b>\n────────────────\nNo closed positions this month.`;
  }

  const sign = stats.pnl >= 0 ? "+" : "";
  const topPools = [...perfMonth]
    .sort((a, b) => b.pnl_usd - a.pnl_usd)
    .slice(0, 3);

  const lines = [
    `📅 <b>Monthly Recap — ${monthName}</b>`,
    `────────────────`,
    `📊 Positions closed: ${stats.total}`,
    `💰 Net PnL: ${sign}$${stats.pnl.toFixed(2)}`,
    `💎 Total fees earned: $${stats.fees.toFixed(2)}`,
    `📈 Win rate: ${stats.winRate}% (${stats.wins}W / ${stats.losses}L)`,
    ``,
    `<b>Top Performers:</b>`,
    ...topPools.map((p, i) => {
      const s = p.pnl_usd >= 0 ? "+" : "";
      return `${i + 1}. ${p.pool_name} — ${s}$${p.pnl_usd.toFixed(2)} (${s}${p.pnl_pct.toFixed(2)}%) held ${p.minutes_held}m`;
    }),
    ``,
    stats.worst ? `📉 Worst: ${stats.worst.pool_name} — $${stats.worst.pnl_usd.toFixed(2)} (${stats.worst.close_reason})` : "",
    `────────────────`,
  ];

  return lines.filter(Boolean).join("\n");
}

export { isLastDayOfMonth };
