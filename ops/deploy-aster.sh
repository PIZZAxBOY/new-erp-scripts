#!/bin/bash
set -euo pipefail

cd "$(dirname "$0")/.."

changes=$(git status --porcelain=v1 --untracked-files=normal)
if [[ -n $changes ]]; then
  echo 'Local checkout has changes. Commit and push the release first.' >&2
  exit 1
fi

expected=$(git rev-parse HEAD)
published=$(GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code origin refs/heads/main)
if [[ $published != "$expected"$'\t'refs/heads/main ]]; then
  echo "Local HEAD $expected differs from origin/main. Sync and push before deploying." >&2
  exit 1
fi

ssh -o BatchMode=yes aster "/bin/bash -s -- $expected" <<'REMOTE'
set -euo pipefail
export PATH="$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

expected=$1
root="$HOME/apps/new-erp-mcp"
repo="$root/repo"
lock="$root/.deploy.lock"
label=com.aster.new-erp-mcp
service="gui/$(id -u)/$label"
plist="$HOME/Library/LaunchAgents/$label.plist"

mkdir "$lock" || fail "Cannot acquire deployment lock $lock. Check for an active deployment."
trap 'rmdir "$lock"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$repo"
[[ $(git rev-parse --show-toplevel) == "$repo" && $(git symbolic-ref --quiet --short HEAD) == main ]] ||
  fail "Expected a Git checkout of main at $repo."
changes=$(git status --porcelain=v1 --untracked-files=normal)
if [[ -n $changes ]]; then
  printf '%s\n' "$changes" >&2
  fail 'Production checkout has changes. Deployment stopped.'
fi

old=$(git rev-parse HEAD)
git fetch --no-tags origin refs/heads/main
target=$(git rev-parse FETCH_HEAD)
[[ $target == "$expected" ]] || fail "aster fetched $target, expected $expected. Recheck local origin/main and retry."
git merge-base --is-ancestor "$old" "$target" ||
  fail "Cannot fast-forward production from $old to $target. Deployment stopped."

plist_value() {
  /usr/libexec/PlistBuddy -c "Print :$1" "$plist"
}

[[ $(plist_value WorkingDirectory) == "$repo" && $(plist_value ProgramArguments:2) == "$repo/scripts/mcp-http.js" ]] ||
  fail "LaunchAgent $plist must point to the production checkout."
[[ $(plist_value KeepAlive) == true ]] || fail "LaunchAgent $plist must have KeepAlive enabled."
launchctl print "$service" >/dev/null
bun=$(plist_value ProgramArguments:0)
config=$(plist_value EnvironmentVariables:NEW_ERP_HTTP_CONFIG)
endpoint=$("$bun" -e '
  const { port, publicUrl } = await Bun.file(process.argv[1]).json();
  if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1);
  process.stdout.write(`${port} ${new URL(publicUrl).host}\n`);
' "$config")
read -r port host <<<"$endpoint"

git merge --ff-only --no-autostash --no-overwrite-ignore "$target"
printf 'Previous commit: %s\nDeployed checkout: %s\n' "$old" "$(git rev-parse HEAD)"

inputs=$(git rev-parse HEAD:package.json HEAD:package-lock.json)
stamp=node_modules/.deploy-inputs
if [[ -f $stamp && $(cat "$stamp") == "$inputs" ]]; then
  echo 'Production dependencies are current.'
else
  npm ci --omit=dev --no-audit --no-fund
  printf '%s\n' "$inputs" > "$stamp"
fi

service_pid() {
  launchctl print "$service" | awk '$1 == "pid" && $2 == "=" && !found { print $3; found = 1 }'
}

old_pid=$(service_pid)
if [[ -n $old_pid ]]; then
  printf 'Restarting %s gracefully (PID %s).\n' "$service" "$old_pid"
  launchctl kill SIGTERM "$service"
else
  printf 'Starting %s.\n' "$service"
  launchctl kickstart "$service"
fi

deadline=$((SECONDS + 45))
while (( SECONDS < deadline )); do
  pid=$(service_pid)
  if [[ -n $pid && $pid != "$old_pid" ]] &&
    health=$(/usr/bin/curl --noproxy '*' --max-time 2 -fsS -H "Host: $host" \
      -w '\n%{http_code}' "http://127.0.0.1:$port/healthz" 2>/dev/null) &&
    [[ $health == '{"ok":true}'$'\n'200 ]]; then
    printf 'Service PID: %s\nGET /healthz: HTTP 200 {"ok":true}\n' "$pid"
    git status --short --branch
    exit 0
  fi
  sleep 1
done
fail "Health check timed out for $service. Check $root/logs and roll back to $old if needed."
REMOTE
