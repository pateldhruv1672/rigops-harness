#!/usr/bin/env bash
# End-to-end check: the built server, the Python client and a real agent run.
set -euo pipefail
cd "$(dirname "$0")/.."

work=$(mktemp -d)
export DATABASE_URL="${DATABASE_URL:-$work/smoke.db}" PORT="${PORT:-4399}"
export GITHUB_WEBHOOK_SECRET=smoke-webhook-secret
export RIGOPS_UPLOAD_TOKEN=smoke-upload-token-1
export RIGOPS_AGENT_SECRET=smoke-agent-secret-1
export RIGOPS_URL="http://127.0.0.1:$PORT"

node dist/index.js >"$work/server.log" 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true; rm -rf "$work"' EXIT
curl -sf --retry 30 --retry-delay 1 --retry-all-errors "$RIGOPS_URL/api/health" >/dev/null

rigops upload-bench examples/bench-run.json
rigops upload-bench examples/bench-run.json 2>&1 | grep -q "already uploaded"
rigops upload-calibration examples/calibration.json
curl -sf "$RIGOPS_URL/" | grep -q "RigOps triage"

# A throwaway repository with a bare remote, and a stand-in for the GitHub CLI.
git init -q --bare "$work/remote"
git init -q -b main "$work/repo"
mkdir "$work/bin" "$work/repo/src"
printf '#!/bin/sh\necho https://github.com/your-org/arm-firmware/pull/8\n' >"$work/bin/gh"
chmod +x "$work/bin/gh"
cat >"$work/repo/rigops.toml" <<'TOML'
[scope]
allowed = ["src/*"]
[gates]
lint = ["true"]
types = ["true"]
[[tests]]
paths = ["src/*"]
run = ["grep", "-q", "fixed", "src/a.txt"]
TOML
echo broken >"$work/repo/src/a.txt"
g() { git -C "$work/repo" -c user.name=Smoke -c user.email=smoke@example.com "$@"; }
g add -A && g commit -qm base && g remote add origin "$work/remote"
g config user.name Smoke && g config user.email smoke@example.com
echo "Fix it" >"$work/task.md"

agent() {
  PATH="$work/bin:$PATH" rigops agent --repo your-org/arm-firmware --issue 7 --title "Fix a" \
    --instructions "$work/task.md" --checkout "$work/repo" --attempts 1 --publish --agent "$1"
}
if agent "sh -c 'echo still-bad > src/a.txt'" >/dev/null; then
  echo "a failing change was accepted" >&2
  exit 1
fi
[ -z "$(git -C "$work/remote" for-each-ref)" ] || { echo "a failing change was pushed" >&2; exit 1; }
agent "sh -c 'echo fixed > src/a.txt'" >/dev/null
[ "$(git -C "$work/remote" for-each-ref | wc -l)" -eq 1 ]
echo "smoke test passed"
