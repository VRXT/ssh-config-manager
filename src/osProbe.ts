/**
 * Finding out what system a server runs, so the right variant of a command can be chosen
 * (apt or dnf, systemd or OpenRC, sh or PowerShell).
 *
 * One read-only command line (the probe) is handed to the system's own ssh as a single
 * argument. It works whatever the login shell is: Unix shells hand the quoted part to `sh`,
 * PowerShell and cmd.exe each run their own half. The answer is framed by markers that carry a
 * fresh random word, so a greeting or a start-up file on the server cannot be mistaken for it.
 *
 * Nothing here logs in by itself, asks for a password or touches host-key trust: the caller
 * spawns ssh with `probeArgs` and `probeEnv` (BatchMode, no askpass) only after the user did
 * something that needs it. The raw answer is read in memory and dropped; what is kept is the
 * short `os=` value (`ubuntu:24.04:apt:x64:systemd:bash`).
 *
 * Free of the vscode API and of child_process, so all of it can be tested in plain node.
 */
import * as crypto from 'crypto';
import { OsFamily, OsInfo, PackageManager, PACKAGE_MANAGERS } from './scriptTypes';

// ---------------------------------------------------------------- what a probe finds

/** Everything one probe tells about a server. Only `toOsInfo` / `encodeOs` of it is meant to be stored. */
export interface RemoteOs {
  /** false: nothing usable came back (see `reason`), and nothing should be stored */
  ok: boolean;
  /**
   * '' = the whole answer arrived. `partial` = it was cut off (a slow sudo, a dropped connection);
   * with `ok` it is still good enough to use, without `ok` too little arrived. `no-shell` = the
   * server did not run the command in a normal shell.
   */
  reason: '' | 'partial' | 'no-shell';
  family: OsFamily;
  /** os-release ID in lower case; else `macos`, `windows`, `freebsd`, `openbsd`, `netbsd`, `synology`, `linux` or the lower-cased `uname -s` */
  distro: string;
  /** os-release ID_LIKE, split into words */
  idLike: string[];
  /** VERSION_ID, `rolling`, the macOS product version, the leading digits of `uname -r` on a BSD, or the Windows `a.b.build.rev` */
  version: string;
  /** the system's own name for itself: PRETTY_NAME, `macOS 15.1`, `Windows 11 (10.0.22631.4460)` */
  pretty: string;
  /** `x64`, `arm64`, `arm`, `x86`, else the lower-cased machine name */
  arch: string;
  pm: PackageManager;
  /** the package manager's program was seen on the server */
  pmFound: boolean;
  /** packages can be installed with it the usual way */
  pmSupported: boolean;
  /** why not: the system is configured as a whole (NixOS), read-only, an appliance, or no manager was found */
  pmWhy?: 'declarative' | 'immutable' | 'appliance' | 'missing';
  init: 'systemd' | 'openrc' | 'launchd' | 'rc' | 'procd' | 'runit' | 's6' | 'sysvinit' | 'windows' | 'none' | 'unknown';
  /** `sudo` = sudo exists but may ask for a password (or refuse); never stored in the config file */
  priv: 'root' | 'sudo-nopasswd' | 'sudo' | 'doas' | 'none' | 'admin' | 'user' | 'unknown';
  shell: 'sh' | 'bash' | 'zsh' | 'fish' | 'csh' | 'tcsh' | 'ksh' | 'dash' | 'ash' | 'cmd' | 'powershell' | 'pwsh' | 'other' | 'unknown';
  platform: '' | 'proxmox' | 'truenas' | 'synology' | 'unraid' | 'raspberrypi' | 'wsl' | 'container' | 'msys';
  /** which of `curl`, `wget` exist */
  tools: string[];
  /** how to call Homebrew on macOS: its full path, because a non-interactive login does not have it on the PATH */
  brew?: string;
}

/** Give up on a probe after this long; `PROBE_TIMEOUT_JUMP_MS` when the host goes through a jump host or a proxy command. */
export const PROBE_TIMEOUT_MS = 20_000;
export const PROBE_TIMEOUT_JUMP_MS = 30_000;
/** Stop reading a probe's output after this many characters: a server that floods is not answering. */
export const PROBE_MAX_OUTPUT = 1024 * 1024;
/** A detected system is looked up again after this long (30 days). */
export const OS_FRESH_MS = 30 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------- the probe

/** programs looked for with `command -v`: package managers first, then helpers and appliance tools */
const TOOLS = [
  'apt-get', 'dnf', 'yum', 'microdnf', 'tdnf', 'zypper', 'pacman', 'apk', 'xbps-install', 'opkg', 'pkg', 'pkg_add', 'pkgin', 'brew', 'nix-env',
  'rpm-ostree', 'transactional-update', 'winget', 'choco', 'scoop', 'sudo', 'doas', 'curl', 'wget', 'systemctl', 'rc-service', 'pveversion', 'midclt', 'synopkg',
];
/** files whose mere existence says something */
const MARKS = ['/etc/rpi-issue', '/etc/pve', '/etc/NIXOS', '/run/ostree-booted', '/.dockerenv'];
/** files that are printed and read here; nothing from them is ever run */
const FILES = ['/etc/os-release', '/usr/lib/os-release', '/etc.defaults/VERSION', '/etc/unraid-version'];
/** Homebrew is not on the PATH of a non-interactive login */
const BREWS = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew', '/home/linuxbrew/.linuxbrew/bin/brew'];

