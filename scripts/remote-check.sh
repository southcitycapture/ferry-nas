#!/bin/bash
# Run every check on another Linux machine over SSH, for the commit at HEAD, and show
# the result on that commit on GitHub (when it has been pushed and `gh` is signed in).
#
#   scripts/remote-check.sh
#
# Settings come from the environment or from .env.check next to package.json:
#   FERRY_CHECK_HOST=buildbox            SSH host (required)
#   FERRY_CHECK_DIR=/var/tmp/ferry-check a folder there for this script alone (required)
# The machine needs Node 22.18+, npm and flock, and rclone on its PATH or in
# $FERRY_CHECK_DIR/bin. It runs the commit's code: read a stranger's changes first.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ -f .env.check ]; then . ./.env.check; fi
HOST="${FERRY_CHECK_HOST:?set FERRY_CHECK_HOST, or put it in .env.check}"
DIR="${FERRY_CHECK_DIR:?set FERRY_CHECK_DIR, or put it in .env.check}"
[[ $DIR =~ ^/[A-Za-z0-9._/-]+$ && $DIR != *..* ]] || { echo "FERRY_CHECK_DIR must be a plain absolute path" >&2; exit 2; }
if [ -n "$(git status --porcelain)" ]; then
  echo "uncommitted changes: commit first, this checks HEAD" >&2
  exit 1
fi
SHA=$(git rev-parse HEAD)

report() { # state, description
  command -v gh >/dev/null || return 0
  gh api "repos/{owner}/{repo}/statuses/$SHA" -f state="$1" -f description="$2" -f context=remote-check --silent 2>/dev/null ||
    echo "(not shown on GitHub: is this commit pushed?)"
}

# One run at a time, in a folder of its own that is removed afterwards.
REMOTE=$(cat <<'R'
set -euo pipefail
DIR=$1
mkdir -p "$DIR/runs"
exec 9>"$DIR/lock"
flock -w 900 9 || { echo "another check has held the lock for 15 minutes" >&2; exit 3; }
WORK=$(mktemp -d "$DIR/runs/XXXXXXXX")
trap 'rm -rf "$WORK"' EXIT
cd "$WORK"
tar xzf - 9>&-
export PATH="$DIR/bin:$PATH" npm_config_cache="$DIR/npm" NEXT_TELEMETRY_DISABLED=1 CI=1
command -v rclone >/dev/null || { echo "rclone is missing: the tests that need it would be skipped" >&2; exit 3; }
echo "node $(node -v), $(rclone version | head -1)"
renice -n 10 $$ >/dev/null
step() { # name, command
  local start=$SECONDS
  if bash -c "$2" >"$WORK/$1.log" 2>&1 9>&-; then echo "ok    $1 ($((SECONDS - start))s)"; else
    echo "FAIL  $1 ($((SECONDS - start))s)"; tail -60 "$WORK/$1.log"; return 1; fi
}
step install "npm ci --no-audit --no-fund"
# These don't depend on each other. typecheck and build both write .next, so in turn.
pids=()
step lint "npm run lint" & pids+=($!)
step test "npm test" & pids+=($!)
step mcp "cd mcp && npm ci --no-audit --no-fund && node --check ferry-mcp.mjs" & pids+=($!)
{ step typecheck "npm run typecheck" && step build "npm run build"; } & pids+=($!)
bad=0
for p in "${pids[@]}"; do wait "$p" || bad=1; done
grep -E '^(#|ℹ) (tests|pass|fail|skipped) ' test.log || true
exit $bad
R
)

echo "-> ${SHA:0:7} on $HOST"
report pending "Running"
if git archive --format=tar.gz HEAD | ssh -o BatchMode=yes "$HOST" "bash -c $(printf %q "$REMOTE") remote-check $DIR"; then
  report success "Lint, types, tests and build pass"
  echo "passed ${SHA:0:7}"
else
  report failure "A check failed"
  echo "FAILED ${SHA:0:7}" >&2
  exit 1
fi
