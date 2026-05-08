import { execSync } from "node:child_process";
import { sendHTML } from "./telegram.js";
import { log } from "./logger.js";

const UPSTREAM_REMOTE = "upstream";
const UPSTREAM_BRANCH = "main";
const LOCAL_BRANCH = "main";

function git(args) {
  return execSync(`git ${args}`, {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export async function checkUpstream({ silent = false } = {}) {
  try {
    git(`fetch ${UPSTREAM_REMOTE} ${UPSTREAM_BRANCH}`);
  } catch (err) {
    log("upstream_warn", `git fetch failed: ${err.message}`);
    return { ok: false, error: "fetch_failed", commits: [] };
  }

  let raw = "";
  try {
    raw = git(`log ${LOCAL_BRANCH}..${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} --pretty=format:%h%x09%s%x09%an --no-merges`);
  } catch (err) {
    log("upstream_warn", `git log failed: ${err.message}`);
    return { ok: false, error: "log_failed", commits: [] };
  }

  const commits = raw
    ? raw.split("\n").map((line) => {
        const [sha, subject, author] = line.split("\t");
        return { sha, subject, author };
      })
    : [];

  return { ok: true, commits, silent };
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function formatDigest(commits) {
  if (!commits.length) {
    return `<b>📥 Upstream watch</b>\n\nUp to date with <code>${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}</code> — no new commits.`;
  }

  const lines = [
    `<b>📥 ${commits.length} new upstream commit${commits.length === 1 ? "" : "s"}</b>`,
    `<i>${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH} ahead of local main</i>`,
    "",
  ];
  for (const { sha, subject, author } of commits) {
    lines.push(`• <code>${escapeHtml(sha)}</code> ${escapeHtml(subject)} <i>— ${escapeHtml(author)}</i>`);
  }
  lines.push("");
  lines.push(`Reply with <code>/merge-upstream</code> to ask Claude to review and merge.`);
  return lines.join("\n");
}

export async function runDailyUpstreamCheck() {
  const result = await checkUpstream();
  if (!result.ok) {
    log("upstream_error", `daily check failed: ${result.error}`);
    return;
  }
  if (!result.commits.length) {
    log("upstream", "no new upstream commits");
    return;
  }
  log("upstream", `${result.commits.length} new upstream commit(s) — sending digest`);
  await sendHTML(formatDigest(result.commits));
}
