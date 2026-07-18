// Health-check external services used by the bot. Prints status only, no secrets.
import fs from "fs";

const env = Object.fromEntries(
  fs.readFileSync(new URL("../.env", import.meta.url).pathname, "utf8")
    .split("\n").filter(l => /^[A-Z_]+=/.test(l)).map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()])
);

const results = [];
async function check(name, fn) {
  try { results.push([name, await fn()]); }
  catch (e) { results.push([name, "FAIL: " + e.message.slice(0, 120)]); }
}

await check("RPC (getHealth)", async () => {
  const r = await fetch(env.RPC_URL, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  const j = await r.json();
  return j.result === "ok" ? "OK" : "FAIL: " + JSON.stringify(j).slice(0, 120);
});

await check("OpenRouter key", async () => {
  const r = await fetch("https://openrouter.ai/api/v1/key", {
    headers: { authorization: "Bearer " + env.OPENROUTER_API_KEY },
  });
  if (!r.ok) return "FAIL: HTTP " + r.status;
  const j = await r.json();
  const d = j.data || {};
  return `OK (usage $${d.usage ?? "?"}${d.limit != null ? " / limit $" + d.limit : ", no limit"})`;
});

await check("Telegram bot", async () => {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`);
  const j = await r.json();
  return j.ok ? `OK (@${j.result.username})` : "FAIL: " + j.description;
});

await check("Helius key", async () => {
  const r = await fetch(`https://mainnet.helius-rpc.com/?api-key=${env.HELIUS_API_KEY}`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
  });
  const j = await r.json();
  return j.result === "ok" ? "OK" : "FAIL: " + JSON.stringify(j.error || j).slice(0, 120);
});

await check("Meteora API", async () => {
  const r = await fetch("https://dlmm-api.meteora.ag/pair/all_by_groups?limit=1");
  return r.ok ? "OK" : "FAIL: HTTP " + r.status;
});

for (const [n, s] of results) console.log(n.padEnd(20), s);