const NONCE = /^[A-Za-z][A-Za-z0-9]{7,31}$/;
// cmd.exe does not treat ' as a quote, so it would act on any of these inside the sh part
const SH_FORBIDDEN = /['"&|<>^%\\\n\r]/;
// the second half must read the same in PowerShell 5.1, in cmd.exe and (as dead text) in fish and csh
const PS_FORBIDDEN = /['"&|<>^%\\(){}`@,\n\r]/;

/** A fresh random word for one probe: every marker in the answer carries it. */
export function newNonce(): string {
  return 'SCM' + crypto.randomBytes(6).toString('hex');
}

/**
 * Throws when a half of the probe holds a character that some shell on the way would act on.
 * `sh`: the part inside the single quotes. `ps`: the part PowerShell and cmd.exe run.
 */
export function checkProbePart(kind: 'sh' | 'ps', text: string): void {
  if ((kind === 'sh' ? SH_FORBIDDEN : PS_FORBIDDEN).test(text)) {
    throw new Error(`forbidden character in the ${kind} part of the probe`);
  }
}

/**
 * The one command line that is sent to the server. It only reads: names, versions, which
 * programs exist. `sudo: false` leaves out the check for sudo without a password (that check
 * leaves a line in the server's auth log when it fails).
 */
export function buildProbe(nonce: string, opts?: { sudo?: boolean }): string {
  if (!NONCE.test(nonce)) {
    throw new Error('bad nonce');
  }
  const n = nonce;
  const sudo = opts?.sudo !== false;
  const sh = [
    `echo ${n}_NIX`,
    'echo k=`uname -s`', 'echo r=`uname -r`', 'echo m=`uname -m`',
    'u=`id -u`', 'echo u=$u', 'echo s=$SHELL',
    'if [ -x /usr/bin/sw_vers ]; then echo v=`/usr/bin/sw_vers -productVersion`; fi',
    'if [ -d /run/systemd/system ]; then echo i=systemd; fi',
    'if [ -r /proc/1/comm ]; then echo p=`cat /proc/1/comm`; fi',
    `for f in ${FILES.join(' ')}; do if [ -r $f ]; then echo ${n}_FILE $f; cat $f; echo; echo ${n}_EOF; fi; done`,
    `for f in ${MARKS.join(' ')}; do if [ -e $f ]; then echo f=$f; fi; done`,
    `for c in ${TOOLS.join(' ')}; do x=\`command -v $c\`; if [ x$x != x ]; then echo c=$c; fi; done`,
    `for b in ${BREWS.join(' ')}; do if [ -x $b ]; then echo b=$b; fi; done`,
    // every list above is complete: from here on, a program that was not named is really not there
    'echo z=1',
    // sudo comes last, so a slow sudo cannot cost the rest. `-l` first: unlike a plain `sudo -n true`
    // it sends no mail to the administrator when the user is not allowed to use sudo at all
    ...(sudo ? ['if [ x$u != x0 ]; then x=`command -v sudo`; if [ x$x != x ]; then if x=`sudo -n -l true`; then if sudo -n true; then echo a=sudo; fi; fi; fi; fi'] : []),
    `echo ${n}_END`,
  ].join('; ');
  checkProbePart('sh', sh);
  const win = [`echo ${n}_WIN`, 'cmd /c ver', 'cmd /c set PROCESSOR_ARCHITE', 'where.exe winget choco scoop', 'whoami /groups', `echo ${n}_END`];
  const ps = [win[0], 'echo e=$PSEdition', ...win.slice(1)].join(' ; ');
  checkProbePart('ps', ps);
  // Unix shells: `exec` replaces the shell, so nothing after the closing quote runs.
  // PowerShell: `exec` is an error, the `;` half runs, `#` starts a comment.
  // cmd.exe: everything up to `#` is one failing command, then the `&` half runs.
  return `exec sh -c '${sh}' ; ${ps} #& ${win.join(' & ')}`;
}

/**
 * The arguments for `ssh` (spawned without a shell; the probe is one argument). BatchMode: ssh
 * cannot ask for anything. Host-key checking is left exactly as the user's config has it.
 * `remoteCommandNone` is for a host with a RemoteCommand, when the user asked for the lookup.
 */
export function probeArgs(alias: string, configFile: string | undefined, probe: string, opts?: { remoteCommandNone?: boolean }): string[] {
  if (!alias || alias.startsWith('-')) {
    // ssh would read it as an option, even though `--` is passed as well
    throw new Error(`"${alias}" cannot be used as a host name: it is empty or starts with "-".`);
  }
  if (!probe) {
    throw new Error('The command to send is empty.');
  }
  return [
    ...(configFile ? ['-F', configFile] : []),
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=8',
    '-o', 'ConnectionAttempts=1',
    // an open shared connection is reused, but the probe never becomes one that lingers
    '-o', 'ControlMaster=no',
    // the host's port forwards would collide with the user's live session
    '-o', 'ClearAllForwardings=yes',
    '-o', 'ForwardAgent=no',
    '-o', 'ForwardX11=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'LogLevel=ERROR',
    '-o', 'ServerAliveInterval=5',
    '-o', 'ServerAliveCountMax=2',
    ...(opts?.remoteCommandNone ? ['-o', 'RemoteCommand=none'] : []),
    '--', alias, probe,
  ];
}

/**
 * The environment for that ssh: English messages (they are matched by `classifyProbeFailure`),
 * and no askpass window. BatchMode is not handed on to the ssh that a ProxyJump starts, so
 * without this a jump host that wants a password could pop up a window.
 *
 * `SSH_ASKPASS_REQUIRE=never` does that for OpenSSH 8.4 and later. An older ssh does not know it,
 * and with no terminal it starts its built-in askpass program whenever DISPLAY is set, so DISPLAY
 * is left out as well. `keepDisplay` keeps it: for a lookup the user asked for on a host with a
 * ProxyCommand, whose program may have to open a browser to log in.
 */
export function probeEnv(env: NodeJS.ProcessEnv, opts?: { keepDisplay?: boolean }): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    // a copy of the environment is case-sensitive even on Windows, where the names are not
    const name = key.toUpperCase();
    if (name !== 'SSH_ASKPASS' && name !== 'SSH_ASKPASS_REQUIRE' && (name !== 'DISPLAY' || opts?.keepDisplay)) {
      out[key] = value;
    }
  }
  out.LC_ALL = 'C';
  out.LANG = 'C';
  out.SSH_ASKPASS_REQUIRE = 'never';
  return out;
}

// ---------------------------------------------------------------- reading the answer

/** A file of `KEY=value` lines as os-release(5) defines it: `#` comments, one pair of quotes, nothing expanded. */
export function parseOsRelease(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split('\n')) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(raw.replace(/\r$/, ''));
    if (!m) {
      continue;
    }
    let v = m[2].trim();
    if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      v = v.slice(1, -1).replace(/\\([$"\\`])/g, '$1');
    } else if (v.length >= 2 && v.startsWith('\'') && v.endsWith('\'')) {
      v = v.slice(1, -1);
    }
    out[m[1]] = v;
  }
  return out;
}

