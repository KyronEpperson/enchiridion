import fs from "fs";
import { log } from "./logger.js";
import { writeJsonAtomic } from "./atomic-json.js";
import { repoPath } from "./repo-root.js";
import { getSessionBaseline } from "./state.js";

const USER_CONFIG_PATH = repoPath("user-config.json");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || null;
const BASE  = TOKEN ? `https://api.telegram.org/bot${TOKEN}` : null;
const ALLOWED_USER_IDS = new Set(
  String(process.env.TELEGRAM_ALLOWED_USER_IDS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
);

let chatId          = process.env.TELEGRAM_CHAT_ID || null;
let _privateChatId  = null; // set during private message handling, cleared after reply
let _offset  = 0;
let _polling = false;
let _liveMessageDepth = 0;
let _warnedMissingChatId = false;
let _warnedMissingAllowedUsers = false;

function nonEmptyChatId(value) {
  if (value == null) return null;
  const trimmed = String(value).trim();
  return trimmed || null;
}

// ─── chatId persistence ──────────────────────────────────────────
function resolveChatId() {
  const fromEnv = nonEmptyChatId(process.env.TELEGRAM_CHAT_ID);
  let fromConfig = null;
  try {
    if (fs.existsSync(USER_CONFIG_PATH)) {
      const cfg = JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"));
      fromConfig = nonEmptyChatId(cfg.telegramChatId);
    }
  } catch (error) {
    log("telegram_warn", `Invalid user-config.json; chatId not loaded: ${error.message}`);
  }
  // user-config wins when set; otherwise fall back to .env
  const resolved = fromConfig || fromEnv || null;
  return resolved != null ? String(resolved) : null;
}

function loadChatId() {
  chatId = resolveChatId();
}

function saveChatId(id) {
  try {
    let cfg = fs.existsSync(USER_CONFIG_PATH)
      ? JSON.parse(fs.readFileSync(USER_CONFIG_PATH, "utf8"))
      : {};
    cfg.telegramChatId = id;
    writeJsonAtomic(USER_CONFIG_PATH, cfg);
  } catch (e) {
    log("telegram_error", `Failed to persist chatId: ${e.message}`);
  }
}

loadChatId();

function isAuthorizedIncomingMessage(msg) {
  const incomingChatId = String(msg.chat?.id || "");
  const senderUserId = msg.from?.id != null ? String(msg.from.id) : null;
  const chatType = msg.chat?.type || "unknown";

  // Private messages: allow through so owner can control the bot directly.
  // Log the sender ID so it can be added to TELEGRAM_ALLOWED_USER_IDS.
  if (chatType === "private") {
    log("telegram_cmd", `Private message from user ${senderUserId} (chat ${incomingChatId})`);
    return true;
  }

  if (!chatId) {
    if (!_warnedMissingChatId) {
      log("telegram_warn", "Ignoring inbound Telegram messages because TELEGRAM_CHAT_ID / user-config.telegramChatId is not configured. Auto-registration is disabled for safety.");
      _warnedMissingChatId = true;
    }
    return false;
  }

  if (incomingChatId !== String(chatId)) return false;

  if (ALLOWED_USER_IDS.size === 0) {
    if (!_warnedMissingAllowedUsers) {
      log("telegram_warn", "Ignoring group Telegram messages because TELEGRAM_ALLOWED_USER_IDS is not configured. Set explicit allowed user IDs for command/control.");
      _warnedMissingAllowedUsers = true;
    }
    return false;
  }

  if (!senderUserId || !ALLOWED_USER_IDS.has(senderUserId)) return false;

  return true;
}

// ─── Core send ───────────────────────────────────────────────────
export function isEnabled() {
  return !!TOKEN;
}

async function postTelegram(method, body) {
  const target = _privateChatId || chatId;
  if (!TOKEN || !target) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: target, ...body }),
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 401) {
        log("telegram_error", `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`);
      } else {
        log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      }
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

