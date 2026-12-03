#!/bin/zsh
# Sync the current working tree to the permanent isolated test environment at https://test.bot.tokenic.cn
# (lizhi-vm:18900 -> bj-relay:18900 -> nginx/TLS). Production (8799 / ~/.openmausbot) is strictly read-only
# when --sync-data is requested and is never modified or restarted.
#
# Usage:
#   scripts/suyuan/deploy-test.sh              # build + deploy code to test.bot.tokenic.cn (keeps test sessions & data)
#   scripts/suyuan/deploy-test.sh --sync-data  # also refresh chat DB/bots/groups/attachments from prod (keeps test sessions)
#   scripts/suyuan/deploy-test.sh --skip-build # deploy already-built dist/ + dist-server/
#   scripts/suyuan/deploy-test.sh link         # create a 12-hour pairing link for https://test.bot.tokenic.cn
set -euo pipefail
cd ${0:A:h}/../..

VM="${OMB_TEST_VM:-lizhi-vm}"
REMOTE_ROOT="/Users/lizhi/.openmausbot-test"
PUBLIC_URL="https://test.bot.tokenic.cn"

if [[ "${1:-}" == "link" ]]; then
  ssh "$VM" 'curl -fsS -X POST -H "content-type: application/json" http://127.0.0.1:18900/api/auth/pairing -d "{\"label\":\"手机测试\",\"ttlMs\":43200000}"' \
    | node -e 'const d = JSON.parse(require("fs").readFileSync(0, "utf8")); console.log((d.url || "https://test.bot.tokenic.cn/pair#code=" + d.code) + "  (code: " + d.code + ")");'
  exit 0
fi

SKIP_BUILD=0
SYNC_DATA=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --sync-data) SYNC_DATA=1 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

if [[ $SKIP_BUILD -eq 0 ]]; then
  pnpm build
  pnpm build:server
fi

ssh "$VM" "mkdir -p '$REMOTE_ROOT/app/dist' '$REMOTE_ROOT/app/dist-server' '$REMOTE_ROOT/data' '$REMOTE_ROOT/logs'"
rsync -az --delete dist/ "$VM:$REMOTE_ROOT/app/dist/"
rsync -az --delete dist-server/ "$VM:$REMOTE_ROOT/app/dist-server/"

if [[ $SYNC_DATA -eq 1 ]]; then
  ssh "$VM" 'bash -s' <<'REMOTE'
set -euo pipefail
SRC="/Users/lizhi/.openmausbot"
DST="/Users/lizhi/.openmausbot-test/data"
mkdir -p "$DST"

# Stop test server briefly so SQLite WAL/SHM swap is clean; never touch prod 8799.
launchctl bootout "gui/$(id -u)/com.lizhi.omb-test-serve" 2>/dev/null || true
sleep 1

# Online read-only SQLite hot backup from prod (safe while prod is running).
rm -f "$DST/messages.db.new" "$DST/messages.db-wal" "$DST/messages.db-shm"
sqlite3 "$SRC/messages.db" ".timeout 10000" ".backup '$DST/messages.db.new'"
mv "$DST/messages.db.new" "$DST/messages.db"

# Copy read-only metadata (keep existing sessions.json / sessions.json.open / environment-id in $DST!).
for f in bots.json groups.json config.json brief.json person-languages.json default-bot.json attachment-names.key always-allow-recovered asked-at-filled; do
  if [[ -f "$SRC/$f" ]]; then
    cp -f "$SRC/$f" "$DST/$f"
  fi
done

# Copy attachments & bot avatars via APFS clone (instant, zero extra blocks, isolated from prod).
rm -rf "$DST/attachments.new" "$DST/bots.new"
[[ -d "$SRC/attachments" ]] && cp -cR "$SRC/attachments" "$DST/attachments.new" && rm -rf "$DST/attachments" && mv "$DST/attachments.new" "$DST/attachments"
[[ -d "$SRC/bots" ]] && cp -cR "$SRC/bots" "$DST/bots.new" && rm -rf "$DST/bots" && mv "$DST/bots.new" "$DST/bots"

# Neutralize background automation & Web Push in test copy so it never duplicates prod notifications/crons.
printf '[]\n' > "$DST/routines.json"
printf '[]\n' > "$DST/webhooks.json"
printf '[]\n' > "$DST/waits.json"
printf '[]\n' > "$DST/check-backs.json"
rm -f "$DST/suyuan-web-push.json" "$DST/routines.ledger.jsonl" "$DST/routines.ledger.mark" "$DST/owner-routines.json"
REMOTE
fi

ssh "$VM" 'bash -s' <<'REMOTE'
set -euo pipefail
UID_NUM="$(id -u)"
PLIST_SERVE="$HOME/Library/LaunchAgents/com.lizhi.omb-test-serve.plist"
PLIST_RELAY="$HOME/Library/LaunchAgents/com.lizhi.omb-test-bj-relay.plist"

launchctl bootstrap "gui/$UID_NUM" "$PLIST_RELAY" 2>/dev/null || launchctl kickstart -k "gui/$UID_NUM/com.lizhi.omb-test-bj-relay"
launchctl bootstrap "gui/$UID_NUM" "$PLIST_SERVE" 2>/dev/null || launchctl kickstart -k "gui/$UID_NUM/com.lizhi.omb-test-serve"
sleep 2
curl -fsS -o /dev/null -w "LOCAL_18900=%{http_code}\n" http://127.0.0.1:18900/
REMOTE

curl -fsS -o /dev/null -w "PUBLIC_TEST=%{http_code} ttfb=%{time_starttransfer}s\n" --max-time 10 "$PUBLIC_URL/"
