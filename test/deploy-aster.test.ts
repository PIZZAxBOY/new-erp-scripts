import { afterEach, describe, expect, it } from 'bun:test';
import crypto from 'node:crypto';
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
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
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

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function makeXmlPlist(opts: {
  workingDirectory: string;
  keepAlive: boolean;
  programArguments: string[];
  configPath: string;
}): string {
  const argsXml = opts.programArguments.map((a) => `    <string>${xmlEscape(a)}</string>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>WorkingDirectory</key>
  <string>${xmlEscape(opts.workingDirectory)}</string>
  <key>KeepAlive</key>
  <${opts.keepAlive ? 'true' : 'false'}/>
  <key>ProgramArguments</key>
  <array>
${argsXml}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NEW_ERP_HTTP_CONFIG</key>
    <string>${xmlEscape(opts.configPath)}</string>
  </dict>
</dict>
</plist>
`;
}

interface HarnessOptions {
  domain: 'system' | 'gui';
  systemLoaded?: boolean;
  systemPrintExitCode?: number;
  systemPrintErr?: string;
  systemPlistExists?: boolean;
  systemPlistUnreadable?: boolean;
  guiLoaded?: boolean;
  guiPlistExists?: boolean;
  guiKeepAlive?: boolean;
  omitPrintMeta?: boolean;
  initialState?: 'running' | 'not running';
  initialPid?: string;
  guiInitialPid?: string;
  keepSamePidOnRestart?: boolean;
  sudoListAllowed?: boolean;
  sudoListHasNoPasswd?: boolean;
  sudoTrueAllowed?: boolean;
  sudoExecAllowed?: boolean;
  interactiveSudoExitCode?: number;
  customRemoteRepoRel?: string;
  customProgramName?: string;
  buildCustomArgs?: (ctx: { bun: string; remoteRepo: string; remoteHome: string }) => string[];
  bunInstallExitCode?: number;
  skipDeployStamp?: boolean;
  failLaunchctlOnCallNumber?: number;
  switchSystemToGuiAfterRestart?: boolean;
  appearSystemAfterProbe?: boolean;
  appearSystemDuringInstall?: boolean;
  switchRepoToBDuringInstall?: boolean;
  switchRepoToBBeforeInteractiveRestart?: boolean;
  changeConfigPortDuringInstallTo?: number;
  changeConfigPortBeforeVerifyTo?: number;
  changeConfigPortDuringCurlTo?: number;
  changePidBeforeInteractiveRestartTo?: string;
  reacquireLockOnVerifyTimeout?: boolean;
  disconnectPrepareWhileActive?: boolean;
  disconnectRestartWhileActive?: boolean;
  port?: number;
  publicHost?: string;
}

interface Harness {
  root: string;
  originRepo: string;
  localRepo: string;
  remoteHome: string;
  remoteRepo: string;
  remoteRepoB: string;
  remoteAppRoot: string;
  remoteLock: string;
  remoteConfig: string;
  commit1: string;
  commit2: string;
  sshLogFile: string;
  launchctlLogFile: string;
  sudoLogFile: string;
  bunLogFile: string;
  systemPidFile: string;
  guiPidFile: string;
  prepareReleaseFlagFile: string;
  prepareStartedFlagFile: string;
  bgDoneFlagFile: string;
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
  const remoteRepoB = path.join(remoteHome, 'apps', 'other-copy', 'repo');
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
    originRepo, localRepo, remotePrivate, remoteLogs,
    launchDaemonsDir, launchAgentsDir, fakeLocalBin, fakeRemoteBin, stateDir,
    path.dirname(remoteRepo), path.dirname(remoteRepoB),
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
  if (options.switchRepoToBDuringInstall || options.switchRepoToBBeforeInteractiveRestart) {
    git(['clone', originRepo, remoteRepoB], root);
  }
  if (!options.skipDeployStamp) {
    const inputs = git(['rev-parse', 'HEAD:package.json', 'HEAD:bun.lock'], remoteRepo);
    fs.mkdirSync(path.join(remoteRepo, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(remoteRepo, 'node_modules', '.deploy-inputs'), `${inputs}\n`);
  }

  fs.writeFileSync(path.join(localRepo, 'scripts', 'mcp-http.js'), 'export const v = 2;\n');
  git(['add', 'scripts/mcp-http.js'], localRepo);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'update'], localRepo);
  git(['push', 'origin', 'main'], localRepo);
  const commit2 = git(['rev-parse', 'HEAD'], localRepo);

  const port = options.port ?? 18443;
  const publicHost = options.publicHost ?? 'mcp.example.com';
  const configPath = path.join(remotePrivate, 'server.json');
  fs.writeFileSync(configPath, JSON.stringify({ port, publicUrl: `https://${publicHost}/mcp` }), { mode: 0o600 });

  const bunLogFile = path.join(stateDir, 'bun.log');
  const activeRepoFile = path.join(stateDir, 'active.repo');
  fs.writeFileSync(activeRepoFile, remoteRepo);
  const prepareReleaseFlagFile = path.join(stateDir, 'prepare.release');
  const prepareStartedFlagFile = path.join(stateDir, 'prepare.started');
  const bgDoneFlagFile = path.join(stateDir, 'bg.done');

  const systemLoadedFile = path.join(stateDir, 'system.loaded');
  const guiLoadedFile = path.join(stateDir, 'gui.loaded');
  const remoteProgram = path.join(fakeRemoteBin, options.customProgramName ?? 'bun');
  writeExec(
    remoteProgram,
    `#!/bin/bash
set -euo pipefail
printf 'BUN_CALL: %s\n' "$*" >> ${JSON.stringify(bunLogFile)}
if [[ \${1:-} == install ]]; then
  if [[ ${options.switchRepoToBDuringInstall ? '1' : '0'} -eq 1 ]]; then
    printf '%s' ${JSON.stringify(remoteRepoB)} > ${JSON.stringify(activeRepoFile)}
  fi
  if [[ ${options.appearSystemDuringInstall ? '1' : '0'} -eq 1 ]]; then
    printf '1' > ${JSON.stringify(systemLoadedFile)}
  fi
  if [[ ${options.changeConfigPortDuringInstallTo ?? 0} -gt 0 ]]; then
    printf '{"port":%s,"publicUrl":"https://%s/mcp"}\n' ${options.changeConfigPortDuringInstallTo ?? 0} ${JSON.stringify(publicHost)} > ${JSON.stringify(configPath)}
  fi
  if [[ ${options.disconnectPrepareWhileActive ? '1' : '0'} -eq 1 ]]; then
    printf 'started\n' > ${JSON.stringify(prepareStartedFlagFile)}
    for _ in $(seq 1 40); do
      [[ -f ${JSON.stringify(prepareReleaseFlagFile)} ]] && break
      sleep 0.1
    done
  fi
  exit ${options.bunInstallExitCode ?? 0}
fi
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

  const serviceArgs = options.buildCustomArgs
    ? options.buildCustomArgs({ bun: remoteProgram, remoteRepo, remoteHome })
    : null;

  if (options.guiPlistExists ?? options.domain === 'gui') {
    fs.writeFileSync(
      guiPlist,
      makeXmlPlist({
        workingDirectory: remoteRepo,
        keepAlive: options.guiKeepAlive ?? true,
        programArguments: serviceArgs ?? [
          remoteProgram,
          `--env-file=${path.join(remotePrivate, 'order-review.env')}`,
          path.join(remoteRepo, 'scripts', 'mcp-http.js'),
        ],
        configPath,
      }),
    );
  }

  const systemPidFile = path.join(stateDir, 'system.pid');
  const systemStateFile = path.join(stateDir, 'system.state');
  const guiPidFile = path.join(stateDir, 'gui.pid');
  const guiStateFile = path.join(stateDir, 'gui.state');
  const launchctlCallsFile = path.join(stateDir, 'launchctl.calls');

  const initState = options.initialState ?? 'running';
  const initPid = initState === 'running' ? (options.initialPid ?? '69361') : '';
  fs.writeFileSync(systemPidFile, initPid);
  fs.writeFileSync(systemStateFile, initState);
  fs.writeFileSync(guiPidFile, options.guiInitialPid ?? initPid);
  fs.writeFileSync(guiStateFile, initState);
  fs.writeFileSync(systemLoadedFile, (options.systemLoaded ?? options.domain === 'system') ? '1' : '0');
  fs.writeFileSync(guiLoadedFile, (options.guiLoaded ?? options.domain === 'gui') ? '1' : '0');
  fs.writeFileSync(launchctlCallsFile, '0');

  const sshLogFile = path.join(stateDir, 'ssh.log');
  const launchctlLogFile = path.join(stateDir, 'launchctl.log');
  const sudoLogFile = path.join(stateDir, 'sudo.log');

  const fakeLaunchctl = path.join(fakeRemoteBin, 'launchctl');
  const customArgsPrintf = serviceArgs
    ? serviceArgs.map((a) => `printf '\\t\\t%s\\n' ${JSON.stringify(a)}`).join('\n      ')
    : `printf '\\t\\t%s\\n' ${JSON.stringify(remoteProgram)}
      printf '\\t\\t--env-file=%s\\n' ${JSON.stringify(path.join(remotePrivate, 'order-review.env'))}
      printf '\\t\\t%s/scripts/mcp-http.js\\n' "$cur_repo"`;

  writeExec(
    fakeLaunchctl,
    `#!/bin/bash
set -euo pipefail
count=$(( $(cat ${JSON.stringify(launchctlCallsFile)}) + 1 ))
printf '%s' "$count" > ${JSON.stringify(launchctlCallsFile)}
printf '%s\n' "$*" >> ${JSON.stringify(launchctlLogFile)}
sub=$1
target=\${2:-}
cur_repo=$(cat ${JSON.stringify(activeRepoFile)})
if [[ ${options.failLaunchctlOnCallNumber ?? 0} -gt 0 && $count -ge ${options.failLaunchctlOnCallNumber ?? 0} && $sub == print ]]; then
  echo "Transient launchctl I/O error" >&2
  exit 5
fi
if [[ $sub == print ]]; then
  if [[ $target == "system/${label}" ]]; then
    if [[ ${options.systemPrintExitCode ?? 0} -ne 0 ]]; then
      echo ${JSON.stringify(options.systemPrintErr ?? 'Input/output error')} >&2
      exit ${options.systemPrintExitCode ?? 0}
    fi
    if [[ $(cat ${JSON.stringify(systemLoadedFile)}) != 1 ]]; then
      echo 'Could not find service "com.aster.new-erp-mcp" in domain for system' >&2
      exit 113
    fi
    pid=$(cat ${JSON.stringify(systemPidFile)})
    st=$(cat ${JSON.stringify(systemStateFile)})
    printf 'system/${label} = {\n'
    printf '\tactive count = 1\n'
    printf '\tpath = %s\n' ${JSON.stringify(systemPlist)}
    printf '\ttype = LaunchDaemon\n'
    printf '\tstate = %s\n' "$st"
    if [[ ${options.omitPrintMeta ? '1' : '0'} -ne 1 ]]; then
      printf '\tprogram = %s\n' ${JSON.stringify(remoteProgram)}
      printf '\targuments = {\n'
      ${customArgsPrintf}
      printf '\t}\n'
      printf '\tworking directory = %s\n' "$cur_repo"
      printf '\tdefault environment = {\n\t\tPATH => /usr/bin:/bin:/usr/sbin:/sbin\n\t}\n'
      printf '\tenvironment = {\n\t\tOSLogRateLimit => 64\n\t\tNEW_ERP_HTTP_CONFIG => %s\n\t\tHOME => %s\n\t}\n' ${JSON.stringify(configPath)} ${JSON.stringify(remoteHome)}
    fi
    [[ -n $pid ]] && printf '\tpid = %s\n' "$pid"
    printf '\tinitialized = 1\r\n'
    printf '\tresource coalition = {\n\t\tpid = 999999\n\t}\n'
    printf '\tproperties = keepalive | runatload | inferred program\n'
    printf '}\n'
    exit 0
  elif [[ $target == "gui/${uid}/${label}" ]]; then
    if [[ $(cat ${JSON.stringify(guiLoadedFile)}) != 1 ]]; then
      echo 'Could not find service "com.aster.new-erp-mcp" in domain for user' >&2
      exit 113
    fi
    pid=$(cat ${JSON.stringify(guiPidFile)})
    st=$(cat ${JSON.stringify(guiStateFile)})
    printf 'gui/${uid}/${label} = {\n'
    printf '\tpath = %s\n' ${JSON.stringify(guiPlist)}
    printf '\ttype = LaunchAgent\n'
    printf '\tstate = %s\n' "$st"
    if [[ ${options.omitPrintMeta ? '1' : '0'} -ne 1 ]]; then
      printf '\tprogram = %s\n' ${JSON.stringify(remoteProgram)}
      printf '\targuments = {\n'
      ${customArgsPrintf}
      printf '\t}\n'
      printf '\tworking directory = %s\n' "$cur_repo"
      printf '\tenvironment = {\n\t\tNEW_ERP_HTTP_CONFIG => %s\n\t}\n' ${JSON.stringify(configPath)}
    fi
    [[ -n $pid ]] && printf '\tpid = %s\n' "$pid"
    printf '\tproperties = %s\n' ${JSON.stringify((options.guiKeepAlive ?? true) ? 'keepalive | runatload' : 'runatload')}
    printf '}\n'
    exit 0
  fi
  echo "Could not find service" >&2
  exit 113
fi
if [[ $sub == kill || $sub == kickstart ]]; then
  svc=\${@: -1}
  if [[ ${options.disconnectRestartWhileActive ? '1' : '0'} -eq 1 && $sub == kickstart && ! -f ${JSON.stringify(prepareStartedFlagFile)} ]]; then
    printf 'started\n' > ${JSON.stringify(prepareStartedFlagFile)}
    for _ in $(seq 1 60); do
      [[ -f ${JSON.stringify(prepareReleaseFlagFile)} ]] && break
      sleep 0.05
    done
  fi
  if [[ ${options.keepSamePidOnRestart ? '1' : '0'} -eq 1 ]]; then
    exit 0
  fi
  if [[ $svc == system/* ]]; then
    printf '70420' > ${JSON.stringify(systemPidFile)}
    printf 'running' > ${JSON.stringify(systemStateFile)}
    if [[ ${options.switchSystemToGuiAfterRestart ? '1' : '0'} -eq 1 ]]; then
      printf '0' > ${JSON.stringify(systemLoadedFile)}
      printf '1' > ${JSON.stringify(guiLoadedFile)}
      printf '81555' > ${JSON.stringify(guiPidFile)}
      printf 'running' > ${JSON.stringify(guiStateFile)}
    fi
  else
    printf '70420' > ${JSON.stringify(guiPidFile)}
    printf 'running' > ${JSON.stringify(guiStateFile)}
  fi
  exit 0
fi
exit 1
`,
  );

  // Separate controls for sudo -n -ll (list), sudo -n true, sudo -n /bin/launchctl (non-interactive exec),
  // and interactive sudo /bin/launchctl (requires FAKE_SSH_HAS_T=1).
  const fakeSudo = path.join(fakeRemoteBin, 'sudo');
  writeExec(
    fakeSudo,
    `#!/bin/bash
set -euo pipefail
printf '%s\n' "$*" >> ${JSON.stringify(sudoLogFile)}
if [[ \${1:-} == -n ]]; then
  shift
  if [[ \${1:-} == true ]]; then
    [[ ${options.sudoTrueAllowed ? '1' : '0'} -eq 1 ]] && exit 0
    echo "sudo: a password is required" >&2
    exit 1
  fi
  if [[ \${1:-} == -ll || \${1:-} == -l ]]; then
    if [[ ${options.sudoListAllowed ? '1' : '0'} -ne 1 ]]; then
      echo "sudo: a password is required" >&2
      exit 1
    fi
    shift
    printf 'Sudoers entry:\n'
    printf '    RunAsUsers: root\n'
    if [[ ${options.sudoListHasNoPasswd ? '1' : '0'} -eq 1 ]]; then
      printf '    Options: !authenticate\n'
    else
      printf '    Options: authenticate\n'
    fi
    printf '    Commands:\n        %s\n' "$*"
    printf '%s\n' "$*"
    exit 0
  fi
  if [[ \${1:-} == /bin/launchctl ]]; then
    if [[ ${options.sudoExecAllowed ? '1' : '0'} -ne 1 ]]; then
      echo "sudo: a password is required" >&2
      exit 1
    fi
    shift
    exec ${JSON.stringify(fakeLaunchctl)} "$@"
  fi
  exit 1
fi
# Interactive sudo (no -n): requires ssh -t
if [[ \${1:-} == /bin/launchctl ]]; then
  [[ \${FAKE_SSH_HAS_T:-0} -eq 1 ]] || { echo "Expected ssh -t for interactive sudo" >&2; exit 99; }
  [[ ${options.interactiveSudoExitCode ?? 0} -eq 0 ]] || exit ${options.interactiveSudoExitCode ?? 0}
  shift
  exec ${JSON.stringify(fakeLaunchctl)} "$@"
fi
exit 1
`,
  );

  // Health stub ONLY responds 200 on the original port (tests that config port drift rejects stale old-port 200).
  const fakeCurl = path.join(fakeRemoteBin, 'curl');
  writeExec(
    fakeCurl,
    `#!/bin/bash
set -euo pipefail
expected_host=${JSON.stringify(`Host: ${publicHost}`)}
expected_url=${JSON.stringify(`http://127.0.0.1:${port}/healthz`)}
seen_host=0 seen_url=0
for arg in "$@"; do
  [[ $arg == "$expected_host" ]] && seen_host=1
  [[ $arg == "$expected_url" ]] && seen_url=1
done
if [[ $seen_host -eq 1 && $seen_url -eq 1 ]]; then
  if [[ ${options.changeConfigPortDuringCurlTo ?? 0} -gt 0 ]]; then
    printf '{"port":%s,"publicUrl":"https://%s/mcp"}\n' ${options.changeConfigPortDuringCurlTo ?? 0} ${JSON.stringify(publicHost)} > ${JSON.stringify(configPath)}
  fi
  printf '{"ok":true}\n200'
  exit 0
fi
exit 22
`,
  );

  const fakeSsh = path.join(fakeLocalBin, 'ssh');
  writeExec(
    fakeSsh,
    `#!/bin/bash
set -euo pipefail
has_t=0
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
export FAKE_SSH_HAS_T=$has_t
export DEPLOY_LAUNCHCTL_BIN=${JSON.stringify(fakeLaunchctl)}
export DEPLOY_CURL_BIN=${JSON.stringify(fakeCurl)}
export DEPLOY_SUDO_BIN=${JSON.stringify(fakeSudo)}
export DEPLOY_LAUNCHDAEMONS_DIR=${JSON.stringify(launchDaemonsDir)}
export DEPLOY_HEALTH_TIMEOUT_SECONDS=1
export PATH="${fakeRemoteBin}:$PATH"

if [[ ${options.appearSystemAfterProbe ? '1' : '0'} -eq 1 && $cmd == *"'deploy'"* ]]; then
  printf '1' > ${JSON.stringify(systemLoadedFile)}
fi
if [[ ${options.switchRepoToBBeforeInteractiveRestart ? '1' : '0'} -eq 1 && $cmd == *"'restart'"* ]]; then
  printf '%s' ${JSON.stringify(remoteRepoB)} > ${JSON.stringify(activeRepoFile)}
fi
if [[ -n ${JSON.stringify(options.changePidBeforeInteractiveRestartTo ?? '')} && $cmd == *"'restart'"* ]]; then
  printf '%s' ${JSON.stringify(options.changePidBeforeInteractiveRestartTo ?? '')} > ${JSON.stringify(systemPidFile)}
fi
if [[ ${options.changeConfigPortBeforeVerifyTo ?? 0} -gt 0 && $cmd == *"'verify'"* ]]; then
  printf '{"port":%s,"publicUrl":"https://%s/mcp"}\n' ${options.changeConfigPortBeforeVerifyTo ?? 0} ${JSON.stringify(publicHost)} > ${JSON.stringify(configPath)}
fi

# Simulate SSH transport drop (exit 255) while remote prepare or restart continues running in background.
if [[ ${options.disconnectPrepareWhileActive ? '1' : '0'} -eq 1 && $cmd == *"'prepare'"* && ! -f ${JSON.stringify(prepareStartedFlagFile)} ]]; then
  tmp_py=$(mktemp ${JSON.stringify(path.join(stateDir, 'bg-py.XXXXXX'))})
  cat > "$tmp_py"
  (/bin/bash -c "$cmd" < "$tmp_py"; rm -f "$tmp_py"; printf 'done\n' > ${JSON.stringify(bgDoneFlagFile)}) </dev/null >/dev/null 2>&1 &
  for _ in $(seq 1 40); do
    [[ -f ${JSON.stringify(prepareStartedFlagFile)} ]] && break
    sleep 0.05
  done
  exit 255
fi
if [[ ${options.disconnectRestartWhileActive ? '1' : '0'} -eq 1 && $cmd == *"'restart'"* && ! -f ${JSON.stringify(prepareStartedFlagFile)} ]]; then
  (/bin/bash -c "$cmd"; printf 'done\n' > ${JSON.stringify(bgDoneFlagFile)}) </dev/null >/dev/null 2>&1 &
  for _ in $(seq 1 40); do
    [[ -f ${JSON.stringify(prepareStartedFlagFile)} ]] && break
    sleep 0.05
  done
  exit 255
fi

rc=0
/bin/bash -c "$cmd" || rc=$?

if [[ ${options.reacquireLockOnVerifyTimeout ? '1' : '0'} -eq 1 && $cmd == *"'verify'"* && $rc -ne 0 ]]; then
  mkdir -p ${JSON.stringify(remoteLock)}
  printf 'successor-deploy-token\nhanded_off\n' > ${JSON.stringify(path.join(remoteLock, 'owner'))}
fi
exit "$rc"
`,
  );

  return {
    root, originRepo, localRepo, remoteHome, remoteRepo, remoteRepoB, remoteAppRoot, remoteLock,
    remoteConfig: configPath, commit1, commit2, sshLogFile, launchctlLogFile,
    sudoLogFile, bunLogFile, systemPidFile, guiPidFile, prepareReleaseFlagFile, prepareStartedFlagFile,
    bgDoneFlagFile,
    env: { ...process.env, PATH: `${fakeLocalBin}:${process.env.PATH || ''}` },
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
    { cwd: harness.localRepo, encoding: 'utf8', env: { ...harness.env, ...extraEnv } },
  );
  return { status: res.status ?? -1, stdout: res.stdout || '', stderr: res.stderr || '' };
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
            if not data: break
            chunks.append(data)
        except OSError:
            break
    if proc.poll() is not None:
        while True:
            try:
                r2, _, _ = select.select([master], [], [], 0.05)
                if not r2: break
                data = os.read(master, 4096)
                if not data: break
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
  return { status: res.status ?? -1, output: (res.stdout || '') + (res.stderr || '') };
}

describe('ops/deploy-aster.sh', () => {
  it('passes bash -n, remote Python syntax check, and does not use plutil', () => {
    expect(spawnSync('bash', ['-n', DEPLOY_SCRIPT_SRC], { encoding: 'utf8' }).status).toBe(0);
    const content = fs.readFileSync(DEPLOY_SCRIPT_SRC, 'utf8');
    expect(content).not.toMatch(/\bplutil\b/);
    const pyCheck = spawnSync(
      '/usr/bin/python3',
      ['-c', 'import sys; src=open(sys.argv[1]).read(); py=src.split("<<\'REMOTE\' || true\\n",1)[1].split("\\nREMOTE\\n",1)[0]; compile(py,"REMOTE","exec")', DEPLOY_SCRIPT_SRC],
      { encoding: 'utf8' },
    );
    expect(pyCheck.status).toBe(0);
  });

  // --- Sudo permission precision ---
  it('fails closed before any write when sudo -n -ll lacks !authenticate or only sudo -n true is allowed (no TTY), and uses ssh -t with TTY', () => {
    const harness = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: false,
      sudoTrueAllowed: true,
      sudoExecAllowed: false,
    });

    const res = runDeploy(harness);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain('no interactive TTY');
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);
    expect(fs.readFileSync(harness.systemPidFile, 'utf8')).toBe('69361');
    const sudoLog = fs.readFileSync(harness.sudoLogFile, 'utf8');
    expect(sudoLog).not.toContain('-n true');
    expect(sudoLog).not.toContain('-n /bin/launchctl kickstart');
    expect(runDeploy(harness, ['--dry-run']).status).toBe(1);

    const tty = runDeployInPty(harness);
    expect(tty.status).toBe(0);
    expect(tty.output).toContain('Restarting system/com.aster.new-erp-mcp via interactive sudo');
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit2);
    expect(fs.readFileSync(harness.sudoLogFile, 'utf8')).toContain('/bin/launchctl kickstart -k system/com.aster.new-erp-mcp');
  }, 15_000);

  it('runs non-interactively only when sudo -n -ll confirms !authenticate for target command, and reports recovery SHA if exec fails', () => {
    const okHarness = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const okRes = runDeploy(okHarness);
    expect(okRes.status).toBe(0);
    expect(okRes.stdout).toContain('non-interactive sudo launchctl kickstart -k');
    expect(okRes.stdout).toContain('Service PID: 70420');
    expect(git(['rev-parse', 'HEAD'], okHarness.remoteRepo)).toBe(okHarness.commit2);

    const revokedHarness = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: false,
    });
    const failRes = runDeploy(revokedHarness);
    expect(failRes.status).toBe(1);
    expect(failRes.stderr).toContain(`Previous commit: ${revokedHarness.commit1}`);
    expect(failRes.stderr).toContain("ssh -t aster 'sudo /bin/launchctl kickstart -k system/com.aster.new-erp-mcp'");
    expect(fs.existsSync(revokedHarness.remoteLock)).toBe(false);
  }, 15_000);

  // --- Detection errors vs missing & cross-phase drift ---
  it('does not fall back to gui/ on general launchctl print error (exit 5), with or without system plist', () => {
    const noPlist = createHarness({
      domain: 'gui',
      systemPlistExists: false,
      systemPrintExitCode: 5,
      systemPrintErr: 'Input/output error',
      guiLoaded: true,
      guiPlistExists: true,
    });
    const res1 = runDeploy(noPlist);
    expect(res1.status).toBe(1);
    expect(res1.stderr).toContain('exit 5');
    expect(res1.stderr).not.toContain('bootstrap system');
    expect(git(['rev-parse', 'HEAD'], noPlist.remoteRepo)).toBe(noPlist.commit1);
    expect(fs.readFileSync(noPlist.launchctlLogFile, 'utf8')).not.toContain('kill SIGTERM');

    const withPlist = createHarness({
      domain: 'gui',
      systemPlistExists: true,
      systemPrintExitCode: 5,
      systemPrintErr: 'Input/output error',
      guiLoaded: true,
    });
    const res2 = runDeploy(withPlist);
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain('exit 5');
    expect(res2.stderr).not.toContain('bootstrap system');

    const notLoaded = createHarness({
      domain: 'gui',
      systemPlistExists: true,
      systemLoaded: false,
      guiLoaded: true,
    });
    const res3 = runDeploy(notLoaded);
    expect(res3.status).toBe(1);
    expect(res3.stderr).toContain('bootstrap system');
  }, 15_000);

  it('rejects cross-domain drift during verify (system/ -> gui/) and during deploy (gui/ -> system/)', () => {
    const sysToGui = createHarness({
      domain: 'system',
      sudoListAllowed: false,
      switchSystemToGuiAfterRestart: true,
    });
    const res1 = runDeployInPty(sysToGui);
    expect(res1.status).toBe(1);
    expect(res1.output).toContain('Health check timed out for system/com.aster.new-erp-mcp');
    expect(res1.output).not.toContain('81555');
    expect(fs.existsSync(sysToGui.remoteLock)).toBe(false);

    const guiToSys = createHarness({
      domain: 'gui',
      appearSystemAfterProbe: true,
    });
    const res2 = runDeploy(guiToSys);
    expect(res2.status).toBe(1);
    expect(res2.stderr).toContain('Target domain drifted');
    expect(git(['rev-parse', 'HEAD'], guiToSys.remoteRepo)).toBe(guiToSys.commit1);
    expect(fs.existsSync(guiToSys.remoteLock)).toBe(false);
  }, 15_000);

  // --- Round-2 P1 #1: Post-install / pre-restart target re-verification & config endpoint re-read ---
  it('R2-P1-1: aborts with zero kill/kickstart when target switches from checkout A to B during install (both auto and interactive) or before ssh -t restart', () => {
    // 1. Auto (non-interactive sudo -n) path: target switches from A to B during bun install.
    const autoDrift = createHarness({
      domain: 'system',
      skipDeployStamp: true,
      switchRepoToBDuringInstall: true,
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const autoRes = runDeploy(autoDrift);
    expect(autoRes.status).toBe(1);
    expect(autoRes.stderr).toContain('Target metadata drifted');
    expect(autoRes.stderr).toContain(`Previous commit: ${autoDrift.commit1}`);
    expect(fs.readFileSync(autoDrift.launchctlLogFile, 'utf8')).not.toContain('kickstart');
    expect(fs.readFileSync(autoDrift.sudoLogFile, 'utf8')).not.toContain('-n /bin/launchctl kickstart');
    expect(fs.existsSync(autoDrift.remoteLock)).toBe(false);

    // 2. Interactive TTY path: target switches from A to B during bun install (caught at end of prepare).
    const ttyInstallDrift = createHarness({
      domain: 'system',
      skipDeployStamp: true,
      switchRepoToBDuringInstall: true,
    });
    const ttyRes1 = runDeployInPty(ttyInstallDrift);
    expect(ttyRes1.status).toBe(1);
    expect(ttyRes1.output).toContain('Target metadata drifted');
    expect(ttyRes1.output).toContain(`Previous commit: ${ttyInstallDrift.commit1}`);
    expect(fs.readFileSync(ttyInstallDrift.launchctlLogFile, 'utf8')).not.toContain('kickstart');
    expect(fs.existsSync(ttyInstallDrift.remoteLock)).toBe(false);

    // 3. Interactive TTY path: target switches from A to B AFTER prepare hands off, right BEFORE ssh -t restart.
    const ttyRestartDrift = createHarness({
      domain: 'system',
      switchRepoToBBeforeInteractiveRestart: true,
    });
    const ttyRes2 = runDeployInPty(ttyRestartDrift);
    expect(ttyRes2.status).toBe(1);
    expect(ttyRes2.output).toContain('Target metadata drifted');
    expect(ttyRes2.output).toContain(`Previous commit: ${ttyRestartDrift.commit1}`);
    expect(ttyRes2.output).not.toContain('Complete the restart manually');
    expect(fs.readFileSync(ttyRestartDrift.launchctlLogFile, 'utf8')).not.toContain('kickstart');
    expect(fs.existsSync(ttyRestartDrift.remoteLock)).toBe(false);

    // 3b. Interactive TTY path: PID changes between prepare and restart -> aborts before sudo without kickstart hint.
    const ttyPidDrift = createHarness({
      domain: 'system',
      changePidBeforeInteractiveRestartTo: '69999',
    });
    const ttyResPid = runDeployInPty(ttyPidDrift);
    expect(ttyResPid.status).toBe(1);
    expect(ttyResPid.output).toContain('state changed between prepare and restart');
    expect(ttyResPid.output).not.toContain('Complete the restart manually');
    expect(fs.readFileSync(ttyPidDrift.launchctlLogFile, 'utf8')).not.toContain('kickstart');
    expect(fs.existsSync(ttyPidDrift.remoteLock)).toBe(false);

    // 4. GUI path: system/ appears during bun install -> zero SIGTERM sent to gui/.
    const guiInstallDrift = createHarness({
      domain: 'gui',
      skipDeployStamp: true,
      appearSystemDuringInstall: true,
    });
    const guiRes = runDeploy(guiInstallDrift);
    expect(guiRes.status).toBe(1);
    expect(guiRes.stderr).toContain('Target domain drifted');
    expect(fs.readFileSync(guiInstallDrift.launchctlLogFile, 'utf8')).not.toContain('kill SIGTERM');
    expect(fs.existsSync(guiInstallDrift.remoteLock)).toBe(false);
  }, 20_000);

  it('R2-P1-1: re-reads config file endpoint and rejects stale old-port HTTP 200 when port changes during install or before verify', () => {
    // Port changed during install (18443 -> 19001): caught before restart with zero kickstart.
    const duringInstall = createHarness({
      domain: 'system',
      skipDeployStamp: true,
      changeConfigPortDuringInstallTo: 19001,
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const res1 = runDeploy(duringInstall);
    expect(res1.status).toBe(1);
    expect(res1.stderr).toContain('Target metadata drifted');
    expect(fs.readFileSync(duringInstall.launchctlLogFile, 'utf8')).not.toContain('kickstart');

    // Port changed after restart right before verify (18443 -> 19001); old port 18443 still returns 200.
    const beforeVerify = createHarness({
      domain: 'system',
      changeConfigPortBeforeVerifyTo: 19001,
    });
    const res2 = runDeployInPty(beforeVerify);
    expect(res2.status).toBe(1);
    expect(res2.output).toContain('config endpoint drifted');
    expect(fs.existsSync(beforeVerify.remoteLock)).toBe(false);

    // Port changed IN-FLIGHT during curl /healthz (18443 -> 19001): post-curl re-check must reject it.
    const duringCurl = createHarness({
      domain: 'system',
      changeConfigPortDuringCurlTo: 19001,
    });
    const res3 = runDeployInPty(duringCurl);
    expect(res3.status).toBe(1);
    expect(res3.output).toContain('config endpoint drifted');
    expect(fs.existsSync(duringCurl.remoteLock)).toBe(false);
  }, 20_000);

  // --- Round-2 P1 #2: Lock handoff boundary on prepare SSH disconnect (255) ---
  it('R2-P1-2: keeps remote lock intact on prepare SSH disconnect (255) while remote install is active, blocking overlapping retry', () => {
    const harness = createHarness({
      domain: 'system',
      skipDeployStamp: true,
      disconnectPrepareWhileActive: true,
    });

    try {
      const first = runDeployInPty(harness);
      expect(first.status).toBe(255);
      expect(first.output).toContain('was NOT removed automatically');
      expect(fs.existsSync(harness.remoteLock)).toBe(true);
      const ownerLines = fs.readFileSync(path.join(harness.remoteLock, 'owner'), 'utf8').trim().split('\n');
      expect(ownerLines[1]).toBe('active');

      const retry = runDeployInPty(harness);
      expect(retry.status).toBe(1);
      expect(retry.output).toContain('Cannot acquire deployment lock');
      expect(fs.existsSync(harness.remoteLock)).toBe(true);
    } finally {
      fs.writeFileSync(harness.prepareReleaseFlagFile, 'go\n');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(harness.bgDoneFlagFile) && Date.now() < deadline) {
        Bun.sleepSync(50);
      }
    }
    const finalOwner = fs.readFileSync(path.join(harness.remoteLock, 'owner'), 'utf8').trim().split('\n');
    expect(finalOwner[1]).toBe('handed_off');
  }, 15_000);

  // --- Round-3 P1: Lock protection on interactive restart SSH disconnect (255) ---
  it('R3-P1: keeps remote lock active on interactive restart SSH disconnect (255) while remote restart is running, blocking concurrent deploy', () => {
    const harness = createHarness({
      domain: 'system',
      disconnectRestartWhileActive: true,
    });

    try {
      const first = runDeployInPty(harness);
      expect(first.status).toBe(255);
      expect(first.output).toContain('SSH connection dropped during interactive restart');
      expect(first.output).toContain('was NOT removed automatically');
      expect(fs.existsSync(harness.remoteLock)).toBe(true);
      const ownerLines = fs.readFileSync(path.join(harness.remoteLock, 'owner'), 'utf8').trim().split('\n');
      expect(ownerLines[1]).toBe('active');

      // Immediate second deploy MUST be blocked by lock (zero concurrent kickstart).
      const retry = runDeployInPty(harness);
      expect(retry.status).toBe(1);
      expect(retry.output).toContain('Cannot acquire deployment lock');
      const kickstarts = fs
        .readFileSync(harness.launchctlLogFile, 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('kickstart '));
      expect(kickstarts.length).toBe(1);
    } finally {
      fs.writeFileSync(harness.prepareReleaseFlagFile, 'go\n');
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(harness.bgDoneFlagFile) && Date.now() < deadline) {
        Bun.sleepSync(50);
      }
    }
    const finalOwner = fs.readFileSync(path.join(harness.remoteLock, 'owner'), 'utf8').trim().split('\n');
    expect(finalOwner[1]).toBe('handed_off');
  }, 15_000);

  // --- Override conflicts & strict Bun entrypoint parsing (same-fixture trailing-arg proof!) ---
  it('rejects NEW_ERP_DEPLOY_REPO / CONFIG conflicts, same-fixture trailing-arg bypass, unsupported Bun flags, and wrapper launchers', () => {
    const conflict = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const repoB = path.join(conflict.remoteHome, 'apps', 'other-copy', 'repo');
    fs.mkdirSync(path.dirname(repoB), { recursive: true });
    git(['clone', conflict.originRepo, repoB], conflict.root);
    git(['reset', '--hard', conflict.commit1], repoB);

    const repoConflictRes = runDeploy(conflict, [], { NEW_ERP_DEPLOY_REPO: repoB });
    expect(repoConflictRes.status).toBe(1);
    expect(repoConflictRes.stderr).toContain('conflicts with live service metadata');
    expect(git(['rev-parse', 'HEAD'], repoB)).toBe(conflict.commit1);
    expect(git(['rev-parse', 'HEAD'], conflict.remoteRepo)).toBe(conflict.commit1);

    const otherCfg = path.join(conflict.remoteAppRoot, 'private', 'other.json');
    fs.writeFileSync(otherCfg, JSON.stringify({ port: 19999, publicUrl: 'https://other.example.com/mcp' }));
    const cfgConflictRes = runDeploy(conflict, [], { NEW_ERP_DEPLOY_CONFIG: otherCfg });
    expect(cfgConflictRes.status).toBe(1);
    expect(cfgConflictRes.stderr).toContain('conflicts with live service metadata');

    // Same-fixture trailing-arg bypass: argv[0] matches exact program bun, only actual script entrypoint differs.
    const trailing = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
      buildCustomArgs: ({ bun, remoteRepo, remoteHome }) => {
        const otherScript = path.join(remoteHome, 'other.js');
        fs.writeFileSync(otherScript, 'console.log(1)\n');
        return [bun, otherScript, path.join(remoteRepo, 'scripts', 'mcp-http.js')];
      },
    });
    const trailingRes = runDeploy(trailing);
    expect(trailingRes.status).toBe(1);
    expect(trailingRes.stderr).toContain('entrypoint');
    expect(trailingRes.stderr).toContain('conflicts with target checkout');
    expect(git(['rev-parse', 'HEAD'], trailing.remoteRepo)).toBe(trailing.commit1);

    // Unsupported Bun flag (--preload) must fail.
    const badFlag = createHarness({
      domain: 'system',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
      buildCustomArgs: ({ bun, remoteRepo, remoteHome }) => {
        const evil = path.join(remoteHome, 'evil.js');
        fs.writeFileSync(evil, 'console.log(1)\n');
        return [bun, '--preload', evil, path.join(remoteRepo, 'scripts', 'mcp-http.js')];
      },
    });
    const flagRes = runDeploy(badFlag);
    expect(flagRes.status).toBe(1);
    expect(flagRes.stderr).toContain('Unsupported Bun flag');

    // Non-bun launcher wrapper name must fail.
    const wrapper = createHarness({
      domain: 'system',
      customProgramName: 'wrapper.sh',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const wrapRes = runDeploy(wrapper);
    expect(wrapRes.status).toBe(1);
    expect(wrapRes.stderr).toContain('Unsupported launcher binary');
  }, 15_000);

  // --- 3-state pre-restart check ---
  it('fails closed when pre-restart launchctl query fails and rejects unchanged PID after restart', () => {
    const queryFail = createHarness({
      domain: 'gui',
      failLaunchctlOnCallNumber: 5,
    });
    const failRes = runDeploy(queryFail);
    expect(failRes.status).toBe(1);
    expect(failRes.stderr).toContain('exit 5');
    expect(failRes.stderr).toContain(`Previous commit: ${queryFail.commit1}`);
    expect(fs.readFileSync(queryFail.launchctlLogFile, 'utf8')).not.toContain('kickstart');

    const samePid = createHarness({
      domain: 'gui',
      initialState: 'running',
      initialPid: '69361',
      keepSamePidOnRestart: true,
    });
    const sameRes = runDeploy(samePid);
    expect(sameRes.status).toBe(1);
    expect(sameRes.stderr).toContain('Health check timed out');
  }, 15_000);

  it('keeps backward compatibility with legacy gui/<uid>/ LaunchAgent (running and confirmed stopped)', () => {
    const running = createHarness({ domain: 'gui', initialState: 'running', initialPid: '51234' });
    const res1 = runDeploy(running);
    expect(res1.status).toBe(0);
    expect(res1.stdout).toContain('Restarting gui/');
    expect(res1.stdout).toContain('Service PID: 70420');
    expect(fs.readFileSync(running.launchctlLogFile, 'utf8')).toContain('kill SIGTERM gui/');

    const stopped = createHarness({ domain: 'gui', initialState: 'not running', initialPid: '' });
    const res2 = runDeploy(stopped);
    expect(res2.status).toBe(0);
    expect(res2.stdout).toContain('Starting gui/');
    expect(res2.stdout).toContain('Service PID: 70420');
    expect(fs.readFileSync(stopped.launchctlLogFile, 'utf8')).toContain('kickstart gui/');
  }, 15_000);

  it('prefers system/ when both system/ and gui/ are visible and warns about legacy LaunchAgent plist', () => {
    const both = createHarness({
      domain: 'system',
      guiLoaded: true,
      guiPlistExists: true,
      guiInitialPid: '51234',
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    const res = runDeploy(both);
    expect(res.status).toBe(0);
    expect(res.stderr).toContain('Warning: legacy LaunchAgent plist still exists');
    expect(res.stdout).toContain('system/com.aster.new-erp-mcp');
    expect(fs.readFileSync(both.guiPidFile, 'utf8')).toBe('51234');
    expect(fs.readFileSync(both.systemPidFile, 'utf8')).toBe('70420');
  }, 15_000);

  // --- Lock ownership, exit code preservation, local git failure, and shell-quoted rollback hints ---
  it('preserves original interactive restart exit code (130 and 42), cleans own lock, and preserves contended/successor locks', () => {
    const cancelled = createHarness({ domain: 'system', interactiveSudoExitCode: 130 });
    const cancelRes = runDeployInPty(cancelled);
    expect(cancelRes.status).toBe(130);
    expect(cancelRes.output).toContain(`Previous commit: ${cancelled.commit1}`);
    expect(fs.existsSync(cancelled.remoteLock)).toBe(false);

    const exit42 = createHarness({ domain: 'system', interactiveSudoExitCode: 42 });
    const res42 = runDeployInPty(exit42);
    expect(res42.status).toBe(42);
    expect(res42.output).toContain('Complete the restart manually');
    expect(res42.output).toContain(`Previous commit: ${exit42.commit1}`);
    expect(fs.existsSync(exit42.remoteLock)).toBe(false);

    const contended = createHarness({ domain: 'system' });
    fs.mkdirSync(contended.remoteLock, { recursive: true });
    fs.writeFileSync(path.join(contended.remoteLock, 'owner'), 'other-active-deploy\nactive\n');
    const contRes = runDeployInPty(contended);
    expect(contRes.status).toBe(1);
    expect(contRes.output).toContain('Cannot acquire deployment lock');
    expect(fs.readFileSync(path.join(contended.remoteLock, 'owner'), 'utf8')).toContain('other-active-deploy');
  }, 15_000);

  it('never deletes a successor deploy lock when verify times out and local EXIT trap runs', () => {
    const race = createHarness({
      domain: 'system',
      keepSamePidOnRestart: true,
      reacquireLockOnVerifyTimeout: true,
    });
    const raceRes = runDeployInPty(race);
    expect(raceRes.status).toBe(1);
    expect(fs.existsSync(race.remoteLock)).toBe(true);
    expect(fs.readFileSync(path.join(race.remoteLock, 'owner'), 'utf8')).toContain('successor-deploy-token');
  }, 15_000);

  it('fails closed when local git status errors (corrupted .git/index) without calling SSH', () => {
    const harness = createHarness({ domain: 'gui' });
    fs.writeFileSync(path.join(harness.localRepo, '.git', 'index'), 'corrupt');
    const res = runDeploy(harness);
    expect(res.status).not.toBe(0);
    expect(fs.existsSync(harness.sshLogFile)).toBe(false);
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
  }, 15_000);

  it('surfaces Previous commit, preserves exit code 71, and emits bash-valid shlex-quoted rollback command for paths with spaces and single quotes', () => {
    const instFail = createHarness({
      domain: 'system',
      omitPrintMeta: true,
      customRemoteRepoRel: "o'reilly checkout/repo",
      skipDeployStamp: true,
      bunInstallExitCode: 71,
    });
    const res = runDeployInPty(instFail, [], {
      NEW_ERP_DEPLOY_REPO: instFail.remoteRepo,
      NEW_ERP_DEPLOY_CONFIG: instFail.remoteConfig,
    });
    expect(res.status).toBe(71);
    expect(res.output).toContain(`Previous commit: ${instFail.commit1}`);
    expect(res.output).toContain('Dependency install failed (exit 71)');
    expect(fs.existsSync(instFail.remoteLock)).toBe(false);

    const match = /Roll back with: (git -C .+ reset --keep [0-9a-f]+)/.exec(res.output);
    expect(match).not.toBeNull();
    const rollbackSyntax = spawnSync('bash', ['-n', '-c', match![1]], { encoding: 'utf8' });
    expect(rollbackSyntax.status).toBe(0);
  }, 15_000);

  it('--dry-run never executes remote bun binary and never mutates remote .git/index', () => {
    const harness = createHarness({ domain: 'system' });
    const indexPath = path.join(harness.remoteRepo, '.git', 'index');
    const trackedFile = path.join(harness.remoteRepo, 'scripts', 'mcp-http.js');
    const indexBefore = sha256File(indexPath);
    const past = new Date('2024-01-01T00:00:00Z');
    fs.utimesSync(trackedFile, past, past);

    const tty = runDeployInPty(harness, ['--dry-run']);
    expect(tty.status).toBe(0);
    expect(tty.output).toContain('Dry run OK');
    expect(sha256File(indexPath)).toBe(indexBefore);
    expect(fs.existsSync(harness.bunLogFile)).toBe(false);
    expect(git(['rev-parse', 'HEAD'], harness.remoteRepo)).toBe(harness.commit1);
    expect(fs.existsSync(harness.remoteLock)).toBe(false);
  }, 15_000);

  it('handles paths with spaces and single quotes plus missing-metadata convention fallback', () => {
    const fallback = createHarness({
      domain: 'system',
      omitPrintMeta: true,
      sudoListAllowed: true,
      sudoListHasNoPasswd: true,
      sudoExecAllowed: true,
    });
    expect(runDeploy(fallback).status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], fallback.remoteRepo)).toBe(fallback.commit2);

    const quoted = createHarness({
      domain: 'system',
      omitPrintMeta: true,
      customRemoteRepoRel: "o'reilly checkout/repo",
    });
    const res = runDeployInPty(quoted, [], {
      NEW_ERP_DEPLOY_REPO: quoted.remoteRepo,
      NEW_ERP_DEPLOY_CONFIG: quoted.remoteConfig,
    });
    expect(res.status).toBe(0);
    expect(git(['rev-parse', 'HEAD'], quoted.remoteRepo)).toBe(quoted.commit2);
    expect(fs.existsSync(quoted.remoteLock)).toBe(false);
  }, 15_000);
});