const ARCH: Record<string, string> = {
  x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64', armv8l: 'arm', armv7l: 'arm', armv6l: 'arm', armhf: 'arm',
  i386: 'x86', i486: 'x86', i586: 'x86', i686: 'x86', x86: 'x86',
};
const archName = (machine: string | undefined): string => {
  const m = (machine ?? '').trim().toLowerCase();
  return ARCH[m] ?? m;
};

const APT = ['debian', 'ubuntu', 'raspbian', 'linuxmint', 'pop', 'kali', 'devuan', 'elementary', 'zorin', 'neon', 'parrot', 'deepin', 'armbian'];
const RPM = ['rhel', 'centos', 'rocky', 'almalinux', 'ol', 'fedora', 'amzn', 'scientific', 'eurolinux', 'cloudlinux', 'virtuozzo'];
const ZYPPER = ['opensuse', 'opensuse-leap', 'opensuse-tumbleweed', 'opensuse-slowroll', 'sles', 'sled', 'sles_sap', 'suse', 'opensuse-microos', 'opensuse-leap-micro', 'sle-micro', 'sl-micro'];
const PACMAN = ['arch', 'archarm', 'manjaro', 'endeavouros', 'cachyos', 'garuda', 'artix', 'steamos'];
/** systems whose root is read-only: packages are not installed the usual way */
const IMMUTABLE = ['opensuse-microos', 'opensuse-leap-micro', 'opensuse-aeon', 'opensuse-kalpa', 'sle-micro', 'sl-micro', 'steamos', 'flatcar', 'bottlerocket', 'talos', 'ubuntu-core'];
/** the program that proves each manager is there */
const BIN: Partial<Record<PackageManager, string>> = {
  apt: 'apt-get', dnf: 'dnf', yum: 'yum', zypper: 'zypper', pacman: 'pacman', apk: 'apk', xbps: 'xbps-install', opkg: 'opkg',
  pkg: 'pkg', pkg_add: 'pkg_add', pkgin: 'pkgin', brew: 'brew', nix: 'nix-env', winget: 'winget', choco: 'choco', scoop: 'scoop',
};
const LINUX_ORDER: PackageManager[] = ['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'xbps', 'opkg', 'nix'];
const WINDOWS_ORDER: PackageManager[] = ['winget', 'choco', 'scoop'];

function rpmManager(id: string, version: string): PackageManager {
  if (id === 'fedora') {
    return 'dnf';
  }
  if (id === 'amzn') {
    // every Amazon Linux has ID=amzn: 2 and the old 201x releases use yum, 2023 and later dnf
    return version === '2' || /^201\d/.test(version) ? 'yum' : 'dnf';
  }
  const major = parseInt(version, 10);
  return major && major < 8 ? 'yum' : 'dnf';
}

function managerOf(id: string, version: string): PackageManager | undefined {
  if (APT.includes(id)) {
    return 'apt';
  }
  if (RPM.includes(id)) {
    return rpmManager(id, version);
  }
  if (ZYPPER.includes(id)) {
    return 'zypper';
  }
  if (PACMAN.includes(id)) {
    return 'pacman';
  }
  if (id === 'alpine' || id === 'postmarketos') {
    return 'apk';
  }
  if (id === 'void') {
    return 'xbps';
  }
  if (id === 'nixos') {
    return 'nix';
  }
  if (id === 'openwrt' || id === 'lede') {
    // OpenWrt moved from opkg to apk with 25.12
    return parseInt(version, 10) >= 25 ? 'apk' : 'opkg';
  }
  return undefined;
}

/**
 * The package manager of a Linux system: the one its os-release names (ID, then each ID_LIKE
 * word in order), checked against the programs that were really found. `found: false` means
 * the expected one is named but its program was not seen.
 */
export function pickLinuxPm(id: string, idLike: string[], version: string, have: ReadonlySet<string>): { pm: PackageManager; found: boolean } {
  let want = managerOf(id, version);
  for (const like of idLike) {
    if (want) {
      break;
    }
    want = managerOf(like, version);
  }
  const has = (pm: PackageManager) => have.has(BIN[pm] ?? '');
  if (want && has(want)) {
    return { pm: want, found: true };
  }
  if (want === 'dnf' && has('yum')) {
    return { pm: 'yum', found: true };
  }
  if (want === 'yum' && has('dnf')) {
    return { pm: 'dnf', found: true };
  }
  const seen = LINUX_ORDER.find(has);
  if (seen) {
    return { pm: seen, found: true };
  }
  return { pm: want ?? 'unknown', found: false };
}

const SHELLS: RemoteOs['shell'][] = ['bash', 'zsh', 'fish', 'tcsh', 'csh', 'dash', 'ash', 'sh'];
function shellName(file: string | undefined): RemoteOs['shell'] {
  const base = ((file ?? '').split('/').pop() ?? '').toLowerCase();
  const known = SHELLS.find(s => s === base);
  if (known) {
    return known;
  }
  if (base.includes('ksh')) {
    return 'ksh';
  }
  return base ? 'other' : 'unknown';
}

/** Windows names itself by build number; client and server editions share some builds. */
function windowsName(version: string): string {
  const build = parseInt(version.split('.')[2] ?? '', 10);
  if (!/^10\.0\./.test(version) || !build) {
    return 'Windows';
  }
  if (build === 14393) {
    return 'Windows Server 2016 / Windows 10';
  }
  if (build === 17763) {
    return 'Windows Server 2019 / Windows 10';
  }
  if (build === 20348) {
    return 'Windows Server 2022';
  }
  if (build === 25398) {
    return 'Windows Server 23H2';
  }
  if (build === 26100) {
    return 'Windows 11 / Windows Server 2025';
  }
  return build >= 22000 ? 'Windows 11' : 'Windows 10';
}

const blank = (reason: RemoteOs['reason']): RemoteOs => ({
  ok: false, reason, family: 'unknown', distro: '', idLike: [], version: '', pretty: '', arch: '', pm: 'unknown', pmFound: false, pmSupported: false,
  init: 'unknown', priv: 'unknown', shell: 'unknown', platform: '', tools: [],
});

interface Frame {
  kind: 'nix' | 'win';
  /** the lines between the begin marker and the end marker (or the end of what arrived) */
  body: string[];
  /** the end marker arrived */
  complete: boolean;
}

/** Cuts our block out of everything the server printed. Colour codes and window-title codes are dropped first. */
function frame(stdout: string, nonce: string): Frame | undefined {
  if (!nonce || !stdout.includes(nonce)) {
    return undefined;
  }
  const lines = stdout
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split('\n')
    .map(l => l.replace(/\r$/, ''));
  // ends-with: output of a start-up file that has no newline at its end shares the line
  const at = (tag: string) => lines.findIndex(l => l.trimEnd().endsWith(`${nonce}_${tag}`));
  const nix = at('NIX');
  const from = nix >= 0 ? nix : at('WIN');
  if (from < 0) {
    return undefined;
  }
  const end = lines.findIndex((l, i) => i > from && l.trim() === `${nonce}_END`);
  const body = lines.slice(from + 1, end < 0 ? lines.length : end);
  if (end < 0 && body.length > 0 && !stdout.endsWith('\n')) {
    // cut off in the middle of a line: half a word (`k=Lin`, `c=apt`) must not be read as a whole one
    body.pop();
  }
  return { kind: nix >= 0 ? 'nix' : 'win', body, complete: end >= 0 };
}

/** True once the end marker of this probe has arrived: the caller can stop waiting and end ssh. */
export function hasEnd(stdout: string, nonce: string): boolean {
  if (!nonce || !stdout.includes(`${nonce}_END`)) {
    return false;
  }
  return frame(stdout, nonce)?.complete === true;
}

/**
 * Reads what the probe printed (stdout only). Never throws: output that is not ours gives
 * `{ ok: false, reason: 'no-shell' }`. An answer that was cut off is used as far as it is safe:
 * what was seen counts, what was not seen is unknown rather than absent.
 */
export function parseProbe(stdout: string, nonce: string): RemoteOs {
  const f = frame(String(stdout ?? ''), nonce);
  if (!f) {
    return blank('no-shell');
  }
  return f.kind === 'nix' ? parseNix(f.body, nonce, f.complete) : parseWin(f.body, f.complete);
}

function parseWin(body: string[], complete: boolean): RemoteOs {
  const text = body.join('\n');
  // the word "Version" is translated, the brackets and the number are not
  const version = /Microsoft Windows \[[^\]]*?(\d+\.\d+\.\d+(?:\.\d+)?)\]/.exec(text)?.[1] ?? '';
  const env = parseOsRelease(text);
  // a 32-bit shell on 64-bit Windows reports the real machine in the second variable
  const machine = env.PROCESSOR_ARCHITEW6432 || env.PROCESSOR_ARCHITECTURE || '';
  if (!version && !machine) {
    // a restricted Unix shell refused `exec` and then ran the Windows half as nonsense
    return blank('no-shell');
  }
  const o = blank(complete ? '' : 'partial');
  const have = new Set([...text.matchAll(/[\\/](winget|choco|scoop)\.(?:exe|cmd|bat|ps1)\s*$/gim)].map(m => m[1].toLowerCase()));
  const pm = WINDOWS_ORDER.find(p => have.has(p));
  // `whoami` runs after `where.exe`: once its list is there, a manager that was not named is not installed
  const groups = /S-1-\d+-\d+/.test(text);
  o.ok = complete || groups || !!pm;
  o.family = 'windows';
  o.distro = 'windows';
  o.version = version;
  o.pretty = windowsName(version) + (version ? ` (${version})` : '');
  o.arch = archName(machine);
  o.pm = pm ?? 'unknown';
  o.pmFound = !!pm;
  o.pmSupported = !!pm;
  if (!pm) {
    o.pmWhy = 'missing';
  }
  o.init = 'windows';
  // elevated = the session's integrity level is High or System; the SIDs read the same in every language
  o.priv = /S-1-16-(12288|16384)\b/.test(text) ? 'admin' : complete || /S-1-16-\d+/.test(text) ? 'user' : 'unknown';
  o.shell = 'e' in env ? (env.e === 'Core' ? 'pwsh' : 'powershell') : 'cmd';
  return o;
}

