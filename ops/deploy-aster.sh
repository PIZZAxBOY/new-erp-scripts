#!/bin/bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: ./ops/deploy-aster.sh [--dry-run]

Deploys the pushed origin/main commit to aster, auto-detecting system/ LaunchDaemon
vs legacy gui/<uid>/ LaunchAgent.

Options:
  -n, --dry-run   Read-only preflight probe of target, paths, and sudo/TTY readiness.
  -h, --help      Show this help message.

Environment overrides (fill missing metadata only; conflicts with live metadata fail):
  NEW_ERP_DEPLOY_REPO     Remote Git checkout path
  NEW_ERP_DEPLOY_BUN      Remote bun executable path
  NEW_ERP_DEPLOY_CONFIG   Remote NEW_ERP_HTTP_CONFIG file path
EOF
}

dry_run=0
while (( $# > 0 )); do
  case "$1" in
    -n|--dry-run) dry_run=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'Unknown argument: %s\n' "$1" >&2; usage >&2; exit 2 ;;
  esac
done

cd "$(dirname -- "$0")/.."
[[ -z $(GIT_OPTIONAL_LOCKS=0 git status --porcelain=v1 --untracked-files=normal) ]] || {
  echo 'Local checkout has changes. Commit and push the release first.' >&2
  exit 1
}

expected=$(git rev-parse HEAD)
published=$(GIT_TERMINAL_PROMPT=0 git ls-remote --exit-code origin refs/heads/main)
[[ $published == "$expected"$'\t'refs/heads/main ]] || {
  echo "Local HEAD $expected differs from origin/main. Sync and push before deploying." >&2
  exit 1
}

shell_quote() {
  local q="'"
  printf "'%s'" "${1//$q/$q\\$q$q}"
}

run_remote() {
  local remote_cmd="/usr/bin/python3 -" arg
  for arg in "$@"; do
    remote_cmd+=" $(shell_quote "$arg")"
  done
  ssh -o BatchMode=yes aster "$remote_cmd" <<'REMOTE'
import json, os, plistlib, re, shutil, subprocess, sys, time
from urllib.parse import urlparse

LABEL = "com.aster.new-erp-mcp"
SYSTEM_SERVICE = f"system/{LABEL}"
LAUNCHCTL = os.environ.get("DEPLOY_LAUNCHCTL_BIN") or "/bin/launchctl"
CURL = os.environ.get("DEPLOY_CURL_BIN") or "/usr/bin/curl"
SUDO = os.environ.get("DEPLOY_SUDO_BIN") or "sudo"
LAUNCHDAEMONS_DIR = os.environ.get("DEPLOY_LAUNCHDAEMONS_DIR") or "/Library/LaunchDaemons"
HEALTH_TIMEOUT = int(os.environ.get("DEPLOY_HEALTH_TIMEOUT_SECONDS") or "45")
HOME = os.path.expanduser("~")
os.environ["PATH"] = f"{HOME}/.bun/bin:{HOME}/.local/bin:/opt/homebrew/bin:{os.environ.get('PATH', '')}"
os.environ["GIT_TERMINAL_PROMPT"] = "0"

def fail(msg, code=1):
    sys.stderr.write(f"{msg}\n")
    sys.exit(code)

def sanitize(text):
    for line in (text or "").splitlines():
        s = re.sub(r"\s+", " ", re.sub(r"[^\x20-\x7e]", " ", line)).strip()
        if s:
            return s[:200]
    return "unknown error"

def run_cmd(cmd, cwd=None, ro_git=False, check=False):
    env = {**os.environ, "GIT_OPTIONAL_LOCKS": "0"} if ro_git else os.environ
    proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True)
    if check and proc.returncode != 0:
        fail(f"Command {' '.join(cmd)} failed (exit {proc.returncode}): {sanitize(proc.stderr or proc.stdout)}", proc.returncode)
    return proc

def is_not_found(proc):
    return proc.returncode == 113 or "Could not find service" in f"{proc.stdout}\n{proc.stderr}"

def canon(p):
    return os.path.realpath(p)

def abs_under(base, path):
    return path if os.path.isabs(path) else os.path.join(base, path)

def parse_print(text):
    meta = {"state": "", "pid": "", "workdir": "", "program": "", "config": "", "props": "", "args": []}
    depth, sec = 0, ""
    prefixes = (("state", "state = "), ("pid", "pid = "), ("workdir", "working directory = "), ("program", "program = "), ("props", "properties = "))
    for raw in text.splitlines():
        t = raw.rstrip("\r").strip()
        if depth == 1:
            if t == "arguments = {":
                sec = "args"; depth += 1; continue
            if t == "environment = {":
                sec = "env"; depth += 1; continue
            for k, p in prefixes:
                if t.startswith(p):
                    meta[k] = t[len(p):]; break
        elif depth == 2 and sec:
            if t == "}":
                sec = ""; depth -= 1; continue
            if sec == "args" and t:
                meta["args"].append(t)
            elif sec == "env" and t.startswith("NEW_ERP_HTTP_CONFIG => "):
                meta["config"] = t[len("NEW_ERP_HTTP_CONFIG => "):]
            continue
        if t.endswith("{") and not t.endswith("{}"):
            depth += 1
        elif t == "}":
            depth = max(0, depth - 1)
    return meta

def classify_state(meta):
    s, p = meta["state"], meta["pid"]
    if s == "running" and re.fullmatch(r"[1-9][0-9]*", p):
        return "running", p
    if s in ("not running", "waiting", "suspended") and not p:
        return "confirmed_stopped", ""
    return "query_failed", ""

def query_strict(service, retries=3, prev_commit=""):
    last_proc, last_meta = None, None
    for i in range(retries):
        proc = run_cmd([LAUNCHCTL, "print", service])
        last_proc = proc
        if proc.returncode == 0:
            meta = parse_print(proc.stdout)
            last_meta = meta
            st, pid = classify_state(meta)
            if st != "query_failed":
                return meta, st, pid
        if i + 1 < retries:
            time.sleep(0.2)
    suffix = f"\nPrevious commit: {prev_commit}" if prev_commit else ""
    if last_proc and last_proc.returncode != 0:
        fail(f"launchctl print {service} failed (exit {last_proc.returncode}): {sanitize(last_proc.stderr or last_proc.stdout)}{suffix}")
    fail(f"Cannot determine service state for {service} (state={last_meta['state']!r}, pid={last_meta['pid']!r}).{suffix}")

def extract_bun_entry(args, service):
    if len(args) < 2:
        fail(f"Service arguments for {service} are incomplete.")
    bun_arg, i = args[0], 1
    while i < len(args):
        tok = args[i]
        if tok.startswith("--env-file="):
            i += 1
        elif tok == "--env-file":
            if i + 1 >= len(args):
                fail(f"Malformed --env-file argument in {service}.")
            i += 2
        elif tok == "run":
            if i + 1 >= len(args) or args[i + 1].startswith("-"):
                fail(f"Missing or invalid script entrypoint after 'bun run' in {service}.")
            return bun_arg, args[i + 1]
        elif tok.startswith("-"):
            fail(f"Unsupported Bun flag in {service} arguments: {tok}")
        else:
            return bun_arg, tok
    fail(f"Cannot determine entrypoint script from {service} arguments.")

def parse_endpoint(cfg):
    try:
        with open(cfg, "r", encoding="utf-8") as f:
            data = json.load(f)
        port, url = data.get("port"), data.get("publicUrl")
        if type(port) is not int or not (1 <= port <= 65535) or not isinstance(url, str):
            raise ValueError()
        u = urlparse(url)
        if u.scheme not in ("http", "https") or not u.hostname:
            raise ValueError()
        default_p = 443 if u.scheme == "https" else 80
        host = f"[{u.hostname}]" if ":" in u.hostname else u.hostname
        if u.port is not None and u.port != default_p:
            host = f"{host}:{u.port}"
        return port, host
    except Exception:
        fail(f"Failed to parse valid port and publicUrl from {cfg}.")

def assert_no_system_drift(sys_plist, locked_service):
    proc = run_cmd([LAUNCHCTL, "print", SYSTEM_SERVICE])
    if proc.returncode == 0 or os.path.isfile(sys_plist):
        fail(f"Target domain drifted: {SYSTEM_SERVICE} appeared while locked to {locked_service}.")
    if not is_not_found(proc):
        fail(f"launchctl print {SYSTEM_SERVICE} failed while verifying lock (exit {proc.returncode}): {sanitize(proc.stderr or proc.stdout)}")

def merge_meta(name, first, second):
    if first and second and canon(first) != canon(second):
        fail(f"Conflicting {name} ({first} != {second}).")
    return first or second

def pick_path(label, ov, live, fallback, kind):
    checks = {
        "dir": os.path.isdir,
        "exec": lambda p: os.path.isfile(p) and os.access(p, os.X_OK),
        "read": lambda p: os.path.isfile(p) and os.access(p, os.R_OK),
    }
    ok = checks[kind]
    if ov:
        if not ok(ov):
            fail(f"{label} is not accessible: {ov}")
        if live and canon(live) != canon(ov):
            fail(f"{label} ({canon(ov)}) conflicts with live service metadata ({live}).")
    val = ov or live or fallback
    if not val or not ok(val):
        fail(f"Cannot resolve valid {label}: {val or '<empty>'}")
    return canon(val)

def assert_live_meta_matches(meta, locked):
    s, repo, entry, bun, cfg = locked["service"], locked["repo"], locked["entry"], locked["bun"], locked["config"]
    for label, val, expected in (("working directory", meta["workdir"], repo), ("program", meta["program"], bun), ("config", meta["config"], cfg)):
        if val and canon(val) != expected:
            fail(f"Service {s} {label} drifted ({val} != {expected}).")
    if meta["args"]:
        cb, ce = extract_bun_entry(meta["args"], s)
        if canon(cb) != bun:
            fail(f"Service {s} argv[0] drifted ({cb} != {bun}).")
        if canon(abs_under(meta["workdir"] or repo, ce)) != entry:
            fail(f"Service {s} entrypoint drifted ({ce} != {entry}).")

def resolve_target(phase, overrides, locked):
    uid = os.getuid()
    sys_plist = os.path.join(LAUNCHDAEMONS_DIR, f"{LABEL}.plist")
    gui_service = f"gui/{uid}/{LABEL}"
    gui_plist = os.path.join(HOME, "Library", "LaunchAgents", f"{LABEL}.plist")

    if phase == "probe":
        proc = run_cmd([LAUNCHCTL, "print", SYSTEM_SERVICE])
        if proc.returncode == 0:
            service, plist = SYSTEM_SERVICE, sys_plist
            meta = parse_print(proc.stdout)
            svc_state, svc_pid = classify_state(meta)
            if svc_state == "query_failed":
                fail(f"Cannot determine service state for {service} (state={meta['state']!r}, pid={meta['pid']!r}).")
            if os.path.isfile(gui_plist):
                sys.stderr.write(f"Warning: legacy LaunchAgent plist still exists at {gui_plist}; using {service}.\n")
        else:
            if not is_not_found(proc):
                fail(f"launchctl print {SYSTEM_SERVICE} failed (exit {proc.returncode}): {sanitize(proc.stderr or proc.stdout)}")
            if os.path.isfile(sys_plist):
                fail(f"LaunchDaemon plist exists at {sys_plist}, but {SYSTEM_SERVICE} is not loaded in launchd. Bootstrap it first with: sudo /bin/launchctl bootstrap system {sys_plist}")
            service, plist = gui_service, gui_plist
            gproc = run_cmd([LAUNCHCTL, "print", gui_service])
            if gproc.returncode != 0:
                if is_not_found(gproc):
                    fail(f"Service {LABEL} was not found in system/ or gui/{uid}/ domain.")
                fail(f"launchctl print {gui_service} failed (exit {gproc.returncode}): {sanitize(gproc.stderr or gproc.stdout)}")
            meta = parse_print(gproc.stdout)
            svc_state, svc_pid = classify_state(meta)
            if svc_state == "query_failed":
                fail(f"Cannot determine service state for {service} (state={meta['state']!r}, pid={meta['pid']!r}).")
    else:
        if uid != locked["uid"]:
            fail(f"Remote UID changed from {locked['uid']} to {uid}.")
        service = locked["service"]
        plist = sys_plist if service.startswith("system/") else gui_plist
        if service.startswith("gui/"):
            assert_no_system_drift(sys_plist, service)
        meta, svc_state, svc_pid = query_strict(service)

    pdata = None
    if os.path.isfile(plist) and os.access(plist, os.R_OK):
        try:
            with open(plist, "rb") as f:
                loaded = plistlib.load(f)
            pdata = loaded if isinstance(loaded, dict) else None
        except Exception as exc:
            fail(f"Failed to parse readable plist {plist}: {sanitize(str(exc))}")

    p_wd = str(pdata.get("WorkingDirectory") or "") if pdata else ""
    p_args = [str(x) for x in pdata.get("ProgramArguments", [])] if pdata and isinstance(pdata.get("ProgramArguments"), list) else []
    p_cfg = str((pdata.get("EnvironmentVariables") or {}).get("NEW_ERP_HTTP_CONFIG") or "") if pdata and isinstance(pdata.get("EnvironmentVariables"), dict) else ""

    live_wd = merge_meta("WorkingDirectory", meta["workdir"], p_wd)
    live_arg_bun, live_entry = extract_bun_entry(meta["args"], service) if meta["args"] else ("", "")
    if p_args:
        pb, pe = extract_bun_entry(p_args, service)
        live_arg_bun = merge_meta("argv[0]", live_arg_bun, pb)
        if live_entry:
            merge_meta("entrypoint", abs_under(live_wd or HOME, live_entry), abs_under(p_wd or live_wd or HOME, pe))
        live_entry = live_entry or pe
    live_bun = merge_meta("program/argv[0]", meta["program"], live_arg_bun)
    live_cfg = merge_meta("NEW_ERP_HTTP_CONFIG", meta["config"], p_cfg)

    repo = pick_path("NEW_ERP_DEPLOY_REPO", overrides["repo"], live_wd, os.path.join(HOME, "apps", "new-erp-mcp", "repo"), "dir")
    root = os.path.dirname(repo) if os.path.basename(repo) == "repo" else canon(os.path.join(HOME, "apps", "new-erp-mcp"))

    top = run_cmd(["git", "rev-parse", "--show-toplevel"], cwd=repo, ro_git=True)
    br = run_cmd(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], cwd=repo, ro_git=True)
    if top.returncode != 0 or canon(top.stdout.strip()) != repo or br.stdout.strip() != "main":
        fail(f"Expected a Git checkout of main at {repo}.")

    entry = os.path.join(repo, "scripts", "mcp-http.js")
    if not os.path.isfile(entry):
        fail(f"Expected entrypoint file does not exist: {entry}")
    if live_entry and canon(abs_under(live_wd or repo, live_entry)) != entry:
        fail(f"Service {service} entrypoint ({live_entry}) conflicts with target checkout ({entry}).")

    if service.startswith("gui/"):
        if (pdata is not None and pdata.get("KeepAlive") is not True) or (pdata is None and "keepalive" not in meta["props"]):
            fail(f"LaunchAgent {service} must have KeepAlive enabled.")

    bun = pick_path("NEW_ERP_DEPLOY_BUN", overrides["bun"], live_bun, shutil.which("bun") or "", "exec")
    if os.path.basename(bun) != "bun":
        fail(f"Unsupported launcher binary for {service} (expected bun): {bun}")

    config = pick_path("NEW_ERP_DEPLOY_CONFIG", overrides["config"], live_cfg, os.path.join(root, "private", "server.json"), "read")
    port, host = parse_endpoint(config)
    snap = {"service": service, "uid": uid, "repo": repo, "entry": entry, "bun": bun, "config": config, "port": port, "host": host, "lock": os.path.join(root, ".deploy.lock")}
    if phase != "probe" and snap != locked:
        fail("Target metadata drifted from preflight snapshot; aborting deployment.")
    return snap, svc_state, svc_pid

