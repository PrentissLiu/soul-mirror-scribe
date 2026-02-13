#!/usr/bin/env bash
set -euo pipefail

SESSIONS_DIR="${1:-$HOME/.openclaw/agents/main/sessions}"
TMP_ROOT="${2:-/tmp/soul-mirror-scribe-smoke}"

if ! ls "$SESSIONS_DIR"/*.jsonl >/dev/null 2>&1; then
  echo "No session jsonl files found in: $SESSIONS_DIR"
  exit 1
fi

mkdir -p "$TMP_ROOT/summary" "$TMP_ROOT/archive"
STATE="$TMP_ROOT/state.json"

openclaw soul-mirror scan \
  --sessions-dir "$SESSIONS_DIR" \
  --summary-root "$TMP_ROOT/summary" \
  --archive-root "$TMP_ROOT/archive" \
  --state-path "$STATE" \
  --max-files 1 \
  --quiet

echo "OK: scan completed"
