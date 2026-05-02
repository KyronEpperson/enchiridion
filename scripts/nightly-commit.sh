#!/bin/bash

REPO="/home/kii/ai-studio/agents/meridian"
BOT_TOKEN="${TELEGRAM_BOT_TOKEN}"
CHAT_ID="${TELEGRAM_CHAT_ID}"
DATE=$(date '+%Y-%m-%d %I:%M%p CST')

send_telegram() {
  curl -s -X POST "https://api.telegram.org/bot${BOT_TOKEN}/sendMessage" \
    -d chat_id="${CHAT_ID}" \
    -d parse_mode="HTML" \
    -d text="$1" > /dev/null
}

cd "$REPO" || exit 1

# Check for modified tracked files only (no untracked)
CHANGES=$(git diff --name-only)

if [ -z "$CHANGES" ]; then
  exit 0
fi

# Configure git identity
git config user.email "epperson.kyron@gmail.com"
git config user.name "KyronEpperson"

# Stage only tracked modified files
git add -u

# Commit
git commit -m "chore: nightly auto-commit ${DATE}

Co-Authored-By: Claude Sonnet 4.6 <noreply@anthropic.com>"

# Push
if git push origin main; then
  FILE_LIST=$(echo "$CHANGES" | sed 's/^/  • /')
  send_telegram "✅ <b>Nightly auto-commit pushed</b>

${FILE_LIST}

🕙 ${DATE}"
else
  send_telegram "⚠️ <b>Nightly commit failed to push</b>

Changes were committed locally but push failed. Run <code>git push origin main</code> manually."
fi