def check_sudo_noninteractive(service):
    cmd = f"/bin/launchctl kickstart -k {service}"
    proc = run_cmd([SUDO, "-n", "-ll", "/bin/launchctl", "kickstart", "-k", service])
    if proc.returncode != 0:
        return "no"
    lines = [r.rstrip("\r").strip() for r in proc.stdout.splitlines()]
    has_cmd = any(t == cmd for t in lines)
    has_nopasswd = any(t.startswith("Options:") and re.search(r"(?:^|[\s,])!authenticate(?:[\s,]|$)", t) for t in lines)
    return "yes" if (has_cmd and has_nopasswd) else "no"

def acquire_lock(lock_dir, token):
    try:
        os.mkdir(lock_dir)
    except OSError:
        fail(f"Cannot acquire deployment lock {lock_dir}. Check for an active deployment.")
    with open(os.path.join(lock_dir, "owner"), "w", encoding="utf-8") as f:
        f.write(f"{token}\n")

def release_lock(lock_dir, token):
    owner_file = os.path.join(lock_dir, "owner")
    try:
        with open(owner_file, "r", encoding="utf-8") as f:
            owner = f.read().strip()
        if owner == token:
            os.remove(owner_file)
            os.rmdir(lock_dir)
    except OSError:
        pass

def wait_for_health(locked, old_state, old_pid, old_commit):
    service, repo, port, host = locked["service"], locked["repo"], locked["port"], locked["host"]
    root, sys_plist = os.path.dirname(locked["lock"]), os.path.join(LAUNCHDAEMONS_DIR, f"{LABEL}.plist")
    deadline = time.monotonic() + HEALTH_TIMEOUT
    while time.monotonic() < deadline:
        if service.startswith("gui/"):
            assert_no_system_drift(sys_plist, service)
        proc = run_cmd([LAUNCHCTL, "print", service])
        if proc.returncode == 0:
            meta = parse_print(proc.stdout)
            state, pid = classify_state(meta)
            if state == "running" and (old_state != "running" or pid != old_pid):
                assert_live_meta_matches(meta, locked)
                health = run_cmd([CURL, "--noproxy", "*", "--max-time", "2", "-fsS", "-H", f"Host: {host}", "-w", "\n%{http_code}", f"http://127.0.0.1:{port}/healthz"])
                if health.returncode == 0 and health.stdout == '{"ok":true}\n200':
                    sys.stdout.write(f'Service PID: {pid}\nGET /healthz: HTTP 200 {{"ok":true}}\n')
                    sys.stdout.write(run_cmd(["git", "status", "--short", "--branch"], cwd=repo, ro_git=True).stdout)
                    return
        time.sleep(1)
    fail(f"Health check timed out for {service}. Check {root}/logs and roll back to {old_commit} if needed.")