function parseNix(body: string[], nonce: string, complete: boolean): RemoteOs {
  const kv: Record<string, string> = {};
  const have = new Set<string>();
  const marks = new Set<string>();
  const brews: string[] = [];
  const files: Record<string, string> = {};
  for (let i = 0; i < body.length; i++) {
    const line = body[i];
    const head = line.trim();
    if (head.startsWith(`${nonce}_FILE `)) {
      const stop = body.findIndex((x, j) => j > i && x.trim() === `${nonce}_EOF`);
      const to = stop < 0 ? body.length : stop;
      files[head.slice(nonce.length + 6).trim()] = body.slice(i + 1, to).join('\n');
      i = to;
      continue;
    }
    const m = /^([a-z])=(.*)$/.exec(line);
    if (!m) {
      continue;
    }
    const v = m[2].trim();
    if (m[1] === 'c') {
      have.add(v);
    } else if (m[1] === 'f') {
      marks.add(v);
    } else if (m[1] === 'b') {
      brews.push(v);
    } else if (!(m[1] in kv)) {
      kv[m[1]] = v;
    }
  }
  const k = kv.k;
  if (!k) {
    return blank('no-shell');
  }
  // every list was printed in full: a program that is not named is really not on the server
  const listed = complete || 'z' in kv;
  const o = blank(complete ? '' : 'partial');
  o.ok = true;
  const osr = parseOsRelease(files['/etc/os-release'] ?? files['/usr/lib/os-release'] ?? '');
  const id = (osr.ID ?? '').toLowerCase();
  const release = kv.r ?? '';
  o.idLike = (osr.ID_LIKE ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  o.arch = archName(kv.m);
  o.shell = shellName(kv.s);
  o.tools = ['curl', 'wget'].filter(t => have.has(t));
  o.priv = kv.u === '0' ? 'root' : kv.a === 'sudo' ? 'sudo-nopasswd' : have.has('sudo') ? 'sudo' : have.has('doas') ? 'doas' : listed ? 'none' : 'unknown';
  const setPm = (pm: PackageManager, found: boolean, why?: RemoteOs['pmWhy']) => {
    o.pm = pm;
    o.pmFound = found;
    o.pmSupported = found && !why;
    o.pmWhy = o.pmSupported ? undefined : why ?? 'missing';
    if (!found && !listed) {
      // cut off before the lists were complete: "not found" would be a guess, and a wrong one would be stored
      o.ok = false;
    }
  };

  if (/^(MINGW|MSYS|CYGWIN)/i.test(k)) {
    // Git Bash as the login shell of a Windows server: `MINGW64_NT-10.0-22631`
    const m = /-(\d+\.\d+)-(\d+)/.exec(k);
    const pm = WINDOWS_ORDER.find(p => have.has(p));
    o.family = 'windows';
    o.distro = 'windows';
    o.version = m ? `${m[1]}.${m[2]}` : '';
    o.pretty = `${windowsName(o.version)} (${k.split('-')[0].replace(/_NT$/i, '')})`;
    o.init = 'windows';
    o.priv = 'unknown';
    o.platform = 'msys';
    setPm(pm ?? 'unknown', !!pm);
    return o;
  }
  if (k === 'Darwin') {
    const found = brews.length > 0 || have.has('brew');
    o.family = 'macos';
    o.distro = 'macos';
    o.version = kv.v ?? '';
    o.pretty = 'macOS' + (kv.v ? ' ' + kv.v : '');
    o.init = 'launchd';
    o.brew = brews[0] ?? (have.has('brew') ? 'brew' : undefined);
    setPm('brew', found);
    return o;
  }
  if (k === 'FreeBSD' || k === 'OpenBSD' || k === 'NetBSD') {
    o.family = k === 'FreeBSD' ? 'freebsd' : k === 'OpenBSD' ? 'openbsd' : 'netbsd';
    o.distro = id || o.family;
    o.version = osr.VERSION_ID || (/^\d+(?:\.\d+)*/.exec(release)?.[0] ?? '');
    o.pretty = osr.PRETTY_NAME || `${k} ${release}`.trim();
    o.init = 'rc';
    const pm: PackageManager = k === 'FreeBSD' ? 'pkg' : k === 'OpenBSD' ? 'pkg_add' : have.has('pkgin') ? 'pkgin' : 'pkg_add';
    if (have.has('midclt')) {
      o.platform = 'truenas';
    }
    setPm(pm, have.has(BIN[pm] ?? ''), o.platform === 'truenas' ? 'appliance' : undefined);
    return o;
  }
  if (k !== 'Linux') {
    // SunOS, AIX, VMkernel, Haiku, DragonFly: reachable and it has a shell, but nothing here knows its packages
    o.distro = k.toLowerCase();
    o.version = release;
    o.pretty = `${k} ${release}`.trim();
    o.pmWhy = 'missing';
    // nothing more is expected of it, but a cut-off answer may lack the lines that were read above
    o.ok = listed;
    return o;
  }

  o.family = 'linux';
  const syno = parseOsRelease(files['/etc.defaults/VERSION'] ?? '');
  const unraid = parseOsRelease(files['/etc/unraid-version'] ?? '');
  o.distro = id || (have.has('synopkg') || syno.productversion ? 'synology' : 'linux');
  o.version = osr.VERSION_ID || (osr.BUILD_ID === 'rolling' ? 'rolling' : '') || syno.productversion || '';
  o.pretty = osr.PRETTY_NAME
    || [osr.NAME, osr.VERSION].filter(Boolean).join(' ')
    || (o.distro === 'synology' ? `Synology DSM ${o.version}`.trim() : `Linux ${release}`.trim());
  o.platform = have.has('pveversion') || marks.has('/etc/pve') ? 'proxmox'
    : have.has('midclt') ? 'truenas'
    : o.distro === 'synology' ? 'synology'
    : unraid.version !== undefined ? 'unraid'
    : marks.has('/etc/rpi-issue') ? 'raspberrypi'
    : /microsoft/i.test(release) ? 'wsl'
    : marks.has('/.dockerenv') ? 'container'
    : '';
  if (o.platform === 'unraid' && unraid.version) {
    o.version = unraid.version;
    o.pretty = `Unraid ${unraid.version}`;
  }
  const p = kv.p ?? '';
  o.init = kv.i === 'systemd' || p === 'systemd' ? 'systemd'
    : p === 'procd' ? 'procd'
    : /^runit/.test(p) ? 'runit'
    : /^s6-/.test(p) ? 's6'
    : p === 'openrc-init' || have.has('rc-service') ? 'openrc'
    : p === 'init' ? 'sysvinit'
    // process 1 is something else: a container that runs one program
    : p ? 'none'
    : 'unknown';
  const pick = pickLinuxPm(o.distro, o.idLike, o.version, have);
  const immutable = IMMUTABLE.includes(o.distro) || marks.has('/run/ostree-booted') || (have.has('transactional-update') && /micro|aeon|kalpa/.test(o.distro));
  const why: RemoteOs['pmWhy'] = pick.pm === 'nix' || marks.has('/etc/NIXOS') ? 'declarative'
    : immutable ? 'immutable'
    : o.platform === 'truenas' || o.platform === 'synology' || o.platform === 'unraid' ? 'appliance'
    : undefined;
  setPm(pick.pm, pick.found, why);
  return o;
}

// ---------------------------------------------------------------- when it did not work

export type ProbeFailure = 'no-ssh' | 'remote-command' | 'auth' | 'hostkey' | 'hostkey-changed' | 'unreachable' | 'timeout' | 'no-shell';

/**
 * Why a probe gave nothing, or undefined when it did give a usable answer (whatever ssh's exit
 * code was: a server can exit with 255 itself). `r` is the finished ssh: `error` is 'ENOENT'
 * when ssh is not installed and 'TIMEOUT' when it was stopped for taking too long.
 */
export function classifyProbeFailure(r: { code: number | undefined; stderr: string; error?: string; stdout: string }, nonce: string): ProbeFailure | undefined {
  if (r.error === 'ENOENT') {
    return 'no-ssh';
  }
  const parsed = parseProbe(r.stdout, nonce);
  if (parsed.ok) {
    return undefined;
  }
  const err = r.stderr ?? '';
  if (/Cannot execute command-line and remote command/.test(err)) {
    return 'remote-command';
  }
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(err)) {
    return 'hostkey-changed';
  }
  if (/Host key verification failed|No \S+ host key is known/.test(err)) {
    return 'hostkey';
  }
  if (/Permission denied \(|Too many authentication failures|agent refused operation|signing failed|UNPROTECTED PRIVATE KEY FILE/.test(err)) {
    return 'auth';
  }
  if (
    /Could not resolve hostname|Connection refused|timed out|No route to host|Network is unreachable|Host is down/i.test(err)
    || /kex_exchange_identification|Connection closed by|Connection reset by|stdio forwarding (?:request )?failed|not responding|Broken pipe/i.test(err)
  ) {
    return 'unreachable';
  }
  if (r.error === 'TIMEOUT' || r.code === undefined || parsed.reason === 'partial') {
    // it began to answer, or never finished: worth another try later, not proof of a limited shell
    return 'timeout';
  }
  if (r.code === 255 && err.trim() !== '' && parsed.reason === 'no-shell' && !r.stdout.includes(nonce)) {
    // 255 with a message and nothing of ours on stdout is ssh's own failure (a config error, no
    // common cipher): the server was never asked, so this says nothing about its shell
    return 'unreachable';
  }
  return 'no-shell';
}

/** One or two plain sentences for the user: what happened and what to do. */
export function probeFailureText(f: ProbeFailure, alias: string): string {
  switch (f) {
    case 'no-ssh':
      return 'The ssh program was not found on this computer. Install the OpenSSH client and try again.';
    case 'remote-command':
      return `${alias} runs its own command when you connect (RemoteCommand), so its system is not looked up automatically. Use Detect System to look it up anyway, or Set System… to choose it yourself.`;
    case 'auth':
      // "Permission denied (publickey)" is also what ssh says when the server has no use for the key that was offered
      return `Logging in to ${alias} needs a password or a key passphrase, or the server refused your key, so its system could not be looked up in the background. Choose it yourself with Set System…, or add your key to the SSH agent and use Detect System.`;
    case 'hostkey':
      return `This computer has never connected to ${alias}, so it has not confirmed the server’s identity yet. Connect once in a terminal and answer "yes" after checking the fingerprint, then use Detect System.`;
    case 'hostkey-changed':
      return `The identity of ${alias} is different from the one this computer remembers, so nothing was sent to it. Use Test Connection… to see why and what to do.`;
    case 'unreachable':
      return `${alias} could not be reached. It may be off, a firewall or a jump host may be in the way, or a VPN you need may be off.`;
    case 'timeout':
      return `${alias} did not answer in time. Use Detect System to try again, or Set System… to choose it yourself.`;
    case 'no-shell':
      return `${alias} does not give a normal shell: it may be a network device, or an account that is limited to one command. Scripts cannot run on it.`;
  }
}

/**
 * How long to wait before the same host is probed again by itself. Infinity = not by itself:
 * only when the user asks (Detect System), the host's entry changed (see `targetKey`), or the
 * user has connected to the host since (see `forgetOnConnect`).
 */
export function retryAfterMs(f: ProbeFailure): number {
  switch (f) {
    case 'no-ssh':
    case 'unreachable':
    case 'timeout':
      return 10 * 60 * 1000;
    case 'no-shell':
      return 24 * 60 * 60 * 1000;
    case 'auth':
    case 'hostkey':
    case 'hostkey-changed':
    case 'remote-command':
      return Number.POSITIVE_INFINITY;
  }
}

/** A failed login is not tried again within this time, however often the user connects (10 minutes). */
export const AUTH_RETRY_MS = 10 * 60 * 1000;

/**
 * True when a remembered failure should be forgotten because the user has just opened a terminal
 * to the host from here, so that the next look at the host tries once more. `ageMs` is how long
 * ago the failure happened.
 *
 * An unknown or changed host key is what that terminal is there to settle (the user answers
 * "yes", or repairs the entry), and a new try that fails the same way ends before any login. A
 * refused login may be cured too (the key was added to the agent, or the terminal left a shared
 * connection open), but on a server that wants a password every new try is one more failed login
 * in its log, and newer servers slow down a computer that fails often: so only after a while.
 */
export function forgetOnConnect(f: ProbeFailure, ageMs: number): boolean {
  switch (f) {
    case 'hostkey':
    case 'hostkey-changed':
      return true;
    case 'auth':
      return ageMs >= AUTH_RETRY_MS;
    default:
      // these are tried again by themselves after a while, or (a RemoteCommand) never without being asked
      return false;
  }
}

/** A lookup that failed on the server's key right after the user connected is tried again once the failure is this old (15 seconds)… */
export const KEY_RETRY_MS = 15 * 1000;
/** …for this long after the terminal was opened (10 minutes). */
export const KEY_RETRY_FOR_MS = 10 * 60 * 1000;

/**
 * True when a failure that was remembered AFTER the user opened a terminal to the host is worth
 * another try by itself. ssh asks about an unknown key in that terminal, and a look at the host
 * while the question is still open fails on the key once more; without this, that second failure
 * would stay until the next connect. `failAgeMs` is how long ago the lookup failed, `connectAgeMs`
 * how long ago the terminal was opened.
 */
export function retryAfterConnect(f: ProbeFailure, failAgeMs: number, connectAgeMs: number): boolean {
  if (f !== 'hostkey' && f !== 'hostkey-changed') {
    return false;
  }
  return failAgeMs <= connectAgeMs && failAgeMs >= KEY_RETRY_MS && connectAgeMs <= KEY_RETRY_FOR_MS;
}

// ---------------------------------------------------------------- the stored value

/**
 * What `uname -s` says on systems that are neither Linux nor one of the families with their own
 * name, as it is stored (`OS/390` is kept as `os390`; `windows_nt` is a busybox shell on Windows).
 */
const OTHER_UNIX = ['sunos', 'aix', 'dragonfly', 'haiku', 'vmkernel', 'hp-ux', 'qnx', 'minix', 'gnu', 'os400', 'os390', 'irix', 'irix64', 'osf1', 'sco_sv', 'unixware', 'interix', 'windows_nt'];
const BSD_BY_PM: Partial<Record<PackageManager, OsFamily>> = { pkg: 'freebsd', pkg_add: 'openbsd', pkgin: 'netbsd' };
/** other ways people write a manager's name by hand */
const PM_ALIASES: Record<string, PackageManager> = {
  'apt-get': 'apt', aptitude: 'apt', dnf5: 'dnf', 'xbps-install': 'xbps', 'nix-env': 'nix', homebrew: 'brew', chocolatey: 'choco',
};

const clean = (s: string | undefined): string => (s ?? '').toLowerCase().replace(/[^a-z0-9._+-]/g, '').slice(0, 40);
const known = (s: string | undefined): string => (s === 'unknown' ? '' : clean(s));
/** a system's name as it is stored: `decodeOs` wants a letter or a digit first, so an odd `ID=-x` loses its dash */
const cleanId = (s: string | undefined): string => clean((s ?? '').toLowerCase().replace(/^[^a-z0-9]+/, ''));

/**
 * The part of a probe's result that is kept: enough to choose a command, nothing that says who
 * may become root. The Windows version is cut to `major.minor.build`.
 */
export function toOsInfo(r: RemoteOs): OsInfo {
  return {
    family: r.family,
    distro: cleanId(r.distro),
    version: clean(r.family === 'windows' ? r.version.split('.').slice(0, 3).join('.') : r.version),
    pm: r.pm,
    pmSupported: r.pmSupported,
    arch: clean(r.arch),
    init: known(r.init),
    shell: known(r.shell),
    platform: clean(r.platform),
  };
}

/**
 * The host's `os=` value: `<distro>:<version>:<pm>[!][:<arch>[:<init>[:<shell>[:<platform>]]]]`.
 * `!` = the manager is known but must not be used to install. Empty fields at the end are
 * dropped. '' for a probe that failed: nothing is written then.
 */
export function encodeOs(r: RemoteOs | OsInfo): string {
  if ('ok' in r && !r.ok) {
    return '';
  }
  const distro = cleanId(r.distro);
  if (!distro) {
    return '';
  }
  const version = r.family === 'windows' ? r.version.split('.').slice(0, 3).join('.') : r.version;
  const pm = (PACKAGE_MANAGERS as readonly string[]).includes(r.pm) ? r.pm : 'unknown';
  const fields = [distro, clean(version), pm + (r.pmSupported && pm !== 'unknown' ? '' : '!'), clean(r.arch), known(r.init), known(r.shell), clean(r.platform)];
  while (fields.length > 3 && !fields[fields.length - 1]) {
    fields.pop();
  }
  return fields.join(':');
}

/**
 * Reads an `os=` value back. Tolerant, because the value may have been typed by hand or written
 * by another version: three fields are enough, capitals are accepted, a manager that is not
 * known becomes `unknown`. Anything that does not have the shape gives undefined.
 */
export function decodeOs(value: string | undefined): OsInfo | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const f = value.trim().toLowerCase().split(':');
  if (f.length < 3 || !/^[a-z0-9][a-z0-9._+-]{0,39}$/.test(f[0]) || !/^[a-z0-9._+-]{0,40}!?$/.test(f[2])) {
    return undefined;
  }
  if ([f[1], ...f.slice(3, 7)].some(x => !/^[a-z0-9._+-]{0,40}$/.test(x))) {
    return undefined;
  }
  const barred = f[2].endsWith('!');
  const name = barred ? f[2].slice(0, -1) : f[2];
  const pm: PackageManager = PM_ALIASES[name] ?? ((PACKAGE_MANAGERS as readonly string[]).includes(name) ? (name as PackageManager) : 'unknown');
  const distro = f[0];
  const family: OsFamily = distro === 'macos' || distro === 'windows' || distro === 'freebsd' || distro === 'openbsd' || distro === 'netbsd' ? distro
    : BSD_BY_PM[pm] ?? (OTHER_UNIX.includes(distro) ? 'unknown' : 'linux');
  return {
    family,
    distro,
    version: f[1],
    pm,
    pmSupported: pm !== 'unknown' && !barred,
    arch: f[3] ?? '',
    init: f[4] ?? '',
    shell: f[5] ?? '',
    platform: f[6] ?? '',
  };
}

