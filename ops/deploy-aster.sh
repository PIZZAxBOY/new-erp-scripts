#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./ops/deploy-aster.sh [--dry-run]

Deploys the current pushed origin/main commit to aster, auto-detecting whether
com.aster.new-erp-mcp runs as a system/ LaunchDaemon or a legacy gui/<uid>/ LaunchAgent.

Options:
  -n, --dry-run   Probe remote service, paths, and sudo/TTY readiness without making changes.
  -h, --help      Show this help message.

Environment overrides:
  NEW_ERP_DEPLOY_HOST     SSH host alias (default: aster)
  NEW_ERP_DEPLOY_LABEL    launchd job label (default: com.aster.new-erp-mcp)
  NEW_ERP_DEPLOY_ROOT     Remote app root directory (default: $HOME/apps/new-erp-mcp)
  NEW_ERP_DEPLOY_REPO     Remote Git checkout path (overrides launchctl/plist/default lookup)
  NEW_ERP_DEPLOY_BUN      Remote bun executable path
  NEW_ERP_DEPLOY_CONFIG   Remote NEW_ERP_HTTP_CONFIG file path
EOF
}

dry_run=0
while (( $# > 0 )); do
  case "$1" in
    -n|--dry-run)
      dry_run=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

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

ssh_host=${NEW_ERP_DEPLOY_HOST:-aster}
deploy_label=${NEW_ERP_DEPLOY_LABEL:-com.aster.new-erp-mcp}
deploy_root=${NEW_ERP_DEPLOY_ROOT:-}
deploy_repo=${NEW_ERP_DEPLOY_REPO:-}
deploy_bun=${NEW_ERP_DEPLOY_BUN:-}
deploy_config=${NEW_ERP_DEPLOY_CONFIG:-}

shell_quote() {
  local s=$1
  printf "'%s'" "${s//\'/\'\\\'\'}"
}

run_remote_phase() {
  local phase=$1
  local verify_old_pid=${2:-}
  local verify_old_commit=${3:-}
  local remote_cmd="/bin/bash -s --"
  local arg
  for arg in "$phase" "$expected" "$deploy_label" "$deploy_root" "$deploy_repo" "$deploy_bun" "$deploy_config" "$verify_old_pid" "$verify_old_commit"; do
    remote_cmd+=" $(shell_quote "$arg")"
  done

  ssh -o BatchMode=yes "$ssh_host" "$remote_cmd" <<'REMOTE'
set -euo pipefail
export PATH="$HOME/.bun/bin:$HOME/.local/bin:/opt/homebrew/bin:$PATH"
export GIT_TERMINAL_PROMPT=0

fail() {
  printf '%s\n' "$*" >&2
  exit 1
}

phase=$1
expected=$2
label=$3
override_root=$4
override_repo=$5
override_bun=$6
override_config=$7
verify_old_pid=$8
verify_old_commit=$9

launchctl_bin=${DEPLOY_LAUNCHCTL_BIN:-/bin/launchctl}
curl_bin=${DEPLOY_CURL_BIN:-/usr/bin/curl}
plist_buddy_bin=${DEPLOY_PLIST_BUDDY_BIN:-/usr/libexec/PlistBuddy}
sudo_bin=${DEPLOY_SUDO_BIN:-sudo}
launchdaemons_dir=${DEPLOY_LAUNCHDAEMONS_DIR:-/Library/LaunchDaemons}
health_timeout=${DEPLOY_HEALTH_TIMEOUT_SECONDS:-45}

canonical_dir() {
  if [[ -d $1 ]]; then
    (cd "$1" && pwd -P)
  else
    printf '%s\n' "$1"
  fi
}

canonical_file() {
  local dir base
  dir=$(dirname -- "$1")
  base=$(basename -- "$1")
  if [[ -d $dir ]]; then
    printf '%s/%s\n' "$(cd "$dir" && pwd -P)" "$base"
  else
    printf '%s\n' "$1"
  fi
}

launchctl_field() {
  local key=$1
  local text=$2
  awk -v key="$key" '
    {
      line = $0
      sub(/\r$/, "", line)
      trimmed = line
      sub(/^[[:space:]]+/, "", trimmed)
      sub(/[[:space:]]+$/, "", trimmed)
      if (depth == 1) {
        prefix = key " = "
        if (index(trimmed, prefix) == 1) {
          print substr(trimmed, length(prefix) + 1)
          exit
        }
      }
      if (trimmed ~ /\{$/ && trimmed !~ /\{\}$/) depth++
      else if (trimmed == "}") depth--
    }
  ' <<<"$text"
}

launchctl_env() {
  local key=$1
  local text=$2
  awk -v key="$key" '
    {
      line = $0
      sub(/\r$/, "", line)
      trimmed = line
      sub(/^[[:space:]]+/, "", trimmed)
      sub(/[[:space:]]+$/, "", trimmed)
      if (depth == 1 && trimmed == "environment = {") {
        in_env = 1
        depth++
        next
      }
      if (in_env && depth == 2) {
        if (trimmed == "}") {
          in_env = 0
          depth--
          next
        }
        prefix = key " => "
        if (index(trimmed, prefix) == 1) {
          print substr(trimmed, length(prefix) + 1)
          exit
        }
        next
      }
      if (trimmed ~ /\{$/ && trimmed !~ /\{\}$/) depth++
      else if (trimmed == "}") depth--
    }
  ' <<<"$text"
}

launchctl_arguments() {
  local text=$1
  awk '
    {
      line = $0
      sub(/\r$/, "", line)
      trimmed = line
      sub(/^[[:space:]]+/, "", trimmed)
      sub(/[[:space:]]+$/, "", trimmed)
      if (depth == 1 && trimmed == "arguments = {") {
        in_args = 1
        depth++
        next
      }
      if (in_args && depth == 2) {
        if (trimmed == "}") {
          in_args = 0
          depth--
          next
        }
        if (length(trimmed) > 0) print trimmed
        next
      }
      if (trimmed ~ /\{$/ && trimmed !~ /\{\}$/) depth++
      else if (trimmed == "}") depth--
    }
  ' <<<"$text"
}

plist_value() {
  if [[ -r $plist && -x $plist_buddy_bin ]]; then
    "$plist_buddy_bin" -c "Print :$1" "$plist" 2>/dev/null || true
  fi
}

plist_arguments() {
  if [[ -r $plist && -x $plist_buddy_bin ]]; then
    "$plist_buddy_bin" -c 'Print :ProgramArguments' "$plist" 2>/dev/null | awk '
      {
        line = $0
        sub(/\r$/, "", line)
        trimmed = line
        sub(/^[[:space:]]+/, "", trimmed)
        sub(/[[:space:]]+$/, "", trimmed)
        if (trimmed == "Array {" || trimmed == "}" || length(trimmed) == 0) next
        print trimmed
      }
    ' || true
  fi
}

args_contain_entry() {
  local expected_entry=$1
  local args_text=$2
  local expected_canon entry
  expected_canon=$(canonical_file "$expected_entry")
  while IFS= read -r entry; do
    [[ -n $entry && $entry != -* ]] || continue
    if [[ $entry == "$expected_entry" || $(canonical_file "$entry") == "$expected_canon" ]]; then
      return 0
    fi
  done <<<"$args_text"
  return 1
}

system_service="system/$label"
system_plist="$launchdaemons_dir/$label.plist"
gui_service="gui/$(id -u)/$label"
gui_plist="$HOME/Library/LaunchAgents/$label.plist"

system_rc=0
system_out=$("$launchctl_bin" print "$system_service" 2>/dev/null) || system_rc=$?
if [[ $system_rc -eq 0 || -f $system_plist ]]; then
  domain=system
  service=$system_service
  plist=$system_plist
  if [[ $system_rc -ne 0 ]]; then
    fail "LaunchDaemon plist exists at $system_plist, but $system_service is not loaded in launchd. Bootstrap it first with: sudo /bin/launchctl bootstrap system $system_plist"
  fi
  print_out=$system_out
  if [[ -f $gui_plist ]]; then
    printf 'Warning: legacy LaunchAgent plist still exists at %s; using %s.\n' "$gui_plist" "$service" >&2
  fi
else
  domain=gui
  service=$gui_service
  plist=$gui_plist
  gui_rc=0
  gui_out=$("$launchctl_bin" print "$gui_service" 2>/dev/null) || gui_rc=$?
  if [[ $gui_rc -ne 0 ]]; then
    fail "Service $label was not found in system/ or gui/$(id -u)/ domain."
  fi
  print_out=$gui_out
fi

print_workdir=$(launchctl_field 'working directory' "$print_out")
print_program=$(launchctl_field 'program' "$print_out")
print_args=$(launchctl_arguments "$print_out")
print_config=$(launchctl_env 'NEW_ERP_HTTP_CONFIG' "$print_out")
print_props=$(launchctl_field 'properties' "$print_out")

default_root=${override_root:-$HOME/apps/new-erp-mcp}
repo=$override_repo
if [[ -z $repo ]]; then
  repo=$print_workdir
fi
if [[ -z $repo ]]; then
  repo=$(plist_value WorkingDirectory)
fi
if [[ -z $repo ]]; then
  repo="$default_root/repo"
fi

[[ -n $repo && -d $repo ]] || fail "Production checkout directory does not exist: ${repo:-<empty>}"
repo=$(canonical_dir "$repo")

if [[ -n $override_root ]]; then
  root=$(canonical_dir "$override_root")
elif [[ $(basename -- "$repo") == repo ]]; then
  root=$(dirname -- "$repo")
else
  root=$(canonical_dir "$default_root")
fi
lock="$root/.deploy.lock"

cd "$repo"
toplevel=$(git rev-parse --show-toplevel 2>/dev/null || true)
branch=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
[[ -n $toplevel && $(canonical_dir "$toplevel") == "$repo" && $branch == main ]] ||
  fail "Expected a Git checkout of main at $repo."

expected_entry="$repo/scripts/mcp-http.js"
if [[ -z $override_repo ]]; then
  if [[ -n $print_args ]]; then
    args_contain_entry "$expected_entry" "$print_args" ||
      fail "Service $service must point to $expected_entry."
  elif [[ -r $plist ]]; then
    plist_args=$(plist_arguments)
    args_contain_entry "$expected_entry" "$plist_args" ||
      fail "LaunchAgent $plist must point to $expected_entry."
  fi
fi

if [[ $domain == gui ]]; then
  if [[ -r $plist ]]; then
    if [[ -z $override_repo ]]; then
      plist_wd=$(plist_value WorkingDirectory)
      if [[ -n $plist_wd ]]; then
        [[ $(canonical_dir "$plist_wd") == "$repo" ]] ||
          fail "LaunchAgent $plist WorkingDirectory ($plist_wd) must point to $repo."
      fi
    fi
    [[ $(plist_value KeepAlive) == true ]] ||
      fail "LaunchAgent $plist must have KeepAlive enabled."
  elif [[ $print_props != *keepalive* ]]; then
    fail "LaunchAgent $service must have KeepAlive enabled."
  fi
fi

bun=$override_bun
if [[ -z $bun ]]; then
  bun=$print_program
fi
if [[ -z $bun && -n $print_args ]]; then
  IFS= read -r bun <<<"$print_args" || true
fi
if [[ -z $bun ]]; then
  bun=$(plist_value ProgramArguments:0)
fi
if [[ -z $bun ]]; then
  bun=$(command -v bun 2>/dev/null || true)
fi
[[ -n $bun && -x $bun ]] || fail "Cannot find executable bun binary for $service."

config=$override_config
if [[ -z $config ]]; then
  config=$print_config
fi
if [[ -z $config ]]; then
  config=$(plist_value EnvironmentVariables:NEW_ERP_HTTP_CONFIG)
fi
if [[ -z $config ]]; then
  config="$root/private/server.json"
fi
[[ -n $config && -r $config ]] || fail "Cannot read NEW_ERP_HTTP_CONFIG file: ${config:-<empty>}"

endpoint=$("$bun" -e '
  const { port, publicUrl } = await Bun.file(process.argv[1]).json();
  if (!Number.isInteger(port) || port < 1 || port > 65535) process.exit(1);
  process.stdout.write(`${port} ${new URL(publicUrl).host}\n`);
' "$config") || fail "Failed to parse port and publicUrl from $config."
read -r port host <<<"$endpoint"

service_pid() {
  local out
  out=$("$launchctl_bin" print "$service" 2>/dev/null || true)
  launchctl_field 'pid' "$out"
}

wait_for_health() {
  local old_pid=$1
  local old_commit=$2
  local deadline=$((SECONDS + health_timeout))
  local pid health
  while (( SECONDS < deadline )); do
    pid=$(service_pid)
    if [[ -n $pid && $pid != "$old_pid" ]] &&
      health=$("$curl_bin" --noproxy '*' --max-time 2 -fsS -H "Host: $host" \
        -w '\n%{http_code}' "http://127.0.0.1:$port/healthz" 2>/dev/null) &&
      [[ $health == '{"ok":true}'$'\n'200 ]]; then
      printf 'Service PID: %s\nGET /healthz: HTTP 200 {"ok":true}\n' "$pid"
      git status --short --branch
      return 0
    fi
    sleep 1
  done
  fail "Health check timed out for $service. Check $root/logs and roll back to $old_commit if needed."
}

if [[ $phase == probe ]]; then
  changes=$(git status --porcelain=v1 --untracked-files=normal)
  if [[ -n $changes ]]; then
    printf '%s\n' "$changes" >&2
    fail 'Production checkout has changes. Deployment stopped.'
  fi
  old_commit=$(git rev-parse HEAD)
  old_pid=$(service_pid)
  sudo_n=na
  if [[ $domain == system ]]; then
    if "$sudo_bin" -n -l /bin/launchctl kickstart -k "$service" >/dev/null 2>&1 || "$sudo_bin" -n true >/dev/null 2>&1; then
      sudo_n=yes
    else
      sudo_n=no
    fi
  fi
  printf 'domain=%s\n' "$domain"
  printf 'service=%s\n' "$service"
  printf 'repo=%s\n' "$repo"
  printf 'root=%s\n' "$root"
  printf 'lock=%s\n' "$lock"
  printf 'bun=%s\n' "$bun"
  printf 'config=%s\n' "$config"
  printf 'port=%s\n' "$port"
  printf 'host=%s\n' "$host"
  printf 'old_commit=%s\n' "$old_commit"
  printf 'old_pid=%s\n' "$old_pid"
  printf 'sudo_n=%s\n' "$sudo_n"
  exit 0
fi

if [[ $phase == verify ]]; then
  trap 'rmdir "$lock" 2>/dev/null || true' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  wait_for_health "$verify_old_pid" "$verify_old_commit"
  exit 0
fi

mkdir "$lock" || fail "Cannot acquire deployment lock $lock. Check for an active deployment."
keep_lock=0
cleanup_lock() {
  if [[ $keep_lock -ne 1 ]]; then
    rmdir "$lock" 2>/dev/null || true
  fi
}
trap cleanup_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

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

git merge --ff-only --no-autostash --no-overwrite-ignore "$target"
printf 'Previous commit: %s\nDeployed checkout: %s\n' "$old" "$(git rev-parse HEAD)"

inputs=$(git rev-parse HEAD:package.json HEAD:bun.lock)
stamp=node_modules/.deploy-inputs
if [[ -f $stamp && $(cat "$stamp") == "$inputs" ]]; then
  echo 'Production dependencies are current.'
else
  "$bun" install --production --frozen-lockfile
  printf '%s\n' "$inputs" > "$stamp"
fi

old_pid=$(service_pid)

if [[ $phase == prepare ]]; then
  printf '__DEPLOY_META__old_commit=%s\n' "$old"
  printf '__DEPLOY_META__old_pid=%s\n' "$old_pid"
  printf '__DEPLOY_META__lock=%s\n' "$lock"
  printf '__DEPLOY_META__service=%s\n' "$service"
  printf '__DEPLOY_META__lock_held=1\n'
  keep_lock=1
  exit 0
fi

if [[ $phase != deploy ]]; then
  fail "Unknown remote phase: $phase"
fi

if [[ $domain == system ]]; then
  printf 'Restarting %s via non-interactive sudo launchctl kickstart -k (previous PID %s).\n' "$service" "${old_pid:-none}"
  "$sudo_bin" -n /bin/launchctl kickstart -k "$service"
else
  if [[ -n $old_pid ]]; then
    printf 'Restarting %s gracefully (PID %s).\n' "$service" "$old_pid"
    "$launchctl_bin" kill SIGTERM "$service"
  else
    printf 'Starting %s.\n' "$service"
    "$launchctl_bin" kickstart "$service"
  fi
fi

wait_for_health "$old_pid" "$old"
REMOTE
}

probe_out=$(run_remote_phase probe)

remote_domain=''
remote_service=''
remote_repo=''
remote_root=''
remote_lock=''
remote_bun=''
remote_config=''
remote_port=''
remote_host=''
remote_old_commit=''
remote_old_pid=''
remote_sudo_n=''

while IFS='=' read -r k v; do
  case "$k" in
    domain) remote_domain=$v ;;
    service) remote_service=$v ;;
    repo) remote_repo=$v ;;
    root) remote_root=$v ;;
    lock) remote_lock=$v ;;
    bun) remote_bun=$v ;;
    config) remote_config=$v ;;
    port) remote_port=$v ;;
    host) remote_host=$v ;;
    old_commit) remote_old_commit=$v ;;
    old_pid) remote_old_pid=$v ;;
    sudo_n) remote_sudo_n=$v ;;
  esac