async function postTelegramRaw(method, body) {
  if (!TOKEN) return null;
  try {
    const res = await fetch(`${BASE}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const err = await res.text();
      if (res.status === 401) {
        log("telegram_error", `${method} 401 Unauthorized — check TELEGRAM_BOT_TOKEN in .env (invalid, revoked, or encrypted without .envrypt key)`);
      } else {
        log("telegram_error", `${method} ${res.status}: ${err.slice(0, 200)}`);
      }
      return null;
    }
    return await res.json();
  } catch (e) {
    log("telegram_error", `${method} failed: ${e.message}`);
    return null;
  }
}

export async function sendMessage(text) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: String(text).slice(0, 4096) });
}

export async function sendMessageWithButtons(text, inlineKeyboard) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", {
    text: String(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function sendHTML(html) {
  if (!TOKEN || !chatId) return;
  return postTelegram("sendMessage", { text: html.slice(0, 4096), parse_mode: "HTML" });
}

export async function editMessage(text, messageId) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: String(text).slice(0, 4096),
  });
}

export async function editMessageWithButtons(text, messageId, inlineKeyboard) {
  if (!TOKEN || !chatId || !messageId) return null;
  return postTelegram("editMessageText", {
    message_id: messageId,
    text: String(text).slice(0, 4096),
    reply_markup: { inline_keyboard: inlineKeyboard },
  });
}

export async function answerCallbackQuery(callbackQueryId, text = "") {
  if (!TOKEN || !callbackQueryId) return null;
  return postTelegramRaw("answerCallbackQuery", {
    callback_query_id: callbackQueryId,
    ...(text ? { text: String(text).slice(0, 200) } : {}),
  });
}

export function hasActiveLiveMessage() {
  return _liveMessageDepth > 0;
}

function createTypingIndicator() {
  if (!TOKEN || !chatId) {
    return { stop() {} };
  }

  let stopped = false;
  let timer = null;

  async function tick() {
    if (stopped) return;
    await postTelegram("sendChatAction", { action: "typing" });
    timer = setTimeout(() => {
      tick().catch(() => null);
    }, 4000);
  }

  tick().catch(() => null);

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

function toolLabel(name) {
  const labels = {
    get_token_info: "get token info",
    get_token_narrative: "get token narrative",
    get_token_holders: "get token holders",
    get_top_candidates: "get top candidates",
    get_pool_detail: "get pool detail",
    get_active_bin: "get active bin",
    deploy_position: "deploy position",
    close_position: "close position",
    claim_fees: "claim fees",
    swap_token: "swap token",
    update_config: "update config",
    get_my_positions: "get positions",
    get_wallet_balance: "get wallet balance",
    check_smart_wallets_on_pool: "check smart wallets",
    study_top_lpers: "study top LPers",
    get_top_lpers: "get top LPers",
    search_pools: "search pools",
    discover_pools: "discover pools",
  };
  return labels[name] || name.replace(/_/g, " ");
}

function summarizeToolResult(name, result) {
  if (!result) return "";
  if (result.error) return result.error;
  if (result.reason && result.blocked) return result.reason;
  switch (name) {
    case "deploy_position":
      return result.position ? `position ${String(result.position).slice(0, 8)}...` : "submitted";
    case "close_position":
      return result.success ? "closed" : (result.reason || "failed");
    case "claim_fees":
      return result.claimed_amount != null ? `claimed ${result.claimed_amount}` : "done";
    case "update_config":
      return Object.keys(result.applied || {}).join(", ") || "updated";
    case "get_top_candidates":
      return `${result.candidates?.length ?? 0} candidates`;
    case "get_my_positions":
      return `${result.total_positions ?? result.positions?.length ?? 0} positions`;
    case "get_wallet_balance":
      return `${result.sol ?? "?"} SOL`;
    case "study_top_lpers":
    case "get_top_lpers":
      return `${result.lpers?.length ?? 0} LPers`;
    default:
      return result.success === false ? "failed" : "done";
  }
}

export async function createLiveMessage(title, intro = "Starting...") {
  if (!TOKEN || !chatId) return null;
  const typing = createTypingIndicator();

  const state = {
    title,
    intro,
    toolLines: [],
    footer: "",
    messageId: null,
    flushTimer: null,
    flushPromise: null,
    flushRequested: false,
  };

  function render() {
    const sections = [state.title];
    if (state.intro) sections.push(state.intro);
    if (state.toolLines.length > 0) sections.push(state.toolLines.join("\n"));
    if (state.footer) sections.push(state.footer);
    return sections.join("\n\n").slice(0, 4096);
  }

  async function flushNow() {
    state.flushTimer = null;
    state.flushRequested = false;
    const text = render();
    if (!state.messageId) {
      const sent = await sendMessage(text);
      state.messageId = sent?.result?.message_id ?? null;
      return;
    }
    await editMessage(text, state.messageId);
  }

  function scheduleFlush(delay = 300) {
    if (state.flushTimer) {
      state.flushRequested = true;
      return;
    }
    state.flushTimer = setTimeout(() => {
      state.flushPromise = flushNow().catch(() => null);
    }, delay);
  }

  async function upsertToolLine(name, icon, suffix = "") {
    const label = toolLabel(name);
    const line = `${icon} ${label}${suffix ? ` ${suffix}` : ""}`;
    const idx = state.toolLines.findIndex((entry) => entry.includes(` ${label}`));
    if (idx >= 0) state.toolLines[idx] = line;
    else state.toolLines.push(line);
    scheduleFlush();
  }

  _liveMessageDepth += 1;
  await flushNow();

  return {
    async toolStart(name) {
      await upsertToolLine(name, "ℹ️", "...");
    },
    async toolFinish(name, result, success) {
      const icon = success ? "✅" : "❌";
      const summary = summarizeToolResult(name, result);
      await upsertToolLine(name, icon, summary ? `— ${summary}` : "");
    },
    async note(text) {
      state.intro = text;
      scheduleFlush();
    },
    async finalize(finalText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = finalText;
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
    async fail(errorText) {
      if (state.flushTimer) {
        clearTimeout(state.flushTimer);
        state.flushTimer = null;
      }
      if (state.flushPromise) await state.flushPromise;
      state.footer = `❌ ${errorText}`;
      await flushNow();
      _liveMessageDepth = Math.max(0, _liveMessageDepth - 1);
      typing.stop();
    },
  };
}


// ─── Long polling ────────────────────────────────────────────────
async function poll(onMessage) {
  while (_polling) {
    try {
      const res = await fetch(
        `${BASE}/getUpdates?offset=${_offset}&timeout=30`,
        { signal: AbortSignal.timeout(35_000) }
      );
      if (!res.ok) { await sleep(5000); continue; }
      const data = await res.json();
      for (const update of data.result || []) {
        _offset = update.update_id + 1;
        const callback = update.callback_query;
        if (callback?.data && callback?.message) {
          const callbackMsg = {
            chat: callback.message.chat,
            from: callback.from,
            text: callback.data,
          };
          if (!isAuthorizedIncomingMessage(callbackMsg)) continue;
          await onMessage({
            ...callbackMsg,
            isCallback: true,
            callbackQueryId: callback.id,
            callbackData: callback.data,
            messageId: callback.message.message_id,
          });
          continue;
        }
        const msg = update.message;
        if (!msg?.text) continue;
        if (!isAuthorizedIncomingMessage(msg)) continue;
        if (msg.chat?.type === "private") _privateChatId = String(msg.chat.id);
        await onMessage(msg);
        _privateChatId = null;
      }
    } catch (e) {
      if (!e.message?.includes("aborted")) {
        log("telegram_error", `Poll error: ${e.message}`);
      }
      await sleep(5000);
    }
  }
}

const BOT_COMMANDS = [
  { command: "help",       description: "Show commands" },
  { command: "status",     description: "Wallet + positions snapshot" },
  { command: "wallet",     description: "Wallet, deploy amount, HiveMind status" },
  { command: "positions",  description: "List open positions" },
  { command: "pool",       description: "Detailed info for one open position" },
  { command: "close",      description: "Close one position by index" },
  { command: "closeall",   description: "Close all open positions" },
  { command: "set",        description: "Set note/instruction on position" },
  { command: "config",     description: "Show important runtime config" },
  { command: "settings",   description: "Button menu for common config" },
  { command: "setcfg",     description: "Update persisted config key" },
  { command: "screen",     description: "Refresh deterministic candidate list" },
  { command: "candidates", description: "Show latest cached candidates" },
  { command: "deploy",     description: "Deploy candidate by cached index" },
  { command: "briefing",   description: "Morning briefing" },
  { command: "hive",       description: "HiveMind sync status" },
  { command: "pause",      description: "Stop cron cycles" },
  { command: "resume",     description: "Start cron cycles again" },
  { command: "stop",       description: "Shut down agent" },
];

async function registerCommands() {
  if (!BASE) return;
  try {
    await fetch(`${BASE}/setMyCommands`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands: BOT_COMMANDS }),
    });
    log("telegram", "Bot commands registered");
  } catch (e) {
    log("telegram_warn", `Failed to register bot commands: ${e.message}`);
  }
}

export function startPolling(onMessage) {
  if (!TOKEN) return;
  loadChatId();
  if (!chatId) {
    log("telegram_warn", "TELEGRAM_CHAT_ID not set in .env or user-config.telegramChatId — outbound notifications and inbound control disabled until configured.");
  }
  _polling = true;
  poll(onMessage); // fire-and-forget
  registerCommands();
  log("telegram", "Bot polling started");
}

export function stopPolling() {
  _polling = false;
}

// ─── Notification helpers ────────────────────────────────────────
export async function notifyDeploy({ pair, amountSol, position, tx, priceRange, rangeCoverage, binStep, baseFee }) {
  if (hasActiveLiveMessage()) return;
  const priceStr = priceRange
    ? `📐 Range: ${priceRange.min < 0.0001 ? priceRange.min.toExponential(3) : priceRange.min.toFixed(6)} – ${priceRange.max < 0.0001 ? priceRange.max.toExponential(3) : priceRange.max.toFixed(6)}\n`
    : "";
  const coverageStr = rangeCoverage
    ? `📊 Coverage: ${fmtPct(rangeCoverage.downside_pct)} down | ${fmtPct(rangeCoverage.upside_pct)} up | ${fmtPct(rangeCoverage.width_pct)} total\n`
    : "";
  const poolStr = (binStep || baseFee)
    ? `⚙️ Bin step: ${binStep ?? "?"}  |  Base fee: ${baseFee != null ? baseFee + "%" : "?"}\n`
    : "";
  const amountUsd = amountSol ? `~$${(amountSol * 83).toFixed(0)}` : "";
  await sendHTML(
    `✅ <b>Deployed — ${pair}</b>\n` +
    `────────────────\n` +
    `💰 Amount: ${amountSol} SOL ${amountUsd}\n` +
    priceStr +
    coverageStr +
    poolStr +
    (position ? `🔑 Position: <code>${position}</code>\n` : "") +
    (tx ? `🔗 Tx: <code>${tx}</code>` : "")
  );
}

export async function notifyClose({ pair, pnlUsd, pnlPct, feesUsd, minutesHeld, closeReason, dailyPnlUsd, dailyFeesUsd, dailyCloses, balances }) {
  if (hasActiveLiveMessage()) return;
  const sign = pnlUsd >= 0 ? "+" : "";
  const emoji = pnlUsd >= 0 ? "🟢" : "🔴";
  const hours = minutesHeld ? Math.floor(minutesHeld / 60) : 0;
  const mins = minutesHeld ? minutesHeld % 60 : 0;
  const heldStr = minutesHeld ? (hours > 0 ? `${hours}h ${mins}m` : `${mins}m`) : "—";
  const priceMove = (pnlUsd ?? 0) - (feesUsd ?? 0);
  const priceMoveSign = priceMove >= 0 ? "+" : "";

  const winsPnl   = balances?._dailyWinsPnl   ?? null;
  const lossesPnl = balances?._dailyLossesPnl ?? null;
  const todayLine = dailyCloses != null
    ? `💰 Today: ${dailyCloses > 0 ? `+$${(winsPnl ?? 0).toFixed(2)} / -$${Math.abs(lossesPnl ?? 0).toFixed(2)}` : "$0.00"}`
    : `💰 Today: $0.00`;

  const baseline = getSessionBaseline();
  const walletTotalUsd = balances?.total_usd ?? null;
  const solPrice       = balances?.sol_price ?? null;
  const openPositionsUsd = balances?._openPositionsUsd ?? 0;

  let accountPnlLine = "";
  if (baseline && solPrice && walletTotalUsd != null) {
    const totalUsd      = walletTotalUsd + openPositionsUsd;
    const startingUsd   = baseline.amount_sol * solPrice;
    const accountPnlUsd = totalUsd - startingUsd;
    const accountPnlPct = (accountPnlUsd / startingUsd) * 100;
    const accountSign   = accountPnlUsd >= 0 ? "+" : "";
    accountPnlLine = `📈 Account PnL: ${accountSign}$${accountPnlUsd.toFixed(2)} (${accountSign}${accountPnlPct.toFixed(2)}%) | Total: $${totalUsd.toFixed(2)}`;
  }

  await sendHTML(
    `🔒 <b>Closed — ${pair}</b>\n` +
    `────────────────\n` +
    `${emoji} PnL: ${sign}$${(pnlUsd ?? 0).toFixed(2)} (${sign}${(pnlPct ?? 0).toFixed(2)}%)\n` +
    `💎 Fees: $${(feesUsd ?? 0).toFixed(2)} | Price: ${priceMoveSign}$${priceMove.toFixed(2)}\n` +
    `⏱ Time held: ${heldStr}\n` +
    `📋 Reason: ${closeReason ?? "agent decision"}\n\n` +
    todayLine +
    (accountPnlLine ? `\n${accountPnlLine}` : "")
  );
}

export async function notifyPositionUpdate(positions, balances, todayPnl) {
  if (!positions?.length) return;
  const lines = [
    `📊 <b>Position Update</b>`,
    `────────────────`,
  ];
  let totalValue = 0;
  let totalFees = 0;
  let totalPnlUsd = 0;
  for (const p of positions) {
    const sign = (p.pnl_usd ?? 0) >= 0 ? "+" : "";
    const status = p.in_range ? "🟢 In range" : `🔴 OOR ${p.minutes_out_of_range ?? 0}m`;
    const yield24 = p.fee_per_tvl_24h != null ? ` | Yield: ${p.fee_per_tvl_24h.toFixed(1)}%` : "";
    const ca = p.base_mint ? `\n  <code>${p.base_mint}</code>` : "";
    lines.push(
      `\n<b>${p.pair}</b> ${status}\n` +
      `  Val: $${(p.total_value_usd ?? 0).toFixed(2)} | PnL: ${sign}$${(p.pnl_usd ?? 0).toFixed(2)} (${sign}${(p.pnl_pct ?? 0).toFixed(2)}%)${yield24}` +
      `\n  Unclaimed fees: $${(p.unclaimed_fees_usd ?? 0).toFixed(2)}` +
      ca
    );
    totalValue += p.total_value_usd ?? 0;
    totalFees += p.unclaimed_fees_usd ?? 0;
    totalPnlUsd += p.pnl_usd ?? 0;
  }
  const baseline = getSessionBaseline();
  const totalPnlSign = totalPnlUsd >= 0 ? "+" : "";
  const walletSol = balances?.sol ?? null;
  const walletSolUsd = balances?.sol_usd ?? null;
  const walletTotalUsd = balances?.total_usd ?? null;
  const solPrice = balances?.sol_price ?? null;
  const realizedSign = (todayPnl?.pnl_usd ?? 0) >= 0 ? "+" : "";

  let accountPnlLine = "";
  if (baseline && solPrice && walletTotalUsd != null) {
    const startingUsd = baseline.amount_sol * solPrice;
    const currentTotalUsd = walletTotalUsd + totalValue;
    const accountPnlUsd = currentTotalUsd - startingUsd;
    const accountPnlPct = (accountPnlUsd / startingUsd) * 100;
    const accountSign = accountPnlUsd >= 0 ? "+" : "";
    accountPnlLine = `📈 Account PnL: ${accountSign}$${accountPnlUsd.toFixed(2)} (${accountSign}${accountPnlPct.toFixed(2)}%) | Total: $${currentTotalUsd.toFixed(2)}`;
  }

  lines.push(
    `\n────────────────`,
    `💼 ${positions.length} positions | $${totalValue.toFixed(2)} total | Open PnL: ${totalPnlSign}$${totalPnlUsd.toFixed(2)}`,
    `💎 Unclaimed fees: $${totalFees.toFixed(2)}`,
    todayPnl?.closes > 0
      ? `💰 Realized today (${todayPnl.closes} trades): ${realizedSign}$${(todayPnl.pnl_usd ?? 0).toFixed(2)}`
      : `💰 Realized today: $0.00`,
    walletSol != null
      ? `🏦 Wallet: ${walletSol.toFixed(3)} SOL${walletSolUsd != null ? ` ($${walletSolUsd.toFixed(2)})` : ""}${walletTotalUsd != null ? ` | Total: $${walletTotalUsd.toFixed(2)}` : ""}`
      : "",
    accountPnlLine
  );
  await sendHTML(lines.filter(Boolean).join("\n"));
}

export async function notifySwap({ inputSymbol, outputSymbol, amountIn, amountOut, tx }) {
  if (hasActiveLiveMessage()) return;
  await sendHTML(
    `🔄 <b>Swapped</b> ${inputSymbol} → ${outputSymbol}\n` +
    `In: ${amountIn ?? "?"} | Out: ${amountOut ?? "?"}\n` +
    (tx ? `Tx: <code>${tx}</code>` : "")
  );
}

export async function notifyOutOfRange({ pair, minutesOOR }) {
  if (hasActiveLiveMessage()) return;
  await sendHTML(
    `⚠️ <b>Out of Range</b> ${pair}\n` +
    `Been OOR for ${minutesOOR} minutes`
  );
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function fmtPct(value) {
  const n = Number(value);
  return Number.isFinite(n) ? `${n.toFixed(2)}%` : "?";
}