// ---------------------------------------------------------------- names for people

const DISTRO_NAMES: Record<string, string> = {
  ubuntu: 'Ubuntu', debian: 'Debian', raspbian: 'Raspberry Pi OS', linuxmint: 'Linux Mint', pop: 'Pop!_OS', kali: 'Kali Linux', devuan: 'Devuan',
  elementary: 'elementary OS', zorin: 'Zorin OS', neon: 'KDE neon', parrot: 'Parrot OS', deepin: 'deepin', armbian: 'Armbian', 'ubuntu-core': 'Ubuntu Core',
  rhel: 'RHEL', centos: 'CentOS', rocky: 'Rocky Linux', almalinux: 'AlmaLinux', fedora: 'Fedora', amzn: 'Amazon Linux', ol: 'Oracle Linux',
  scientific: 'Scientific Linux', eurolinux: 'EuroLinux', cloudlinux: 'CloudLinux', virtuozzo: 'Virtuozzo',
  opensuse: 'openSUSE', 'opensuse-leap': 'openSUSE Leap', 'opensuse-tumbleweed': 'openSUSE Tumbleweed', 'opensuse-slowroll': 'openSUSE Slowroll',
  'opensuse-microos': 'openSUSE MicroOS', 'opensuse-leap-micro': 'openSUSE Leap Micro', 'opensuse-aeon': 'openSUSE Aeon', 'opensuse-kalpa': 'openSUSE Kalpa',
  sles: 'SLES', sled: 'SLED', sles_sap: 'SLES for SAP', suse: 'SUSE', 'sle-micro': 'SLE Micro', 'sl-micro': 'SLE Micro',
  arch: 'Arch Linux', archarm: 'Arch Linux ARM', manjaro: 'Manjaro', endeavouros: 'EndeavourOS', cachyos: 'CachyOS', garuda: 'Garuda Linux', artix: 'Artix Linux',
  steamos: 'SteamOS', alpine: 'Alpine', postmarketos: 'postmarketOS', void: 'Void Linux', nixos: 'NixOS', openwrt: 'OpenWrt', lede: 'LEDE',
  gentoo: 'Gentoo', slackware: 'Slackware', flatcar: 'Flatcar', bottlerocket: 'Bottlerocket', talos: 'Talos Linux', photon: 'Photon OS', linux: 'Linux',
  synology: 'Synology DSM', macos: 'macOS', windows: 'Windows', freebsd: 'FreeBSD', openbsd: 'OpenBSD', netbsd: 'NetBSD',
  sunos: 'SunOS', aix: 'AIX', dragonfly: 'DragonFly BSD', haiku: 'Haiku',
};
const PLATFORM_NAMES: Record<string, string> = { proxmox: 'Proxmox VE', truenas: 'TrueNAS', wsl: 'WSL', container: 'container', msys: 'Git Bash' };