def main():
    phase, expected, ov_repo, ov_bun, ov_cfg, lock_token, locked_json = sys.argv[1:8]
    old_state_arg, old_pid_arg, old_commit_arg = (sys.argv[8:11] + ["", "", ""])[:3]
    overrides = {"repo": ov_repo, "bun": ov_bun, "config": ov_cfg}
    locked = json.loads(locked_json) if locked_json else None

    if phase == "unlock":
        if locked and locked.get("lock") and lock_token:
            release_lock(locked["lock"], lock_token)
        return

    if phase == "probe":
        snap, svc_state, svc_pid = resolve_target("probe", overrides, None)
        st = run_cmd(["git", "status", "--porcelain=v1", "--untracked-files=normal"], cwd=snap["repo"], ro_git=True, check=True)
        if st.stdout.strip():
            sys.stderr.write(st.stdout)
            fail("Production checkout has changes. Deployment stopped.")
        old_commit = run_cmd(["git", "rev-parse", "HEAD"], cwd=snap["repo"], ro_git=True, check=True).stdout.strip()
        sudo_n = check_sudo_noninteractive(snap["service"]) if snap["service"].startswith("system/") else "na"
        sys.stdout.write(
            f"service={snap['service']}\nold_commit={old_commit}\nold_state={svc_state}\n"
            f"old_pid={svc_pid}\nsudo_n={sudo_n}\nlocked={json.dumps(snap, separators=(',', ':'))}\n"
        )
        return

    if phase == "verify":
        try:
            if os.getuid() != locked["uid"]:
                fail(f"Remote UID changed from {locked['uid']} to {os.getuid()}.")
            wait_for_health(locked, old_state_arg, old_pid_arg, old_commit_arg)
        finally:
            release_lock(locked["lock"], lock_token)
        return

    if phase not in ("deploy", "prepare"):
        fail(f"Unknown remote phase: {phase}")

    acquire_lock(locked["lock"], lock_token)
    keep_lock, out = False, (sys.stderr if phase == "prepare" else sys.stdout)
    try:
        snap, _, _ = resolve_target(phase, overrides, locked)
        repo, bun, service = snap["repo"], snap["bun"], snap["service"]
        st = run_cmd(["git", "status", "--porcelain=v1", "--untracked-files=normal"], cwd=repo, check=True)
        if st.stdout.strip():
            sys.stderr.write(st.stdout)
            fail("Production checkout has changes. Deployment stopped.")

        old = run_cmd(["git", "rev-parse", "HEAD"], cwd=repo, check=True).stdout.strip()
        run_cmd(["git", "fetch", "--no-tags", "origin", "refs/heads/main"], cwd=repo, check=True)
        target = run_cmd(["git", "rev-parse", "FETCH_HEAD"], cwd=repo, check=True).stdout.strip()
        if target != expected:
            fail(f"aster fetched {target}, expected {expected}. Recheck local origin/main and retry.")
        if run_cmd(["git", "merge-base", "--is-ancestor", old, target], cwd=repo).returncode != 0:
            fail(f"Cannot fast-forward production from {old} to {target}. Deployment stopped.")

        run_cmd(["git", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", target], cwd=repo, check=True)
        head = run_cmd(["git", "rev-parse", "HEAD"], cwd=repo, check=True).stdout.strip()
        out.write(f"Previous commit: {old}\nDeployed checkout: {head}\n")
        out.flush()

        inputs = run_cmd(["git", "rev-parse", "HEAD:package.json", "HEAD:bun.lock"], cwd=repo, check=True).stdout.strip()
        stamp = os.path.join(repo, "node_modules", ".deploy-inputs")
        stamp_cur = open(stamp, "r", encoding="utf-8").read().strip() if os.path.isfile(stamp) else ""
        if stamp_cur == inputs:
            out.write("Production dependencies are current.\n"); out.flush()
        else:
            inst = subprocess.run([bun, "install", "--production", "--frozen-lockfile"], cwd=repo, stdout=out, stderr=sys.stderr)
            if inst.returncode != 0:
                fail(f"Dependency install failed (exit {inst.returncode}) after updating checkout from {old} to {target}.\nPrevious commit: {old}\nRoll back with: git -C {repo} reset --keep {old}", inst.returncode)
            os.makedirs(os.path.dirname(stamp), exist_ok=True)
            with open(stamp, "w", encoding="utf-8") as f:
                f.write(f"{inputs}\n")

        _, pre_state, pre_pid = query_strict(service, prev_commit=old)
        if phase == "prepare":
            sys.stdout.write(f"old_commit={old}\nold_state={pre_state}\nold_pid={pre_pid}\n")
            keep_lock = True
            return

        if service.startswith("system/"):
            sys.stdout.write(f"Restarting {service} via non-interactive sudo launchctl kickstart -k (state={pre_state}, PID={pre_pid or 'none'}).\n"); sys.stdout.flush()
            res = subprocess.run([SUDO, "-n", "/bin/launchctl", "kickstart", "-k", service])
            if res.returncode != 0:
                fail(f"Non-interactive sudo restart failed (exit {res.returncode}) for {service}.\nPrevious commit: {old}\nDeployed checkout: {target}\nComplete restart manually with:\n  ssh -t aster 'sudo /bin/launchctl kickstart -k {service}'", res.returncode)
        elif pre_state == "running":
            sys.stdout.write(f"Restarting {service} gracefully (PID {pre_pid}).\n"); sys.stdout.flush()
            r = run_cmd([LAUNCHCTL, "kill", "SIGTERM", service])
            if r.returncode != 0:
                fail(f"launchctl kill SIGTERM {service} failed (exit {r.returncode}): {sanitize(r.stderr or r.stdout)}\nPrevious commit: {old}", r.returncode)
        else:
            sys.stdout.write(f"Starting {service} (confirmed stopped).\n"); sys.stdout.flush()
            r = run_cmd([LAUNCHCTL, "kickstart", service])
            if r.returncode != 0:
                fail(f"launchctl kickstart {service} failed (exit {r.returncode}): {sanitize(r.stderr or r.stdout)}\nPrevious commit: {old}", r.returncode)

        wait_for_health(locked, pre_state, pre_pid, old)
    finally:
        if not keep_lock:
            release_lock(locked["lock"], lock_token)

main()
REMOTE
}

ov_repo=${NEW_ERP_DEPLOY_REPO:-}
ov_bun=${NEW_ERP_DEPLOY_BUN:-}
ov_cfg=${NEW_ERP_DEPLOY_CONFIG:-}

probe_out=$(run_remote probe "$expected" "$ov_repo" "$ov_bun" "$ov_cfg" "" "")
remote_service='' remote_old_commit='' remote_old_state='' remote_old_pid='' remote_sudo_n='' locked_json=''
while IFS='=' read -r k v; do
  case "$k" in
    service) remote_service=$v ;;
    old_commit) remote_old_commit=$v ;;
    old_state) remote_old_state=$v ;;
    old_pid) remote_old_pid=$v ;;
    sudo_n) remote_sudo_n=$v ;;
    locked) locked_json=$v ;;
  esac
