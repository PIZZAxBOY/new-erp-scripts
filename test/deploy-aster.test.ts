import { afterEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const WORKSPACE_ROOT = path.resolve(import.meta.dir, '..');
const DEPLOY_SCRIPT_SRC = path.join(WORKSPACE_ROOT, 'ops/deploy-aster.sh');

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      // Restore permissions on any 0000 mock plist files before cleanup.
      const walk = (current: string) => {
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            fs.chmodSync(full, 0o755);
            walk(full);
          } else {
            try { fs.chmodSync(full, 0o644); } catch {}
          }
        }
      };
      walk(dir);
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function git(args: string[], cwd: string): string {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function writeExec(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

interface HarnessOptions {
  domain: 'system' | 'gui';
  systemLoaded?: boolean;
  systemPlistExists?: boolean;
  systemPlistUnreadable?: boolean;
  guiPlistExists?: boolean;
  guiKeepAlive?: boolean;
  omitPrintWorkdirAndEnv?: boolean;
  initialPid?: string;
  sudoNonInteractive?: boolean;
  interactiveSudoExitCode?: number;
  customRemoteRepoRel?: string;
  port?: number;
  publicHost?: string;
}

interface Harness {
  root: string;
  localRepo: string;
  remoteHome: string;
  remoteRepo: string;
  remoteAppRoot: string;
  remoteLock: string;
  commit1: string;
  commit2: string;
  sshLogFile: string;
  launchctlLogFile: string;
  sudoLogFile: string;
  pidFile: string;
  env: NodeJS.ProcessEnv;
}

function createHarness(options: HarnessOptions): Harness {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-aster-test-')));
  tempDirs.push(root);

  const originRepo = path.join(root, 'origin.git');
  const localRepo = path.join(root, 'local-repo');
  const remoteHome = path.join(root, 'remote-home');
  const remoteAppRoot = path.join(remoteHome, 'apps', 'new-erp-mcp');
  const remoteRepo = options.customRemoteRepoRel
    ? path.join(remoteHome, options.customRemoteRepoRel)
    : path.join(remoteAppRoot, 'repo');
  const remoteLock = path.join(
    path.basename(remoteRepo) === 'repo' ? path.dirname(remoteRepo) : remoteAppRoot,
    '.deploy.lock',
  );
  const remotePrivate = path.join(remoteAppRoot, 'private');
  const remoteLogs = path.join(remoteAppRoot, 'logs');
  const launchDaemonsDir = path.join(root, 'LaunchDaemons');
  const launchAgentsDir = path.join(remoteHome, 'Library', 'LaunchAgents');
  const fakeLocalBin = path.join(root, 'local-bin');
  const fakeRemoteBin = path.join(root, 'remote-bin');
  const stateDir = path.join(root, 'state');

  for (const dir of [
    originRepo,
    localRepo,
    remotePrivate,
    remoteLogs,
    launchDaemonsDir,
    launchAgentsDir,
    fakeLocalBin,
    fakeRemoteBin,
    stateDir,
    path.dirname(remoteRepo),
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  git(['init', '--bare', '-b', 'main'], originRepo);
  git(['clone', originRepo, localRepo], root);
  git(['checkout', '-b', 'main'], localRepo);

  fs.mkdirSync(path.join(localRepo, 'ops'), { recursive: true });
  fs.mkdirSync(path.join(localRepo, 'scripts'), { recursive: true });
  fs.copyFileSync(DEPLOY_SCRIPT_SRC, path.join(localRepo, 'ops', 'deploy-aster.sh'));
  fs.chmodSync(path.join(localRepo, 'ops', 'deploy-aster.sh'), 0o755);
  fs.writeFileSync(path.join(localRepo, '.gitignore'), 'node_modules/\n');
  fs.writeFileSync(path.join(localRepo, 'package.json'), '{"name":"test-app","version":"0.1.0"}\n');
  fs.writeFileSync(path.join(localRepo, 'bun.lock'), '{}\n');
  fs.writeFileSync(path.join(localRepo, 'scripts', 'mcp-http.js'), 'export const v = 1;\n');

  git(['add', '.'], localRepo);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], localRepo);
  git(['push', '-u', 'origin', 'main'], localRepo);
  const commit1 = git(['rev-parse', 'HEAD'], localRepo);

  git(['clone', originRepo, remoteRepo], root);
  const inputs = git(['rev-parse', 'HEAD:package.json', 'HEAD:bun.lock'], remoteRepo);
  fs.mkdirSync(path.join(remoteRepo, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(remoteRepo, 'node_modules', '.deploy-inputs'), `${inputs}\n`);

  fs.writeFileSync(path.join(localRepo, 'scripts', 'mcp-http.js'), 'export const v = 2;\n');
  git(['add', 'scripts/mcp-http.js'], localRepo);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'update'], localRepo);
  git(['push', 'origin', 'main'], localRepo);
  const commit2 = git(['rev-parse', 'HEAD'], localRepo);

  const port = options.port ?? 18443;
  const publicHost = options.publicHost ?? 'mcp.example.com';
  const configPath = path.join(remotePrivate, 'server.json');
  fs.writeFileSync(
    configPath,
    JSON.stringify({ port, publicUrl: `https://${publicHost}/mcp` }),
    { mode: 0o600 },
  );

  // Wrapper bun executable inside remote-bin that delegates `-e` to real bun.
  const remoteBun = path.join(fakeRemoteBin, 'bun');
  writeExec(
    remoteBun,
    `#!/bin/bash
exec ${JSON.stringify(process.execPath)} "$@"
`,
  );

  const label = 'com.aster.new-erp-mcp';
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : '501';
  const systemPlist = path.join(launchDaemonsDir, `${label}.plist`);
  const guiPlist = path.join(launchAgentsDir, `${label}.plist`);

  if (options.systemPlistExists ?? options.domain === 'system') {
    fs.writeFileSync(systemPlist, '<plist>root-only</plist>\n');
    if (options.systemPlistUnreadable !== false) {
      fs.chmodSync(systemPlist, 0o000);
    }
  }

  if (options.guiPlistExists ?? options.domain === 'gui') {
    fs.writeFileSync(
      guiPlist,
      JSON.stringify({
        WorkingDirectory: remoteRepo,
        KeepAlive: options.guiKeepAlive ?? true,
        ProgramArguments: [
          remoteBun,
          `--env-file=${path.join(remotePrivate, 'order-review.env')}`,
          path.join(remoteRepo, 'scripts', 'mcp-http.js'),
        ],
        EnvironmentVariables: {
          NEW_ERP_HTTP_CONFIG: configPath,
        },
      }),
    );
  }

  const pidFile = path.join(stateDir, 'pid');
  const nextPidFile = path.join(stateDir, 'next-pid');
  fs.writeFileSync(pidFile, options.initialPid ?? '69361');
  fs.writeFileSync(nextPidFile, '70420');

  const sshLogFile = path.join(stateDir, 'ssh.log');
  const launchctlLogFile = path.join(stateDir, 'launchctl.log');
  const sudoLogFile = path.join(stateDir, 'sudo.log');

  // Fake PlistBuddy (reads JSON mock plist so it works on both macOS and Ubuntu CI)
  const fakePlistBuddy = path.join(fakeRemoteBin, 'PlistBuddy');
  writeExec(
    fakePlistBuddy,
    `#!/bin/bash
set -euo pipefail
# PlistBuddy -c "Print :<key>" <file>
cmd=$2
file=$3
if [[ ! -r $file ]]; then
  echo "File Doesn't Exist, Will Create: $file" >&2
  exit 1
fi
exec ${JSON.stringify(process.execPath)} -e '
  const fs = require("node:fs");
  const cmd = process.argv[1];
  const file = process.argv[2];
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const m = /^Print :(.+)$/.exec(cmd);
  if (!m) process.exit(1);
  const parts = m[1].split(":");
  let cur = data;
  for (const part of parts) {
    if (cur == null) process.exit(1);
    cur = Array.isArray(cur) ? cur[Number(part)] : cur[part];
  }
  if (cur === undefined) process.exit(1);
  if (Array.isArray(cur)) {
    process.stdout.write("Array {\\n" + cur.map((x) => "    " + x).join("\\n") + "\\n}\\n");
  } else {
    process.stdout.write(String(cur) + "\\n");
  }
' "$cmd" "$file"
`,
  );

  // Fake launchctl
  const fakeLaunchctl = path.join(fakeRemoteBin, 'launchctl');
  const systemLoaded = options.systemLoaded ?? options.domain === 'system';
  const guiLoaded = options.domain === 'gui';
  const omitMeta = options.omitPrintWorkdirAndEnv === true;
  writeExec(
    fakeLaunchctl,
    `#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> ${JSON.stringify(launchctlLogFile)}
sub=$1
target=\${2:-}
if [[ $sub == print ]]; then
  pid=$(cat ${JSON.stringify(pidFile)})
  if [[ $target == "system/${label}" ]]; then
    if [[ ${systemLoaded ? '1' : '0'} -ne 1 ]]; then
      echo "Could not find service" >&2
      exit 113
    fi
    printf 'system/${label} = {\n'
    printf '\tactive count = 1\n'
    printf '\tpath = %s\n' ${JSON.stringify(systemPlist)}
    printf '\ttype = LaunchDaemon\n'
    printf '\tstate = %s\n' "\${pid:+running}"
    if [[ ${omitMeta ? '1' : '0'} -ne 1 ]]; then
      printf '\tprogram = %s\n' ${JSON.stringify(remoteBun)}
      printf '\targuments = {\n'
      printf '\t\t%s\n' ${JSON.stringify(remoteBun)}
      printf '\t\t--env-file=%s\n' ${JSON.stringify(path.join(remotePrivate, 'order-review.env'))}
      printf '\t\t%s\n' ${JSON.stringify(path.join(remoteRepo, 'scripts', 'mcp-http.js'))}
      printf '\t}\n'
      printf '\tworking directory = %s\n' ${JSON.stringify(remoteRepo)}
      printf '\tdefault environment = {\n'
      printf '\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin\n'
      printf '\t}\n'
      printf '\tenvironment = {\n'
      printf '\t\tOSLogRateLimit => 64\n'
      printf '\t\tNEW_ERP_HTTP_CONFIG => %s\n' ${JSON.stringify(configPath)}
      printf '\t\tHOME => %s\n' ${JSON.stringify(remoteHome)}
      printf '\t}\n'
    fi
    if [[ -n $pid ]]; then
      printf '\tpid = %s\n' "$pid"
    fi
    printf '\tinitialized = 1\r\n'
    printf '\tresource coalition = {\n'
    printf '\t\tpid = 999999\n'
    printf '\t}\n'
    printf '\tproperties = keepalive | runatload | inferred program\n'
    printf '}\n'
    exit 0
  elif [[ $target == "gui/${uid}/${label}" ]]; then
    if [[ ${guiLoaded ? '1' : '0'} -ne 1 ]]; then
      echo "Could not find service" >&2
      exit 113
    fi
    printf 'gui/${uid}/${label} = {\n'
    printf '\tpath = %s\n' ${JSON.stringify(guiPlist)}
    printf '\ttype = LaunchAgent\n'
    printf '\tprogram = %s\n' ${JSON.stringify(remoteBun)}
    printf '\targuments = {\n'
    printf '\t\t%s\n' ${JSON.stringify(remoteBun)}
    printf '\t\t--env-file=%s\n' ${JSON.stringify(path.join(remotePrivate, 'order-review.env'))}
    printf '\t\t%s\n' ${JSON.stringify(path.join(remoteRepo, 'scripts', 'mcp-http.js'))}
    printf '\t}\n'
    printf '\tworking directory = %s\n' ${JSON.stringify(remoteRepo)}
    printf '\tenvironment = {\n'
    printf '\t\tNEW_ERP_HTTP_CONFIG => %s\n' ${JSON.stringify(configPath)}
    printf '\t}\n'
    if [[ -n $pid ]]; then
      printf '\tpid = %s\n' "$pid"
    fi
    printf '\tproperties = %s\n' ${JSON.stringify((options.guiKeepAlive ?? true) ? 'keepalive | runatload' : 'runatload')}
    printf '}\n'
    exit 0
  fi
  exit 113
fi
if [[ $sub == kill || $sub == kickstart ]]; then
  next_pid=$(cat ${JSON.stringify(nextPidFile)})
  printf '%s' "$next_pid" > ${JSON.stringify(pidFile)}
  exit 0
fi
exit 1
`,
  );

  // Fake sudo
  const fakeSudo = path.join(fakeRemoteBin, 'sudo');
  const sudoN = options.sudoNonInteractive === true;
  writeExec(
    fakeSudo,
    `#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> ${JSON.stringify(sudoLogFile)}
if [[ \${1:-} == -n ]]; then
  if [[ ${sudoN ? '1' : '0'} -ne 1 ]]; then
    echo "sudo: a password is required" >&2
    exit 1
  fi
  shift
  if [[ \${1:-} == -l || \${1:-} == true ]]; then
    exit 0
  fi
  if [[ \${1:-} == /bin/launchctl ]]; then
    shift
    exec ${JSON.stringify(fakeLaunchctl)} "$@"
  fi
  exit 0
fi
exit 1
`,
  );

  // Fake curl for /healthz
  const fakeCurl = path.join(fakeRemoteBin, 'curl');
  writeExec(
    fakeCurl,
    `#!/bin/bash
set -euo pipefail
expected_host=${JSON.stringify(`Host: ${publicHost}`)}
expected_url=${JSON.stringify(`http://127.0.0.1:${port}/healthz`)}
seen_host=0
seen_url=0
for arg in "$@"; do
  [[ $arg == "$expected_host" ]] && seen_host=1
  [[ $arg == "$expected_url" ]] && seen_url=1
done
if [[ $seen_host -eq 1 && $seen_url -eq 1 ]]; then
  printf '{"ok":true}\n200'
  exit 0
fi
exit 22
`,
  );

  // Fake ssh in local-bin
  const fakeSsh = path.join(fakeLocalBin, 'ssh');
  const interactiveExit = options.interactiveSudoExitCode ?? 0;
  writeExec(
    fakeSsh,
    `#!/bin/bash
set -euo pipefail
has_t=0
args=("$@")
printf 'SSH_CALL: %s\n' "$*" >> ${JSON.stringify(sshLogFile)}
while (( $# > 0 )); do
  case "$1" in
    -t) has_t=1; shift ;;
    -o) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host=$1
shift
cmd=$1
export HOME=${JSON.stringify(remoteHome)}
export DEPLOY_LAUNCHCTL_BIN=${JSON.stringify(fakeLaunchctl)}
export DEPLOY_CURL_BIN=${JSON.stringify(fakeCurl)}
export DEPLOY_PLIST_BUDDY_BIN=${JSON.stringify(fakePlistBuddy)}
export DEPLOY_SUDO_BIN=${JSON.stringify(fakeSudo)}
export DEPLOY_LAUNCHDAEMONS_DIR=${JSON.stringify(launchDaemonsDir)}
export DEPLOY_HEALTH_TIMEOUT_SECONDS=3
export PATH="${fakeRemoteBin}:$PATH"

if [[ $cmd == "sudo /bin/launchctl kickstart -k "* ]]; then
  if [[ $has_t -ne 1 ]]; then
    echo "Expected ssh -t for interactive sudo" >&2
    exit 99
  fi
  if [[ ${interactiveExit} -ne 0 ]]; then
    exit ${interactiveExit}
  fi
  target=\${cmd#"sudo /bin/launchctl kickstart -k "}
  ${JSON.stringify(fakeLaunchctl)} kickstart -k "$target"
  exit 0
fi

exec /bin/bash -c "$cmd"
`,
  );

  return {
    root,
    localRepo,
    remoteHome,
    remoteRepo,
    remoteAppRoot,
    remoteLock,
    commit1,
    commit2,
    sshLogFile,
    launchctlLogFile,
    sudoLogFile,
    pidFile,
    env: {
      ...process.env,
      PATH: `${fakeLocalBin}:${process.env.PATH || ''}`,
    },
  };
}

function runDeploy(
  harness: Harness,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(
    '/bin/bash',
    [path.join(harness.localRepo, 'ops', 'deploy-aster.sh'), ...args],
    {
      cwd: harness.localRepo,
      encoding: 'utf8',
      env: { ...harness.env, ...extraEnv },
    },
  );
  return {
    status: res.status ?? -1,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
  };
}

function runDeployInPty(
  harness: Harness,
  args: string[] = [],
  extraEnv: Record<string, string> = {},
): { status: number; output: string } {
  const scriptPath = path.join(harness.localRepo, 'ops', 'deploy-aster.sh');
  const py = `
import os, pty, select, subprocess, sys

cmd = ['/bin/bash', sys.argv[1], *sys.argv[2:]]
master, slave = pty.openpty()
proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)
os.close(slave)
chunks = []
while True:
    r, _, _ = select.select([master], [], [], 0.2)
    if r:
        try:
            data = os.read(master, 4096)
            if not data:
                break
            chunks.append(data)
        except OSError:
            break
    if proc.poll() is not None:
        while True:
            try:
                r2, _, _ = select.select([master], [], [], 0.05)
                if not r2:
                    break
                data = os.read(master, 4096)
                if not data:
                    break
                chunks.append(data)
            except OSError:
                break
        break
os.close(master)
sys.stdout.buffer.write(b''.join(chunks))
sys.exit(proc.wait())
`;
  const res = spawnSync('python3', ['-c', py, scriptPath, ...args], {
    cwd: harness.localRepo,
    encoding: 'utf8',
    env: { ...harness.env, ...extraEnv },
  });
  return {
    status: res.status ?? -1,
    output: (res.stdout || '') + (res.stderr || ''),
  };
}

describe('ops/deploy-aster.sh', () => {
  it('passes bash -n syntax check and does not use plutil', () => {
    const syntax = spawnSync('bash', ['-n', DEPLOY_SCRIPT_SRC], { encoding: 'utf8' });
    expect(syntax.status).toBe(0);
    const content = fs.readFileSync(DEPLOY_SCRIPT_SRC, 'utf8');
    expect(content).not.toMatch(/\bplutil\b/);
  });

  it('fails closed before mutating remote when system/ LaunchDaemon has 0600 plist, no sudo -n, and no TTY', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      sudoNonInteractive: false,
    });

    const result = runDeploy(harness);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('system/com.aster.new-erp-mcp');
    expect(result.stderr).toContain('no interactive TTY');
    expect(result.stderr).toContain("ssh -t aster 'sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp'");

    // Confirm zero mutations occurred on remote.
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);
    expect(fs.readFileSync(harness.pidFile, 'utf8').trim()).toBe('69361');
  });

  it('deploys system/ LaunchDaemon via ssh -t interactive sudo when TTY is attached', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      sudoNonInteractive: false,
    });

    const result = runDeployInPty(harness);
    expect(result.status).toBe(0);
    expect(result.output).toContain(`Previous commit: ${harness.commit1}`);
    expect(result.output).toContain(`Deployed checkout: ${harness.commit2}`);
    expect(result.output).toContain('Restarting system/com.aster.new-erp-mcp via interactive sudo');
    expect(result.output).toContain('Service PID: 70420');
    expect(result.output).toContain('GET /healthz: HTTP 200 {"ok":true}');

    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit2);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);

    const sshLog = fs.readFileSync(harness.sshLogFile, 'utf8');
    expect(sshLog).toContain('-t -o BatchMode=yes aster sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp');
  });

  it('cleans up remote deploy lock if interactive sudo restart is cancelled or fails', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      sudoNonInteractive: false,
      interactiveSudoExitCode: 130,
    });

    const result = runDeployInPty(harness);
    expect(result.status).toBe(1);
    expect(result.output).toContain('Interactive sudo restart failed or was cancelled');
    expect(result.output).toContain("ssh -t aster 'sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp'");
    expect(fs.existsSync(harness.remoteLock)).toBe(false);
  });

  it('deploys system/ LaunchDaemon non-interactively when sudo -n is permitted', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      sudoNonInteractive: true,
    });

    const result = runDeploy(harness);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`Deployed checkout: ${harness.commit2}`);
    expect(result.stdout).toContain('non-interactive sudo launchctl kickstart -k');
    expect(result.stdout).toContain('Service PID: 70420');
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit2);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);

    const sudoLog = fs.readFileSync(harness.sudoLogFile, 'utf8');
    expect(sudoLog).toContain('-n /bin/launchctl kickstart -k system/com.aster.new-erp-mcp');
  });

  it('does not fall back to gui/ when LaunchDaemon plist exists on disk but system/ service is not loaded', () => {
    const harness = createHarness({
      domain: 'gui',
      systemPlistExists: true,
      systemLoaded: false,
      guiPlistExists: true,
    });

    const result = runDeploy(harness);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('is not loaded in launchd');
    expect(result.stderr).toContain('bootstrap system');
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
  });

  it('resolves repo from standard ~/apps/new-erp-mcp/repo convention when launchctl print omits metadata', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      omitPrintWorkdirAndEnv: true,
      sudoNonInteractive: true,
    });

    const result = runDeploy(harness);
    expect(result.status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit2);
  });

  it('honors explicit NEW_ERP_DEPLOY_REPO override', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      omitPrintWorkdirAndEnv: true,
      customRemoteRepoRel: 'custom-apps/erp-checkout',
      sudoNonInteractive: true,
    });

    const result = runDeploy(harness, [], {
      NEW_ERP_DEPLOY_REPO: harness.remoteRepo,
    });
    expect(result.status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit2);
  });

  it('keeps backward compatibility with legacy gui/<uid>/ LaunchAgent (running and stopped)', () => {
    const running = createHarness({
      domain: 'gui',
      initialPid: '51234',
    });
    const res1 = runDeploy(running);
    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain('Restarting gui/');
    expect(res1.stdout).toContain('Service PID: 70420');
    expect(git(['rev-parse', 'HEAD'], running.remoteRepo)).toBe(running.commit2);
    expect(fs.readFileSync(running.launchctlLogFile, 'utf8')).toContain('kill SIGTERM gui/');

    const stopped = createHarness({
      domain: 'gui',
      initialPid: '',
    });
    const res2 = runDeploy(stopped);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain('Starting gui/');
    expect(res2.stdout).toContain('Service PID: 70420');
    expect(fs.readFileSync(stopped.launchctlLogFile, 'utf8')).toContain('kickstart gui/');
  });

  it('supports --dry-run without mutating remote state', () => {
    const harness = createHarness({
      domain: 'system',
      systemPlistUnreadable: true,
      sudoNonInteractive: false,
    });

    const nonTty = runDeploy(harness, ['--dry-run']);
    expect(nonTty.status).toBe(1);
    expect(nonTty.stderr).toContain('no interactive TTY');

    const tty = runDeployInPty(harness, ['--dry-run']);
    expect(tty.status).toBe(0);
    expect(tty.output).toContain('Dry run OK');
    expect(tty.output).toContain('Domain: system');
    expect(tty.output).toContain('Service: system/com.aster.new-erp-mcp');
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);
  });
});