/** `15.1.1` reads as `15.1`; a version that is not a number (`rolling`) is not shown */
const shortVersion = (v: string): string => /^\d+(?:\.\d+)?/.exec(v)?.[0] ?? '';

/** The system in a few words: `Ubuntu 24.04`, `Rocky Linux 9.4`, `macOS 15.1`, `Windows 11`, `Debian 12 (Proxmox VE)`. */
export function osLabel(os: OsInfo): string {
  let name = DISTRO_NAMES[os.distro] ?? (os.distro ? os.distro.charAt(0).toUpperCase() + os.distro.slice(1) : 'Unknown system');
  let version = shortVersion(os.version);
  if (os.family === 'windows') {
    name = os.version ? windowsName(os.version) : 'Windows';
    version = name === 'Windows' ? version : '';
  } else if (os.platform === 'unraid') {
    // the version is Unraid's own; the system underneath does not matter to the user
    name = 'Unraid';
  } else if (os.platform === 'raspberrypi' && (os.distro === 'debian' || os.distro === 'raspbian')) {
    // the 64-bit Raspberry Pi OS calls itself Debian
    name = 'Raspberry Pi OS';
  }
  const label = version ? `${name} ${version}` : name;
  const on = PLATFORM_NAMES[os.platform];
  return on ? `${label} (${on})` : label;
}