done <<<"$probe_out"

[[ $remote_service =~ ^(system|gui/[0-9]+)/com\.aster\.new-erp-mcp$ && -n $locked_json ]] || { echo 'Unexpected probe metadata from aster.' >&2; exit 1; }
[[ $remote_old_state == running || $remote_old_state == confirmed_stopped ]] || { echo "Unexpected service state from aster probe: ${remote_old_state:-<empty>}" >&2; exit 1; }

remote_domain=gui
[[ $remote_service == system/* ]] && remote_domain=system

if [[ $remote_domain == system && $remote_sudo_n != yes && ( ! -t 0 || ! -t 1 ) ]]; then
  cat >&2 <<EOF
Deployment target $remote_service runs in the macOS system/ LaunchDaemon domain and requires sudo to restart.
Non-interactive passwordless sudo for '/bin/launchctl kickstart -k $remote_service' is not confirmed and no interactive TTY is attached.
Deployment aborted before making any changes on aster.
Re-run ./ops/deploy-aster.sh from an interactive terminal, or restart manually after updating with:
  ssh -t aster 'sudo /bin/launchctl kickstart -k $remote_service'
EOF
  exit 1
fi

if (( dry_run == 1 )); then
  restart_mode='launchctl kill SIGTERM / kickstart (gui domain)'
  if [[ $remote_domain == system ]]; then
    [[ $remote_sudo_n == yes ]] && restart_mode="sudo -n /bin/launchctl kickstart -k $remote_service" || restart_mode="ssh -t aster 'sudo /bin/launchctl kickstart -k $remote_service' (interactive TTY)"
  fi
  printf 'Dry run OK (read-only; no changes made on aster).\nDomain: %s\nService: %s\nCurrent commit: %s\nTarget commit: %s\nCurrent state: %s (PID: %s)\nTarget: %s\nRestart strategy: %s\n' \
    "$remote_domain" "$remote_service" "$remote_old_commit" "$expected" "$remote_old_state" "${remote_old_pid:-none}" "$locked_json" "$restart_mode"
  exit 0
fi

lock_token="deploy-$(date +%s)-$$-${RANDOM}-${RANDOM}"
if [[ $remote_domain == gui || $remote_sudo_n == yes ]]; then
  run_remote deploy "$expected" "$ov_repo" "$ov_bun" "$ov_cfg" "$lock_token" "$locked_json"
  exit 0
fi

need_remote_unlock=1
cleanup_remote_lock() {
  if [[ $need_remote_unlock -eq 1 ]]; then
    run_remote unlock "$expected" "" "" "" "$lock_token" "$locked_json" >/dev/null 2>&1 || \
      printf 'Warning: could not verify remote lock cleanup (owner token %s).\n' "$lock_token" >&2
    need_remote_unlock=0
  fi
}
trap cleanup_remote_lock EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

prepare_rc=0
prepare_out=$(run_remote prepare "$expected" "$ov_repo" "$ov_bun" "$ov_cfg" "$lock_token" "$locked_json") || prepare_rc=$?
[[ $prepare_rc -eq 0 ]] || exit "$prepare_rc"

prep_old_commit='' prep_old_state='' prep_old_pid=''
while IFS='=' read -r k v; do
  case "$k" in
    old_commit) prep_old_commit=$v ;;
    old_state) prep_old_state=$v ;;
    old_pid) prep_old_pid=$v ;;
  esac
done <<<"$prepare_out"

if [[ -z $prep_old_commit || ( $prep_old_state != running && $prep_old_state != confirmed_stopped ) ]]; then
  printf 'Remote prepare response was incomplete; verify checkout and lock owner %s on aster.\n' "$lock_token" >&2
  exit 1
fi

printf 'Restarting %s via interactive sudo (state=%s, PID=%s).\n' "$remote_service" "$prep_old_state" "${prep_old_pid:-none}"
if ! ssh -t -o BatchMode=yes aster "sudo /bin/launchctl kickstart -k $remote_service"; then
  printf 'Interactive sudo restart failed or was cancelled for %s.\nCode on aster is already at %s (Previous commit: %s).\nComplete the restart manually with:\n  ssh -t aster '\''sudo /bin/launchctl kickstart -k %s'\''\n' \
    "$remote_service" "$expected" "$prep_old_commit" "$remote_service" >&2
  exit 1
fi

run_remote verify "$expected" "$ov_repo" "$ov_bun" "$ov_cfg" "$lock_token" "$locked_json" "$prep_old_state" "$prep_old_pid" "$prep_old_commit"
need_remote_unlock=0