done <<<"$probe_out"

if [[ $remote_domain != system && $remote_domain != gui ]]; then
  echo "Unexpected launchd domain from $ssh_host probe: ${remote_domain:-<empty>}" >&2
  exit 1
fi
if [[ ! $remote_service =~ ^(system|gui/[0-9]+)/[A-Za-z0-9._-]+$ ]]; then
  echo "Unexpected launchd service target from $ssh_host probe: ${remote_service:-<empty>}" >&2
  exit 1
fi

if [[ $remote_domain == system && $remote_sudo_n != yes ]]; then
  if [[ ! -t 0 || ! -t 1 ]]; then
    cat >&2 <<EOF
Deployment target $remote_service runs in the macOS system/ LaunchDaemon domain and requires sudo to restart.
Non-interactive sudo is unavailable and no interactive TTY is attached. Deployment aborted before making any changes on $ssh_host.
Re-run ./ops/deploy-aster.sh from an interactive terminal, or restart manually after updating with:
  ssh -t $ssh_host 'sudo /bin/launchctl kickstart -k $remote_service'
EOF
    exit 1
  fi
fi

if (( dry_run == 1 )); then
  restart_mode='launchctl kill SIGTERM / kickstart (gui domain)'
  if [[ $remote_domain == system ]]; then
    if [[ $remote_sudo_n == yes ]]; then
      restart_mode="sudo -n /bin/launchctl kickstart -k $remote_service"
    else
      restart_mode="ssh -t $ssh_host 'sudo /bin/launchctl kickstart -k $remote_service' (interactive TTY)"
    fi
  fi
  printf 'Dry run OK (no changes made on %s).\n' "$ssh_host"
  printf 'Domain: %s\n' "$remote_domain"
  printf 'Service: %s\n' "$remote_service"
  printf 'Repo: %s\n' "$remote_repo"
  printf 'Current commit: %s\n' "$remote_old_commit"
  printf 'Target commit: %s\n' "$expected"
  printf 'Current PID: %s\n' "${remote_old_pid:-not running}"
  printf 'Bun: %s\n' "$remote_bun"
  printf 'Config: %s\n' "$remote_config"
  printf 'Health endpoint: http://127.0.0.1:%s/healthz (Host: %s)\n' "$remote_port" "$remote_host"
  printf 'Restart strategy: %s\n' "$restart_mode"
  exit 0