/** The label with the package manager and the processor type: `Ubuntu 24.04 · apt · x64`. */
export function osDetail(os: OsInfo): string {
  return [osLabel(os), os.pm === 'unknown' ? '' : os.pm, os.arch].filter(Boolean).join(' · ');
}

/**
 * The choices of "Set System…", for a server whose system cannot be looked up. Each `value` is
 * an `os=` value. Systems are separate entries where the difference changes how an app is
 * installed (Ubuntu and Debian use different repositories; Fedora has no EPEL).
 *
 * A value names the system the server itself would name (the ID in its os-release), never the one
 * it is built on: a recipe written for Ubuntu or Debian only builds its repository address from
 * the server's own name and release, which does not exist for Linux Mint or Kali. `linux` stands
 * for the rest and gets the system's own packages only. The login shell is left out: nobody can
 * know it by choosing from a list (a Windows server starts cmd.exe unless it was set up otherwise).
 */
export const MANUAL_SYSTEMS: { label: string; detail?: string; value: string }[] = [
  { label: 'Ubuntu (apt)', detail: 'Also Kubuntu, Xubuntu and the other official flavours', value: 'ubuntu::apt::systemd' },
  { label: 'Debian (apt)', detail: 'Also Proxmox VE and the 64-bit Raspberry Pi OS', value: 'debian::apt::systemd' },
  { label: 'Linux Mint (apt)', value: 'linuxmint::apt::systemd' },
  { label: 'Pop!_OS (apt)', value: 'pop::apt::systemd' },
  { label: 'Kali (apt)', value: 'kali::apt::systemd' },
  { label: 'Raspberry Pi OS 32-bit (apt)', value: 'raspbian::apt::systemd' },
  { label: 'Other system built on Debian or Ubuntu (apt)', detail: 'Zorin OS, elementary OS, KDE neon and others', value: 'linux::apt::systemd' },
  { label: 'RHEL / Rocky / AlmaLinux (dnf)', detail: 'Version 8 and later, also CentOS Stream and Oracle Linux', value: 'rhel::dnf::systemd' },
  { label: 'Fedora (dnf)', value: 'fedora::dnf::systemd' },
  { label: 'Amazon Linux 2023 (dnf)', value: 'amzn:2023:dnf::systemd' },
  { label: 'CentOS 7 / RHEL 7 (yum)', value: 'centos:7:yum::systemd' },
  { label: 'Amazon Linux 2 (yum)', value: 'amzn:2:yum::systemd' },
  { label: 'openSUSE / SLES (zypper)', value: 'opensuse-leap::zypper::systemd' },
  { label: 'Arch / Manjaro (pacman)', value: 'arch::pacman::systemd' },
  { label: 'Alpine (apk)', value: 'alpine::apk::openrc' },
  { label: 'Void (xbps)', value: 'void::xbps::runit' },
  { label: 'OpenWrt 24 and older (opkg)', value: 'openwrt::opkg::procd' },
  { label: 'OpenWrt 25.12 and later (apk)', value: 'openwrt:25.12:apk::procd' },
  { label: 'macOS (Homebrew)', value: 'macos::brew::launchd' },
  { label: 'FreeBSD (pkg)', value: 'freebsd::pkg::rc' },
  { label: 'OpenBSD (pkg_add)', value: 'openbsd::pkg_add::rc' },
  { label: 'Windows (winget)', detail: 'Windows 10, Windows 11 and Windows Server 2025', value: 'windows::winget::windows' },
  { label: 'Windows (Chocolatey)', detail: 'Windows Server 2022 and older, with Chocolatey installed', value: 'windows::choco::windows' },
];

// ---------------------------------------------------------------- noticing a stale value

/**
 * A short fingerprint of where a host really points (from `ssh -G`: hostname, user, port,
 * proxyjump). When it changes, the stored system belongs to another server and is looked up
 * again. A hash, so that no address or user name is stored next to it.
 */
export function targetKey(effective: { hostname?: string; user?: string; port?: string; proxyjump?: string }): string {
  const jump = (effective.proxyjump ?? '').trim();
  const parts = [
    (effective.hostname ?? '').trim().toLowerCase(),
    (effective.user ?? '').trim(),
    (effective.port ?? '').trim() || '22',
    jump.toLowerCase() === 'none' ? '' : jump,
  ];
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);
}