fi

if [[ $remote_domain == gui || $remote_sudo_n == yes ]]; then
  run_remote_phase deploy
  exit 0
fi

lock_acquired=0
cleanup_remote_lock() {
  if [[ $lock_acquired -eq 1 && -n $remote_lock ]]; then
    ssh -o BatchMode=yes "$ssh_host" "rmdir -- $(shell_quote "$remote_lock") 2>/dev/null || true" >/dev/null 2>&1 || true
    lock_acquired=0
  fi
}
trap cleanup_remote_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

prepare_out=$(run_remote_phase prepare)
prepare_old_commit=$remote_old_commit
prepare_old_pid=$remote_old_pid
while IFS= read -r line; do
  case "$line" in
    __DEPLOY_META__old_commit=*) prepare_old_commit=${line#__DEPLOY_META__old_commit=} ;;
    __DEPLOY_META__old_pid=*) prepare_old_pid=${line#__DEPLOY_META__old_pid=} ;;
    __DEPLOY_META__lock=*) remote_lock=${line#__DEPLOY_META__lock=} ;;
    __DEPLOY_META__service=*) remote_service=${line#__DEPLOY_META__service=} ;;
    __DEPLOY_META__lock_held=1) lock_acquired=1 ;;
    *) printf '%s\n' "$line" ;;
  esac
done <<<"$prepare_out"

if [[ $lock_acquired -ne 1 ]]; then
  echo "Remote prepare phase did not confirm deployment lock acquisition." >&2
  exit 1
fi
if [[ ! $remote_service =~ ^system/[A-Za-z0-9._-]+$ ]]; then
  echo "Unexpected system service target from prepare phase: $remote_service" >&2
  exit 1
fi

printf 'Restarting %s via interactive sudo (previous PID %s).\n' "$remote_service" "${prepare_old_pid:-none}"
if ! ssh -t -o BatchMode=yes "$ssh_host" "sudo /bin/launchctl kickstart -k $remote_service"; then
  printf 'Interactive sudo restart failed or was cancelled for %s.\n' "$remote_service" >&2
  printf 'Code on %s is already at %s (previous commit: %s).\n' "$ssh_host" "$expected" "$prepare_old_commit" >&2
  printf 'Complete the restart manually with:\n  ssh -t %s '\''sudo /bin/launchctl kickstart -k %s'\''\n' "$ssh_host" "$remote_service" >&2
  exit 1
fi

run_remote_phase verify "$prepare_old_pid" "$prepare_old_commit"
lock_acquired=0
