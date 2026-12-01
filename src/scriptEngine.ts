/**
 * How a script gets to a server and runs there: which text fits the server's system, what the
 * `{{name}}` marks become, how the text is wrapped (root, another user, "stay" or "close") and how
 * all of it travels as ONE line that every login shell and every local shell leaves alone.
 *
 * The line is `exec sh -c 'trap : INT; echo <BASE64> | (base64 -d …) | sh; exit 0'`. The base64
 * holds the payload, a POSIX sh program. The line has none of `" $ backtick \ ! %` and no line
 * break, so it can be one argument of ssh (no local shell at all), sit inside plain double quotes
 * in any local shell, or be typed into an open session.
 *
 * Free of the vscode API so it can be tested in plain node, where the shell text is really run.
 */
import * as vm from 'vm';
import { INIT_KEYS, OS_FAMILIES, PACKAGE_MANAGERS } from './scriptTypes';
import type { OsFamily, OsInfo, Placeholder, RunMode, Script, ScriptConfirm, ScriptRunSetting } from './scriptTypes';

// ---------------------------------------------------------------- limits

/** The most text one script may hold (its command plus every per-system text), in bytes. */
export const MAX_SCRIPT_BYTES = 64 * 1024;

/** Windows starts a program with one command line of at most 32 767 characters; ssh and its options need some of it. */
const WINDOWS_LOCAL_LINE = 30_000;
/** Linux refuses a single argument of 128 KiB or more, and the line is one argument of the server's shell. */
const REMOTE_LINE = 128_000;
/** cmd.exe, the default shell of a Windows server, reads at most 8191 characters. */
const WINDOWS_CMD_LINE = 8000;
const WINDOWS_POWERSHELL_LINE = 32_000;

type RemoteShell = { family?: OsFamily; shell?: string };

const isPowerShell = (shell: string | undefined) => shell === 'powershell' || shell === 'pwsh';

/**
 * Why a line cannot be sent, in plain words, or undefined when it can. `localPlatform` is
 * `process.platform` of this computer; `os` is what is known about the server.
 */
export function lineProblem(line: string, localPlatform: string, os?: RemoteShell): string | undefined {
  if (localPlatform === 'win32' && line.length > WINDOWS_LOCAL_LINE) {
    return 'This script is too long to send from a Windows computer in one step. Shorten it, or save it as a file on the server and run that file.';
  }
  if (os?.family === 'windows' && line.length > (isPowerShell(os.shell) ? WINDOWS_POWERSHELL_LINE : WINDOWS_CMD_LINE)) {
    return 'This script is too long for a Windows server to take in one step. Shorten it, or save it as a .ps1 file on the server and run that file.';
  }
  if (line.length > REMOTE_LINE) {
    return 'This script is too long to send in one step. Shorten it, or save it as a file on the server and run that file.';
  }
  return undefined;
}

/** True when the line is longer than this computer (or the server) can take. */
export function lineTooLong(line: string, localPlatform: string, os?: RemoteShell): boolean {
  return lineProblem(line, localPlatform, os) !== undefined;
}

// ---------------------------------------------------------------- variant choice

/** Every key a script's `variants` may use, in the order the editor lists them. `default` is the script's own `body`. */
export const VARIANT_KEYS: readonly string[] = [
  ...PACKAGE_MANAGERS.filter(p => p !== 'unknown'),
  ...INIT_KEYS,
  ...OS_FAMILIES.filter(f => f !== 'unknown'),
  'default',
];

/** What each variant key means, for the editor and for messages. */
export const VARIANT_LABELS: Readonly<Record<string, string>> = {
  apt: 'Debian / Ubuntu (apt)',
  dnf: 'Fedora / RHEL / Rocky (dnf)',
  yum: 'CentOS 7 / Amazon Linux 2 (yum)',
  zypper: 'openSUSE / SLES (zypper)',
  pacman: 'Arch / Manjaro (pacman)',
  apk: 'Alpine (apk)',
  xbps: 'Void (xbps)',
  opkg: 'OpenWrt (opkg)',
  brew: 'macOS with Homebrew (brew)',
  pkg: 'FreeBSD (pkg)',
  pkg_add: 'OpenBSD (pkg_add)',
  pkgin: 'NetBSD (pkgin)',
  winget: 'Windows (winget)',
  choco: 'Windows (Chocolatey)',
  scoop: 'Windows (Scoop)',
  nix: 'NixOS (nix)',
  systemd: 'Linux with systemd',
  openrc: 'Linux with OpenRC',
  linux: 'Linux',
  macos: 'macOS',
  freebsd: 'FreeBSD',
  openbsd: 'OpenBSD',
  netbsd: 'NetBSD',
  windows: 'Windows',
  default: 'Any other system',
};

/** Keys whose text is PowerShell: they can never be part of a program that sh picks from at run time. */
const WINDOWS_KEYS = new Set(['winget', 'choco', 'scoop', 'windows']);

/** `key` of a text that was not chosen here but is chosen on the server when the script runs (see `runtimeBody`). */
export const RUNTIME_KEY = 'runtime';

/** A login without a terminal profile does not have Homebrew on PATH: these two lines go before any Homebrew text, and before any text for a Mac. */
const BREW_ON_PATH = ['PATH="$PATH:/opt/homebrew/bin:/usr/local/bin:/home/linuxbrew/.linuxbrew/bin"', 'export PATH'];

/**
 * The variant keys to try for a system, most specific first: its package manager (yum and dnf
 * stand in for each other), its init system, its family, and last `default`.
 */
export function variantKeys(os: OsInfo): string[] {
  const keys: string[] = [];
  if (os.pm && os.pm !== 'unknown') {
    keys.push(os.pm);
    if (os.pm === 'yum') {
      keys.push('dnf');
    } else if (os.pm === 'dnf') {
      keys.push('yum');
    }
  }
  if ((INIT_KEYS as readonly string[]).includes(os.init)) {
    keys.push(os.init);
  }
  if (os.family && os.family !== 'unknown') {
    keys.push(os.family);
  }
  keys.push('default');
  return keys;
}

const hasText = (s: unknown): s is string => typeof s === 'string' && s.trim() !== '';

/** The script's texts by key, empty ones left out; its `body` is `default`. */
function textsOf(script: Script): Map<string, string> {
  const out = new Map<string, string>();
  for (const [key, text] of Object.entries(script.variants ?? {})) {
    if (hasText(text) && VARIANT_KEYS.includes(key)) {
      out.set(key, text);
    }
  }
  if (hasText(script.body)) {
    out.set('default', script.body);
  }
  return out;
}

/**
 * The text of a script for a server, and the key it came from. With a known system: the first
 * variant that fits, or undefined when the script has nothing for that system. With an unknown
 * system: the body when that is all there is, otherwise a program that picks on the server
 * (`key` is then `RUNTIME_KEY`), and undefined when all it has is PowerShell text for Windows: that
 * cannot be picked by a sh program, so the system has to be detected or set first.
 */
export function resolveBody(script: Script, os: OsInfo | undefined): { text: string; key: string } | undefined {
  const texts = textsOf(script);
  if (os) {
    for (const key of variantKeys(os)) {
      const text = texts.get(key);
      if (text !== undefined) {
        return { text, key };
      }
    }
    return undefined;
  }
  const runtime = runtimeBody(script);
  if (runtime !== undefined) {
    return { text: runtime, key: RUNTIME_KEY };
  }
  const body = texts.get('default');
  return body === undefined ? undefined : { text: body, key: 'default' };
}

/**
 * True when the family of a system (Linux, macOS, …) is all it takes to pick this script's text:
 * none of its texts is for a package manager or an init system. Such a script can be picked for a
 * system of which only the family is known, and the pick is the one `runtimeBody` would make there.
 */
export function pickedByFamily(script: Script): boolean {
  const families = OS_FAMILIES as readonly string[];
  return [...textsOf(script).keys()].every(k => k === 'default' || families.includes(k));
}

/**
 * What stands at the prompt of a terminal, from `ps -A -o pid=,pgid=,tpgid=,comm=` and the process
 * id of the terminal's shell: the shell's name (`zsh`, `bash`) when the shell, and nothing but the
 * shell, is what the terminal talks to. Undefined when something else is in front (ssh, tmux, a
 * container's shell, an editor), when another process shares the shell's group (a shell that was
 * started to run a command, as `bash -c 'ssh host'` or a launcher script, keeps what it runs in its
 * own group), when the list cannot be read, or when the program is not a shell that is known. A
 * terminal whose own shell alone is in front is a shell on this computer: what is typed there is
 * read by it and by nothing else.
 */
export function shellAtPrompt(ps: string, pid: number): string | undefined {
  let shell: { pgid: string; comm: string } | undefined;
  const groups = new Map<string, number>();
  for (const line of ps.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!m) {
      continue;
    }
    groups.set(m[2], (groups.get(m[2]) ?? 0) + 1);
    if (Number(m[1]) === pid) {
      if (m[2] !== m[3] || m[2] === '0') {
        return undefined;
      }
      shell = { pgid: m[2], comm: m[4] };
    }
  }
  if (!shell || groups.get(shell.pgid) !== 1) {
    return undefined;
  }
  // a login shell is listed as `-zsh`, and a Mac lists the whole path
  const name = (shell.comm.split('/').pop() ?? '').replace(/^-/, '');
  return /^(sh|bash|zsh|dash|ksh|fish)$/.test(name) ? name : undefined;
}

/** Whether a script can run on a server: always "maybe" (true) while the system is unknown. */
export function appliesTo(script: Script, os: OsInfo | undefined): boolean {
  if (!os) {
    return textsOf(script).size > 0;
  }
  if (script.os?.length && os.family !== 'unknown' && !script.os.includes(os.family)) {
    return false;
  }
  return resolveBody(script, os) !== undefined;
}

/**
 * For a server whose system is not known: one POSIX sh program that looks at the server when it
 * runs (`uname -s`, which package manager is installed, whether systemd runs) and then runs the
 * variant that fits, in the same order as `variantKeys`. It says so and ends with status 1 when
 * nothing fits. Undefined when the script has no per-system text for a Unix system: its body is
 * then all there is to run. A `#!` line inside a variant is not honoured here, sh runs them all.
 */
export function runtimeBody(script: Script): string | undefined {
  const texts = textsOf(script);
  const keys = [...texts.keys()].filter(k => !WINDOWS_KEYS.has(k));
  if (!keys.some(k => k !== 'default')) {
    return undefined;
  }
  const lines = [
    'scm_k=',
    'scm_p=',
    'scm_u=$(uname -s 2>/dev/null)',
    'case $scm_u in',
    'Darwin)',
    'scm_f=macos',
    'for scm_c in brew /opt/homebrew/bin/brew /usr/local/bin/brew; do',
    'if command -v "$scm_c" >/dev/null 2>&1; then scm_p=brew; break; fi',
    'done ;;',
    'FreeBSD)',
    'scm_f=freebsd',
    'if command -v pkg >/dev/null 2>&1; then scm_p=pkg; fi ;;',
    'OpenBSD)',
    'scm_f=openbsd',
    'scm_p=pkg_add ;;',
    'NetBSD)',
    'scm_f=netbsd',
    'if command -v pkgin >/dev/null 2>&1; then scm_p=pkgin; else scm_p=pkg_add; fi ;;',
    'Linux)',
    'scm_f=linux',
    'if [ -e /etc/NIXOS ]; then scm_p=nix; else',
    'for scm_c in apt-get dnf yum zypper pacman apk xbps-install opkg; do',
    'if command -v "$scm_c" >/dev/null 2>&1; then scm_p=$scm_c; break; fi',
    'done',
    'fi',
    'case $scm_p in apt-get) scm_p=apt ;; xbps-install) scm_p=xbps ;; esac ;;',
    '*)',
    'scm_f= ;;',
    'esac',
    'scm_q=',
    'case $scm_p in dnf) scm_q=yum ;; yum) scm_q=dnf ;; esac',
    'scm_i=',
    'if [ -d /run/systemd/system ]; then scm_i=systemd',
    'elif command -v rc-service >/dev/null 2>&1; then scm_i=openrc',
    'fi',
    'for scm_c in $scm_p $scm_q $scm_i $scm_f default; do',
    'case $scm_c in',
    `${keys.join('|')}) scm_k=$scm_c; break ;;`,
    'esac',
    'done',
    'case $scm_k in',
  ];
  for (const key of keys) {
    lines.push(`${key})`);
    if (key === 'brew') {
      // Homebrew refuses to run as root, and what a recipe does before calling it must not either
      lines.push(
        'if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}${DOAS_USER:-}" ]; then',
        "echo 'Homebrew must not run as root. Use Detect System for this server first, then run the script again.' >&2",
        'exit 1',
        'fi',
        // it was found by its full path: the text itself calls plain `brew`
        ...BREW_ON_PATH,
      );
    }
    lines.push(closed(texts.get(key) as string), ';;');
  }
  lines.push(
    '*)',
    'echo "This script is not available for this system (${scm_u:-unknown})." >&2',
    'exit 1 ;;',
    'esac',
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------- placeholders

/** A `{{name}}` is a mark only when the name looks like this, so Go templates (`{{.Names}}`) are left alone. */
export const PLACEHOLDER_NAME = /^[a-z][A-Za-z0-9_]*$/;

/** Marks that are filled in without asking. */
export const BUILTIN_PLACEHOLDERS: readonly string[] = ['sudo', 'ssh_port', 'login_user'];

/** Words of Go templates (`docker … --format '{{range .Mounts}}…{{end}}'`): not a mark unless the script declares it. */
const TEMPLATE_WORDS = new Set(['end', 'else', 'break', 'continue']);

const MARK = /\{\{([a-z][A-Za-z0-9_]*)(?::([^{}\r\n]*))?\}\}/g;

/** The longest answer a mark takes. */
export const MAX_VALUE_LENGTH = 1000;

/**
 * The marks in a text that have to be asked for, in the order they first appear, each one once.
 * A mark the script declares gets its label, default and check from there; any other one is asked
 * for under its own name, with the default written in the text (`{{port:8080}}`) when there is one.
 */
export function findPlaceholders(script: Script, text: string): Placeholder[] {
  const declared = new Map<string, Placeholder>();
  for (const p of script.placeholders ?? []) {
    if (p && typeof p.name === 'string' && !declared.has(p.name)) {
      declared.set(p.name, p);
    }
  }
  const found = new Map<string, Placeholder>();
  for (const m of text.matchAll(MARK)) {
    const name = m[1];
    const inline = m[2];
    if (BUILTIN_PLACEHOLDERS.includes(name)) {
      continue;
    }
    const known = found.get(name);
    if (known) {
      if (known.default === undefined && inline !== undefined) {
        known.default = inline; // a later `{{name:default}}` still gives the default
      }
      continue;
    }
    const d = declared.get(name);
    if (!d && inline === undefined && TEMPLATE_WORDS.has(name)) {
      continue;
    }
    const p: Placeholder = { name, label: d?.label?.trim() || name };
    const def = d?.default ?? inline;
    if (def !== undefined) {
      p.default = def;
    }
    if (d?.pattern) {
      p.pattern = d.pattern;
    }
    found.set(name, p);
  }
  return [...found.values()];
}

/** The longest pattern a mark's check may have. */
export const MAX_PATTERN_LENGTH = 500;

/** The most ways a repeated group may match before its pattern is refused (an address, `(\d{1,3}\.){3}`, has 27). */
const PATTERN_WAYS_MAX = 100_000;

/** How long one check of an answer may take, in milliseconds. An ordinary pattern needs a few thousandths of one. */
const PATTERN_MS = 50;

const REFUSED_PATTERN = new Error('refused');

/** `{3}`, `{2,}` or `{1,5}`: a brace that is a count. Any other brace is just a character. */
const COUNT = /^\{(\d+)(?:(,)(\d*))?\}/;

/** Characters outside ASCII that stand for all of them when a piece of a pattern is tried. */
const OTHER_SAMPLES = ['\u00e9', '\u0639', '\u2019', '\u4e00', '\u00a0', '\ud83d'];

/**
 * The characters one character-sized piece of a pattern takes (`a`, `\.`, `[a-z]`, `.`): a slot
 * for each ASCII character, and slot 128 for every other character. Undefined when it cannot be said.
 */
function charsOf(atom: string): Uint8Array | undefined {
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${atom})$`);
  } catch {
    return undefined;
  }
  const set = new Uint8Array(129);
  for (let c = 0; c < 128; c++) {
    set[c] = re.test(String.fromCharCode(c)) ? 1 : 0;
  }
  // a piece that names characters outside ASCII counts as taking all of them: that errs on the careful side
  set[128] = /[^\x00-\x7f]|\\[uxpPc]/.test(atom) || OTHER_SAMPLES.some(x => re.test(x)) ? 1 : 0;
  return set;
}

interface PatternPiece {
  chars: Uint8Array;
  /** it has to be there at least once */
  needed: boolean;
  /** it takes the same number of characters every time */
  fixed: boolean;
  /** exactly one character, once */
  one: boolean;
}

/**
 * True for the inside of a group that can be repeated without the ways to match multiplying:
 * `\.\d+` in `(\.\d+)*`, `[a-z0-9-]+\.` in `([a-z0-9-]+\.)+`, `,(dev|prod)` in `(,(dev|prod))*`.
 * Every round starts (or ends) with one character that nothing else in the group can take, so a
 * text can be cut into rounds in one way only; and inside a round no two open-ended parts can
 * take each other's characters. It reads only the plainest shapes (single characters and classes
 * with a count, and a group of fixed words) and says false for everything else.
 */
export function delimitedLoop(body: string): boolean {
  const pieces: PatternPiece[] = [];
  let i = 0;
  /** the source of the character-sized piece at `i`, stepping over it */
  const single = (): string | undefined => {
    const c = body[i];
    if (c === undefined || '()|*+?^$'.includes(c)) {
      return undefined;
    }
    if (c === '\\') {
      const next = body[i + 1];
      // a reference back, a word boundary, or a character given by its number: not read here
      if (next === undefined || /[1-9kbBuxpPc]/.test(next)) {
        return undefined;
      }
      i += 2;
      return c + next;
    }
    if (c === '[') {
      let end = i + 1;
      while (end < body.length && body[end] !== ']') {
        end += body[end] === '\\' ? 2 : 1;
      }
      if (end >= body.length) {
        return undefined;
      }
      const src = body.slice(i, end + 1);
      i = end + 1;
      return src;
    }
    i++;
    return c;
  };
  /** `*`, `+`, `?` or `{2,5}` at `i`: the fewest and the most rounds; [1, 1] when there is none */
  const count = (): [number, number] => {
    const c = body[i];
    const m = c === '{' ? COUNT.exec(body.slice(i, i + 24)) : null;
    let q: [number, number];
    if (c === '*' || c === '+' || c === '?') {
      q = [c === '+' ? 1 : 0, c === '?' ? 1 : Infinity];
      i++;
    } else if (m) {
      const min = Number(m[1]);
      q = [min, m[2] === undefined ? min : m[3] === '' ? Infinity : Number(m[3])];
      i += m[0].length;
    } else {
      return [1, 1];
    }
    if (body[i] === '?') {
      i++;
    }
    return q;
  };
  while (i < body.length) {
    if (body[i] !== '(') {
      const src = single();
      const chars = src === undefined ? undefined : charsOf(src);
      if (!chars) {
        return false;
      }
      const [min, max] = count();
      pieces.push({ chars, needed: min >= 1, fixed: min === max, one: min === 1 && max === 1 });
      continue;
    }
    // a group of words, one of which is taken: `(dev|staging|prod)`, `(?:tcp|udp)`
    i++;
    if (body[i] === '?') {
      if (body[i + 1] !== ':') {
        return false;
      }
      i += 2;
    }
    const chars = new Uint8Array(129);
    const words: string[] = [];
    let word = '';
    let length = 0;
    const lengths = new Set<number>();
    let plainWords = true;
    for (;;) {
      if (i >= body.length) {
        return false;
      }
      if (body[i] === '|' || body[i] === ')') {
        if (!length) {
          return false;
        }
        words.push(word);
        lengths.add(length);
        word = '';
        length = 0;
        if (body[i++] === ')') {
          break;
        }
        continue;
      }
      const src = single();
      const set = src === undefined ? undefined : charsOf(src);
      const after = i;
      count();
      if (!set || i !== after) {
        // something that is not read here, or a piece with a count of its own inside the group
        return false;
      }
      const taken: number[] = [];
      set.forEach((on, k) => {
        if (on) {
          chars[k] = 1;
          taken.push(k);
        }
      });
      // a word is only known to differ from the next one when each piece of it is one plain ASCII character
      plainWords &&= taken.length === 1 && taken[0] < 128;
      word += String.fromCharCode(taken[0] ?? 0);
      length++;
    }
    if (words.length > 1 && (!plainWords || new Set(words).size !== words.length)) {
      return false;
    }
    const [min, max] = count();
    if (max !== 1) {
      return false;
    }
    pieces.push({ chars, needed: min === 1, fixed: min === 1 && lengths.size === 1, one: false });
  }
  if (pieces.length < 2) {
    return false;
  }
  const apart = (a: PatternPiece, b: PatternPiece) => !a.chars.some((on, k) => on === 1 && b.chars[k] === 1);
  const delimits = (d: PatternPiece) => d.one && pieces.every(p => p === d || apart(p, d));
  if (!delimits(pieces[0]) && !delimits(pieces[pieces.length - 1])) {
    return false;
  }
  // two open-ended parts that can take the same character need something between them that neither can take
  for (let a = 0; a < pieces.length; a++) {
    for (let b = a + 1; b < pieces.length; b++) {
      if (pieces[a].fixed || pieces[b].fixed || apart(pieces[a], pieces[b])) {
        continue;
      }
      if (!pieces.slice(a + 1, b).some(p => p.needed && apart(p, pieces[a]) && apart(p, pieces[b]))) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Reads a pattern far enough to know how many ways it can match the same text. Throws
 * `REFUSED_PATTERN` for the two shapes that can keep the regular expression engine busy for hours
 * on a short answer: a reference back to a group (`\1`), and a repeat of something that itself
 * repeats or chooses (`(a+)+`, `(a|aa)*`). Let through: a repeat with a small fixed count, so
 * `(\d{1,3}\.){3}` stays usable, and a group whose rounds are kept apart by a character of their
 * own (`(\.\d+)*`, see `delimitedLoop`). The pattern is known to be a valid one when this runs.
 */
function patternWays(src: string): number {
  let i = 0;
  /** `inside` is the text of the group that is repeated, when it is a plain group */
  const repeat = (ways: number, inside?: string): number => {
    let min = 1;
    let max = 1;
    const c = src[i];
    const count = c === '{' ? COUNT.exec(src.slice(i, i + 24)) : null;
    if (c === '*' || c === '+' || c === '?') {
      min = c === '+' ? 1 : 0;
      max = c === '?' ? 1 : Infinity;
      i++;
    } else if (count) {
      min = Number(count[1]);
      max = count[2] === undefined ? min : count[3] === '' ? Infinity : Number(count[3]);
      i += count[0].length;
    } else {
      return ways;
    }
    if (src[i] === '?') {
      i++; // lazy: the same number of ways, tried in another order
    }
    if (max <= 1) {
      return ways + (min === 0 ? 1 : 0);
    }
    if (ways === 1 || (inside !== undefined && delimitedLoop(inside))) {
      return max - min + 1; // a plain loop: `a*`, `[0-9]{1,5}`, `(\.\d+)*`
    }
    const all = Math.pow(ways, max) * (max - min + 1);
    if (!(all <= PATTERN_WAYS_MAX)) {
      throw REFUSED_PATTERN;
    }
    return all;
  };
  const choices = (): number => {
    let total = 0;
    let ways = 1;
    while (i < src.length && src[i] !== ')') {
      const c = src[i];
      let one = 1;
      let inside: string | undefined;
      if (c === '|') {
        i++;
        total += ways;
        ways = 1;
        continue;
      }
      if (c === '(') {
        i++;
        let plainGroup = true;
        if (src[i] === '?') {
          // `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, `(?<name>`: none of them changes how the inside is counted
          const head = /^\?(?:<[=!]|[:=!]|<[^>]*>|[a-z-]*:)/.exec(src.slice(i, i + 80));
          plainGroup = !!head && (head[0] === '?:' || /^\?<[^=!]/.test(head[0]));
          i += head ? head[0].length : 1;
        }
        const from = i;
        one = choices();
        inside = plainGroup ? src.slice(from, i) : undefined;
        i++; // the `)`
      } else if (c === '[') {
        i++;
        while (i < src.length && src[i] !== ']') {
          i += src[i] === '\\' ? 2 : 1;
        }
        i++;
      } else if (c === '\\') {
        if (/^\\(?:[1-9]|k<)/.test(src.slice(i, i + 3))) {
          throw REFUSED_PATTERN; // `\1`, `\k<name>`: the text of an earlier group again
        }
        i += 2;
      } else {
        i++;
      }
      ways *= repeat(one, inside);
    }
    return total + ways;
  };
  return choices();
}

/**
 * Why a pattern cannot be the check of a mark, as the end of a sentence ("the pattern …"), or
 * undefined when it can. Refused: one over `MAX_PATTERN_LENGTH`, one that is not a regular
 * expression, and the shapes that can freeze the editor on a short answer (see `patternWays`).
 * This is asked of every pattern in a catalog. The user's own scripts ask only `isPattern`: their
 * checks run against the clock, and a check that is merely slow is better kept than lost.
 */
export function patternProblem(source: string): string | undefined {
  if (typeof source !== 'string' || source === '') {
    return 'is missing';
  }
  if (source.length > MAX_PATTERN_LENGTH) {
    return `is too long (at most ${MAX_PATTERN_LENGTH} characters)`;
  }
  try {
    new RegExp(source);
  } catch {
    return 'is not a valid regular expression';
  }
  try {
    patternWays(source);
  } catch {
    return 'could take far too long to check: it repeats something that itself repeats or chooses, or it refers back to a group';
  }
  return undefined;
}

/** True when a value is a pattern that can be the check of a mark (see `patternProblem`). */
export function isSafePattern(source: unknown): source is string {
  return typeof source === 'string' && patternProblem(source) === undefined;
}

/**
 * True when a value is a regular expression of a usable length, whatever its shape. That is all
 * that is asked of a check in the user's own scripts: there it only ever runs against the clock
 * (see `testPattern`), so a slow one costs a moment and is never a reason to lose the check.
 */
export function isPattern(source: unknown): source is string {
  if (typeof source !== 'string' || source === '' || source.length > MAX_PATTERN_LENGTH) {
    return false;
  }
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

let patternBox: vm.Context | undefined;
let patternRun: vm.Script | undefined;

/**
 * Whether a value matches a pattern, without ever holding the editor up: `true` or `false`,
 * `'refused'` for something that is not a pattern at all (see `isPattern`), and `'slow'` when the
 * answer was not there after `PATTERN_MS`. The time limit is what keeps a slow pattern in check,
 * whatever its shape: `(a+)+` and `a*a*a*a*b` both need minutes on a long answer. The shape check
 * (`patternProblem`) is for a catalog, where nothing may hang on a clock, and for the case that
 * there is no clock to be had.
 */
export function testPattern(pattern: string, value: string): boolean | 'refused' | 'slow' {
  if (!isPattern(pattern)) {
    return 'refused';
  }
  const re = new RegExp(pattern);
  try {
    // node can stop code after a time only when it runs through `vm`; one context is kept for all checks
    patternBox ??= vm.createContext(Object.create(null));
    patternRun ??= new vm.Script('re.test(s)');
    patternBox.re = re;
    patternBox.s = value;
    return patternRun.runInContext(patternBox, { timeout: PATTERN_MS }) === true;
  } catch (e: any) {
    if (e?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return 'slow';
    }
  }
  // no time limit to be had here: the shape check has to do
  if (patternProblem(pattern) !== undefined) {
    return 'refused';
  }
  try {
    return re.test(value);
  } catch {
    return 'slow';
  }
}

/** PowerShell reads each of these as a single quote, wherever it stands: one inside '…' ends the text there. */
const POWERSHELL_QUOTES = /[\u2018-\u201b]/;

/**
 * Why an answer cannot be used, in plain words, or undefined when it is fine. `powershell` says
 * that the answer goes into a text for a Windows server: a typographic quote is refused there
 * whatever the mark's own check says, and nowhere else (in sh it is a character like any other).
 */
export function checkValue(p: Placeholder, value: string, o: { powershell?: boolean } = {}): string | undefined {
  const label = p.label?.trim() || p.name;
  if (/[\r\n\0]/.test(value)) {
    return `“${label}” must be a single line.`;
  }
  if (value.length > MAX_VALUE_LENGTH) {
    return `“${label}” is too long (at most ${MAX_VALUE_LENGTH} characters).`;
  }
  if (o.powershell && POWERSHELL_QUOTES.test(value)) {
    return `“${label}” cannot hold a curly quote (‘ or ’) on a Windows server: PowerShell reads it as the end of the text.`;
  }
  if (!p.pattern) {
    return undefined;
  }
  const hit = testPattern(p.pattern, value);
  if (hit === true) {
    return undefined;
  }
  if (hit === 'refused') {
    // a check that cannot be run is not the same as no check: the answer goes into shell text
    return `The check for “${label}” is not a valid pattern, so no answer can be accepted. Edit the script to fix it.`;
  }
  if (hit === 'slow') {
    return `That value for “${label}” took too long to check. Try another one, or edit the script to give it a simpler check.`;
  }
  return value === '' ? `Enter a value for “${label}”.` : `That is not a valid value for “${label}”.`;
}

/**
 * What the box that asks for a mark's value says under it: the label the script gives the mark,
 * as its author wrote it, else a question that names the mark. `orDefault` adds that the box can
 * be left empty to use the default (for a secret, whose default is never filled in for the user).
 */
export function markPrompt(p: Placeholder, orDefault = false): string {
  const label = p.label?.trim();
  const asks = label && label !== p.name ? label : `What should “${p.name}” be?`;
  return orDefault ? `${asks}${/[.?!:]$/.test(asks) ? '' : '.'} Leave it empty to use the script's default.` : asks;
}

/** The answer under a name with one of these in it is a secret: it is asked for every time, never kept, and not shown again. */
const SECRET_WORD = /passw|passphrase|passcode|pwd|secret|token|credential/i;

/** What is shown in place of a secret answer. */
export const SECRET_MASK = '••••••';

/**
 * True when a mark's name says its answer is a secret (`db_password`, `apiToken`, `ssh_key`).
 * `pass` and `key` count only as a word of their own, so `bypass`, `keyword` and `hotkey` are not
 * secrets. A key is one when the name ends with it and does not call it public: `key_name` and
 * `pubkey` are typed in the open and shown, because what is hidden cannot be read before it runs.
 */
export function isSecretName(name: string): boolean {
  if (typeof name !== 'string') {
    return false;
  }
  if (SECRET_WORD.test(name)) {
    return true;
  }
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
  if (words.includes('pass')) {
    return true;
  }
  const last = words[words.length - 1] ?? '';
  return /^(?:api|ssh|priv|private|auth|access|license|signing|master)?key$/.test(last) && !words.some(w => /^pub(?:lic)?(?:key)?$/.test(w));
}

/** What the built-in marks stand for. */
export interface Builtins {
  /** the host's `Port` option, or 22 */
  sshPort: string;
  /** true when the login is known to be root (`{{sudo}}` is then nothing), false when it is known not to be */
  root?: boolean;
  /** the text is PowerShell for a Windows server */
  windows?: boolean;
}

const SUDO_AT_RUN_TIME = '$(if [ "$(id -u)" != 0 ]; then if command -v sudo >/dev/null 2>&1; then echo sudo; else echo doas; fi; fi) ';

function builtin(name: string, b: Builtins): string {
  if (name === 'ssh_port') {
    return /^\d{1,5}$/.test(b.sshPort) ? b.sshPort : '22';
  }
  if (name === 'login_user') {
    // inside a root shell `id -un` is root: sudo and doas say who logged in
    return b.windows ? '$env:USERNAME' : '"${SUDO_USER:-${DOAS_USER:-$(id -un)}}"';
  }
  if (b.windows || b.root === true) {
    return '';
  }
  return b.root === false ? 'sudo ' : SUDO_AT_RUN_TIME;
}

/**
 * Puts the answers into a text, as plain text. A mark without an answer takes the default written
 * in it; with neither it is left as it stands (an empty word could turn `rm -rf /{{dir}}` into
 * something else entirely). The built-in marks are filled in from `builtins`.
 *
 * `maskSecrets: true` gives the text to SHOW (the dialog, Show Full Script): the answer to a mark
 * whose name says it is a secret is replaced by `SECRET_MASK`. Never send that text to a server.
 * Only what the user typed is hidden. An answer that is the mark's default (written in the text,
 * or declared: `defaults`) is shown as it is: it came with the script or the catalog, and hiding
 * it would hide a part of the command from the one who is about to run it.
 */
export function fillPlaceholders(
  text: string, values: Record<string, string>, builtins: Builtins, o: { maskSecrets?: boolean; defaults?: Record<string, string | undefined> } = {},
): string {
  return text.replace(MARK, (mark: string, name: string, inline: string | undefined) => {
    if (BUILTIN_PLACEHOLDERS.includes(name)) {
      return builtin(name, builtins);
    }
    if (Object.prototype.hasOwnProperty.call(values, name) && typeof values[name] === 'string') {
      const value = values[name];
      const declared = o.defaults && Object.prototype.hasOwnProperty.call(o.defaults, name) ? o.defaults[name] : undefined;
      const typed = value !== '' && value !== inline && value !== declared;
      return o.maskSecrets && typed && isSecretName(name) ? SECRET_MASK : value;
    }
    return inline ?? mark;
  });
}

// ---------------------------------------------------------------- the transport

/** Characters the one line must never hold: each of them means something to some shell, local or remote. */
const UNSAFE_IN_LINE = /["$`\\!%\x00-\x1f\x7f]/;

const DECODE = '(base64 -d 2>/dev/null || base64 -D 2>/dev/null || openssl base64 -d -A)';

/**
 * Ctrl+C ends the script, also at a `read` question or in a loop of builtins, and what follows the
 * script (the result, the login shell) still happens. Without a trap, sh would simply die and take
 * the session with it. The shell runs the trap once the running command has ended.
 */
const STOP_ON_CTRL_C = "trap 'exit 130' INT";

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const word = (s: string) => (/^[A-Za-z0-9_.\/+:=,@-]+$/.test(s) ? s : shq(s));

/** Line endings as the server wants them, and no NUL. */
const normalize = (text: string) => text.replace(/\r\n?/g, '\n').replace(/\0/g, '');

/** A text that can be followed by more shell text: it ends with a line break, also after a trailing `\`. */
function closed(text: string): string {
  const t = normalize(text).replace(/\s+$/, '');
  return /\\$/.test(t) ? t + '\n' : t;
}

/**
 * The one line that carries a payload (a POSIX sh program) to a server. `session: true` gives the
 * form for typing into a session that is already open: without `exec`, so the session survives.
 * Throws if the line would hold a character that is not safe in every shell: that cannot happen
 * with base64, and must never happen silently.
 */
export function remoteLine(payload: string, o: { session?: boolean } = {}): string {
  const pipe = `echo ${b64(payload.endsWith('\n') ? payload : payload + '\n')} | ${DECODE} | sh`;
  // `exec`: the login shell steps aside. `trap : INT`: this waiting sh survives Ctrl+C, which is meant for the script.
  // `exit 0`: the script showed its own result, and ssh keeps 255 for "the connection failed": a script
  // that ends with 255 itself (a failed ssh inside it) must not read as that
  const line = o.session ? `sh -c '${pipe}'` : `exec sh -c 'trap : INT; ${pipe}; exit 0'`;
  if (UNSAFE_IN_LINE.test(line)) {
    throw new Error('The line for the server holds a character that is not safe in every shell.');
  }
  return line;
}

/** Shells that read a program from a pipe and understand `{ …; } <&3`, `trap` and `exec`. */
const PIPE_SHELLS = new Set(['sh', 'bash', 'zsh', 'ksh', 'ksh93', 'mksh', 'dash', 'ash']);

export interface Interpreter {
  /** the program as written in the `#!` line (`/bin/bash`), or its name when it goes through `env` (`python3`); `sh` without a `#!` line */
  program: string;
  /** what follows the program in the `#!` line (`-e`) */
  args: string[];
  /** true: the text is piped into it. false: the text goes into a temporary file that it runs. */
  pipe: boolean;
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** The interpreter a script asks for with a `#!` first line; plain `sh` when it has none. */
export function interpreterOf(text: string): Interpreter {
  const sh: Interpreter = { program: 'sh', args: [], pipe: true };
  const first = normalize(text).split('\n', 1)[0];
  if (!first.startsWith('#!') || first.length > 300) {
    return sh;
  }
  let words = first.slice(2).trim().split(/\s+/).filter(Boolean);
  if (words.length && baseName(words[0]) === 'env') {
    // `#!/usr/bin/env -S python3 -u`: the program is the first word that is not an option or a NAME=value
    words = words.slice(1);
    while (words.length && (words[0].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      words.shift();
    }
  }
  if (!words.length) {
    return sh;
  }
  return { program: words[0], args: words.slice(1), pipe: PIPE_SHELLS.has(baseName(words[0])) };
}

/** True when the text can run in the very sh that reads the payload: no `#!` line, or a plain `#!/bin/sh`. */
const isPlainSh = (i: Interpreter) => !i.args.length && ['sh', '/bin/sh', '/usr/bin/sh'].includes(i.program);

/**
 * The shell words that start an interpreter. A full path that does not exist on the server
 * (`/bin/bash` on FreeBSD) falls back to the same name from PATH.
 */
function interpreterWords(i: Interpreter): { setup: string[]; cmd: string } {
  const args = i.args.map(word);
  if (!i.program.startsWith('/')) {
    return { setup: [], cmd: [word(i.program), ...args].join(' ') };
  }
  return {
    setup: [`scm_i=${shq(i.program)}`, `if [ -x "$scm_i" ]; then :; else scm_i=${shq(baseName(i.program))}; fi`],
    cmd: ['"$scm_i"', ...args].join(' '),
  };
}

export interface PayloadOptions {
  /** `stay`: a login shell follows. `close`: the result is shown and the session ends. `session`: nothing follows (typed into an open session). */
  mode: RunMode | 'session';
  family: OsFamily;
  /** run the whole text in one root shell (through sudo or doas when the login is not root) */
  root?: boolean;
  /** run the whole text as this other user, through sudo or doas */
  runAs?: string;
  /** the text is the Homebrew variant: never as root, and Homebrew's folders are put on PATH */
  brew?: boolean;
  /** a folder on the server to start in */
  cd?: string;
  /** false when there is no terminal (tests): the input is not taken from the terminal, and nothing waits for Enter */
  tty?: boolean;
}

/** A user name that is safe as one shell word. */
const USER_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,31}$/;

/**
 * Opens the terminal as descriptor 3, for a program that arrives through a pipe and so has the pipe as its input.
 * It is the terminal the shell already writes to (its error output), not `/dev/tty` opened anew: on a Mac a program
 * that waits for keys with kqueue (Claude Code, Codex, anything built on Bun or the like) cannot do that on
 * `/dev/tty` and ends with "EINVAL: invalid argument, kqueue". `/dev/tty` is only the way out when the error output
 * was sent somewhere else.
 */
const OPEN_TERMINAL = 'if [ -t 2 ]; then exec 3<&2; else exec 3</dev/tty; fi';
/** Input from the terminal that `OPEN_TERMINAL` opened; the descriptor itself is not handed on to what runs. */
const FROM_TERMINAL = ' <&3 3<&-';

/** The text as one group whose input is the terminal again (the program itself arrives through a pipe). */
function group(text: string, tty: boolean): string {
  const body = closed(text);
  // a group needs at least one command: nothing but comments would be a syntax error
  const empty = body.split('\n').every(line => !line.trim() || line.trim().startsWith('#'));
  return `${tty ? OPEN_TERMINAL + '\n' : ''}{\n${empty ? ':\n' : ''}${body}\n}${tty ? FROM_TERMINAL : ''}`;
}

/** A sh program that writes the text to a temporary file, runs it with its interpreter and removes the file. */
function fileProgram(text: string, i: Interpreter, tty: boolean): string {
  const body = normalize(text).replace(/\n*$/, '');
  const lines = new Set(body.split('\n'));
  let mark = 'SCM_EOF';
  for (let n = 1; lines.has(mark); n++) {
    mark = `SCM_EOF_${n}`;
  }
  const { setup, cmd } = interpreterWords(i);
  return [
    'scm_f=$(mktemp "${TMPDIR:-/tmp}/scm.XXXXXX") || exit 1',
    `trap 'rm -f "$scm_f"' EXIT`,
    STOP_ON_CTRL_C,
    // a closed terminal or a lost connection: sh runs the EXIT trap only when it leaves through `exit`
    "trap 'exit 129' HUP",
    "trap 'exit 143' TERM",
    `cat >"$scm_f" <<'${mark}'`,
    body,
    mark,
    ...setup,
    ...(tty ? [OPEN_TERMINAL] : []),
    `${cmd} "$scm_f"${tty ? FROM_TERMINAL : ''}`,
  ].join('\n');
}

/**
 * What happens when the script is over, as a function that also runs when the script calls
 * `exit`, stops on `set -e` or has a syntax error: without it those would end the session before
 * the result is shown or the login shell starts.
 */
function ending(mode: RunMode, tty: boolean): string[] {
  const input = tty ? FROM_TERMINAL : '';
  const last = mode === 'stay'
    ? [
      'if [ "$scm_s" = 130 ]; then echo; fi', // after Ctrl+C the prompt starts on a line of its own
      // the login shell that follows reads from the terminal itself too: what is started in it later inherits that
      ...(tty ? [OPEN_TERMINAL] : []),
      `exec "\${SHELL:-/bin/sh}" -l${input}`,
    ]
    : [
      // after Ctrl+C the cursor stands behind the "^C" the terminal wrote: that line is ended first, so the result keeps its blank line
      'if [ "$scm_s" = 130 ]; then echo; fi',
      `printf '\\nFinished (exit code %s). Press Enter to close.\\n' "$scm_s"`,
      ...(tty ? [OPEN_TERMINAL, `read scm_x${FROM_TERMINAL}`] : []),
      'exit "$scm_s"',
    ];
  return [
    'scm_end() {',
    // bash as sh reports a syntax error as 258: the status a caller would see is what is shown
    'scm_s=$(($? % 256))',
    'if [ -n "${scm_done:-}" ]; then return 0; fi',
    'scm_done=1',
    'set +e',
    'trap - INT',
    ...last,
    '}',
    'trap scm_end EXIT',
    STOP_ON_CTRL_C,
  ];
}

/**
 * The payload: the POSIX sh program that `remoteLine` carries. It runs the text with the terminal
 * as its input (so sudo, `read` and package managers can ask), as root or another user when asked,
 * and then starts a login shell (`stay`), shows the exit code and waits for Enter (`close`), or
 * does nothing more (`session`).
 *
 * In `stay` the login shell starts in the folder the script left, when the script ran in the
 * shell that starts it: not behind sudo or doas (a login that is root already is fine), not with
 * `runAs`, and not with a `#!` line that is not a shell. A script's own EXIT trap does not run in
 * `stay`: the shell is replaced by the login shell.
 */
export function buildPayload(text: string, o: PayloadOptions): string {
  if (o.family === 'windows') {
    throw new Error('A Windows server takes a PowerShell line, not a sh program: use windowsLine().');
  }
  if (o.runAs !== undefined && o.runAs !== '' && !USER_NAME.test(o.runAs)) {
    throw new Error(`"${o.runAs}" is not a user name that can be used to run a script.`);
  }
  const tty = o.tty !== false;
  const runAs = o.runAs || undefined;
  const root = !!o.root && !o.brew && !runAs;
  const interp = interpreterOf(text);
  const session = o.mode === 'session';
  const head = session ? [] : ending(o.mode as RunMode, tty);
  const tail = session ? [] : ['scm_end'];
  const lines: string[] = [];
  // On a Mac, also for a text that is not the Homebrew one: what Homebrew and Docker install (docker, certbot, …) is not on
  // the PATH of a login without a terminal profile. A session that is already open has its own PATH.
  if (o.brew || (o.family === 'macos' && !session)) {
    lines.push(...BREW_ON_PATH);
  } else if (o.family === 'unknown' && !session) {
    // the system is not known yet: the server says whether it is a Mac, so a script finds the same programs before Detect System as after
    lines.push(`case "$(uname -s 2>/dev/null)" in Darwin) ${BREW_ON_PATH.join('; ')} ;; esac`);
  }
  // a script must not run somewhere else when its folder is missing: `rm -rf *` would mean something different there
  const cd = !session && o.cd?.trim()
    ? [`cd ${shq(o.cd.trim())} || { echo 'The script was not run: its starting folder could not be opened.' >&2; exit 1; }`]
    : [];

  if (root || runAs) {
    // the whole text runs in ONE other shell, fed through a pipe: recipes hold pipes and redirects, so sudo per line would not do
    const inner = interp.pipe ? `${STOP_ON_CTRL_C}\n${group(text, tty)}\n` : fileProgram(text, interp, tty) + '\n';
    const { setup, cmd } = interp.pipe ? interpreterWords(interp) : { setup: [], cmd: 'sh' };
    const who = runAs ? ` -u ${runAs}` : '';
    // a login that is root already needs no other shell: the text then runs right here, and `cd` carries over as usual
    const here = root && interp.pipe && isPlainSh(interp);
    lines.push(
      ...head,
      ...cd,
      `scm_b=${b64(inner)}`,
      ...(here ? ['if [ "$(id -u)" = 0 ]; then', `eval "$(echo "$scm_b" | ${DECODE})"`, 'else'] : []),
      `echo "$scm_b" | ${DECODE} | (`,
      ...setup,
      ...(runAs
        ? ['cd / || exit 1', `if [ "$(id -un 2>/dev/null)" = ${runAs} ]; then ${cmd}`] // the other user may not be allowed into the login's folder
        : [`if [ "$(id -u)" = 0 ]; then ${cmd}`]),
      `elif command -v sudo >/dev/null 2>&1; then sudo${who} ${cmd}`,
      `elif command -v doas >/dev/null 2>&1; then doas${who} ${cmd}`,
      'else',
      `echo ${shq(runAs ? `This needs to run as ${runAs}, and this server has neither sudo nor doas.` : 'This needs root, and this server has neither sudo nor doas.')} >&2`,
      'exit 1',
      'fi',
      ')',
      ...(here ? ['fi'] : []),
      ...tail,
    );
    return lines.join('\n') + '\n';
  }

  const core = interp.pipe ? group(text, tty) : `(\n${fileProgram(text, interp, tty)}\n)`;
  const program = [...head, ...cd, core, ...tail];
  if (!interp.pipe || isPlainSh(interp)) {
    lines.push(...program);
    return lines.join('\n') + '\n';
  }
  // another shell (bash, zsh, …): it gets the same program through a pipe, and this sh only waits for it
  const { setup, cmd } = interpreterWords(interp);
  lines.push(...(session ? [] : ['trap : INT']), ...setup, `echo ${b64(program.join('\n') + '\n')} | ${DECODE} | ${cmd}`);
  return lines.join('\n') + '\n';
}

/**
 * The line for a Windows server: PowerShell with the text as base64 of UTF-16LE, which needs no
 * quoting in cmd or PowerShell. `close` waits for Enter at the end, `stay` leaves PowerShell open.
 * Unlike `remoteLine` it ends with the script's own status: cmd and PowerShell share no way to
 * say "then end with 0".
 * `-NonInteractive` is left out on purpose: with it the wait for Enter (and any question the
 * script asks) fails.
 */
export function windowsLine(text: string, mode: RunMode | 'session'): string {
  let body = normalize(text);
  if (mode === 'close') {
    body = body.replace(/\s+$/, '') + "\nWrite-Host ''; $null = Read-Host 'Finished. Press Enter to close'\n";
  }
  const encoded = Buffer.from(body, 'utf16le').toString('base64');
  const line = mode === 'stay'
    ? `powershell.exe -NoExit -EncodedCommand ${encoded}`
    : `powershell.exe -NoProfile -EncodedCommand ${encoded}`;
  if (UNSAFE_IN_LINE.test(line)) {
    throw new Error('The line for the server holds a character that is not safe in every shell.');
  }
  return line;
}

/** The line that runs a text on a server in a new connection: PowerShell for Windows, the sh transport for everything else. */
export function runLine(text: string, o: PayloadOptions): string {
  if (o.mode === 'session') {
    return sessionLine(text, o);
  }
  return o.family === 'windows' ? windowsLine(text, o.mode) : remoteLine(buildPayload(text, o));
}

/** Login shells that read a plain sh line the way sh does. */
const SH_LIKE = new Set(['', 'sh', 'bash', 'zsh', 'ksh', 'dash', 'ash', 'unknown']);

/** Login shells that may be zsh: zsh itself, and one that is not known (zsh is what a Mac logs in to). */
const MAYBE_ZSH = new Set(['', 'zsh', 'unknown']);

/**
 * What zsh at a prompt reads differently from sh: `#` does not start a comment, a pattern that
 * matches no file (`? * [ ]`) is an error, `^` and `~` can be part of a pattern, and a word that
 * starts with `=` stands for the path of a command. A `$variable` is not split into words there
 * (`for i in $x`, `ls $opts`), and `$((010))` is not read as octal: so any `$`. And some names
 * belong to zsh itself (`path=/tmp` changes the session's search path, `status=ok` is an error):
 * so anything that sets a variable.
 */
const ZSH_READS_DIFFERENTLY = /[#?*[\]^~$]|(?:^|[\s;&|(])(?:=|[A-Za-z_][A-Za-z0-9_]*=)/;

/** A shell without line editing (dash, ksh on macOS) keeps at most 1024 bytes of a typed line. */
const TYPED_LINE_MAX = 1000;

/** Linux keeps 4096 bytes of a typed line, and a shell with line editing of its own takes more. */
const SESSION_LINE_MAX = 4000;

/**
 * The longest line that can be typed into an open session on a server, in bytes. A longer one is
 * cut off by the server's terminal, and nothing says so: the shell then waits for the rest of a
 * quoted word that never comes. dash and ksh on a Mac have no line editing of their own, so the
 * terminal's limit of 1024 bytes is theirs.
 */
export function sessionLineMax(os?: RemoteShell): number {
  return os?.family === 'macos' && (os.shell === 'dash' || os.shell === 'ksh') ? TYPED_LINE_MAX : SESSION_LINE_MAX;
}

/**
 * What a terminal acts on, or draws as something else than it is: the control characters (a tab
 * completes; U+009B is ESC [ in one character, so what follows it can wipe or recolor the line on
 * screen), the two line separators, and the marks that reorder text on screen. A line that holds
 * one is not typed as it is: what is read before Enter is pressed has to be what runs.
 */
const NOT_AS_IT_READS = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

/**
 * What to type into a session that is already open. One simple line is typed as it is, so the
 * user sees `df -h` and not base64: no root, no other user, no `#!`, nothing a terminal would act
 * on or show as something else (a tab completes, `!x` recalls history), at most 1000 bytes, and a
 * login shell that reads it exactly as sh would (for zsh, or a shell that is not known, that leaves
 * out a line with `# ? * [ ] ^ ~ $`, `=word` or `name=`). Everything else becomes the one line,
 * which sh reads.
 * `shell` is the server's login shell when it is known.
 */
export function sessionLine(text: string, o: Omit<PayloadOptions, 'mode'> & { shell?: string }): string {
  const whole = normalize(text).trim();
  if (o.family === 'windows') {
    const oneLine = whole !== '' && !NOT_AS_IT_READS.test(whole) && Buffer.byteLength(whole, 'utf8') <= TYPED_LINE_MAX && !/!(?![\s=(]|$)/.test(whole);
    return oneLine && isPowerShell(o.shell) ? whole : windowsLine(whole, 'session');
  }
  // a few plain commands, one a line, are typed as one line that reads the same: `cd /srv; ls -la`
  const t = joinPlainLines(whole) ?? whole;
  const oneLine = t !== '' && !NOT_AS_IT_READS.test(t) && Buffer.byteLength(t, 'utf8') <= TYPED_LINE_MAX && !/!(?![\s=(]|$)/.test(t);
  const wrapped = (!!o.root && !o.brew) || !!o.runAs;
  const asSh = SH_LIKE.has(o.shell ?? '') && !(MAYBE_ZSH.has(o.shell ?? '') && ZSH_READS_DIFFERENTLY.test(t));
  if (oneLine && !wrapped && !t.startsWith('#') && asSh) {
    return t;
  }
  return remoteLine(buildPayload(whole, { ...o, mode: 'session' }), { session: true });
}

/** Words that open, continue or close a compound command: a line that starts or ends with one is part of something larger. */
const SHELL_WORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'for', 'while', 'until', 'do', 'done', 'case', 'esac', 'function', 'select', 'in', '{', '}', '(', ')', '!', 'time', '[[', ']]']);

/**
 * Several plain commands, one a line, as one line with `; ` between them: the same commands in the
 * same order, run the same way (each one whatever the one before it came to, as in the script; `&&`
 * would stop at the first that fails, and so change what the script does). Undefined when the text
 * is one line already, or when any line is more than a plain command, so that joining could change
 * its meaning: a line that goes on in the next one, a compound command, a here-document, a comment,
 * a quote that is left open, a job sent to the background.
 */
export function joinPlainLines(text: string): string | undefined {
  const lines = normalize(text).split('\n').map(l => l.trim()).filter(l => l !== '');
  if (lines.length < 2 || lines.length > 12) {
    return undefined;
  }
  for (const line of lines) {
    const words = line.split(/\s+/);
    const count = (ch: string) => line.split(ch).length - 1;
    if (
      line.includes('#') || line.includes('<<') || line.includes('`') || line.includes('\\')
      || /[;&|({]$/.test(line) || /^[;&|)}]/.test(line) || line.includes(';;')
      || count("'") % 2 !== 0 || count('"') % 2 !== 0
      // a group or a subshell that opens on one line and closes on another
      || count('(') !== count(')') || count('{') !== count('}') || /^[({]/.test(line)
      || SHELL_WORDS.has(words[0]) || SHELL_WORDS.has(words[words.length - 1])
      || /^[A-Za-z_][A-Za-z0-9_]*\s*\(\)/.test(line)
      // these act on the shell the line is typed into (end it, replace it, change how it goes on), not on a shell of the script's own
      || /^(exit|return|exec|set|trap)\b/.test(line)
    ) {
      return undefined;
    }
  }
  return lines.join('; ');
}

/**
 * True for a line that carries its text packed (base64), as `remoteLine` and `windowsLine` make it:
 * what stands in the terminal then cannot be read as it is.
 */
export function isPackedLine(line: string): boolean {
  return /^(?:exec )?sh -c '(?:trap : INT; )?echo [A-Za-z0-9+/=]+ \| /.test(line) || /-EncodedCommand\s+[A-Za-z0-9+/=]+/i.test(line);
}

/** The heading of the note that says why a script can appear as a line of letters and digits. */
export const PACKED_TITLE = 'Why it can look like a long line of letters in the terminal';
/**
 * The note itself, for every page that shows a command which may be typed or sent packed. Said plainly, because a line
 * nobody can read is a fair thing to distrust.
 */
export const PACKED_NOTE = 'A script of several lines, or one with characters such as $ ! * that shells read in different ways, is put into the terminal '
  + 'as one line of base64: only letters, digits, +, / and =, which every shell (bash, zsh, fish and the others) hands on unchanged. '
  + 'It is exactly the text shown here. Nothing is added and nothing is hidden, and nothing runs until you press Enter. '
  + 'To read it yourself, copy the letters and run: echo THE-LETTERS | base64 -d';

// ---------------------------------------------------------------- ssh

/**
 * The arguments for `ssh` that run a line on a host in a terminal: `-t` for a terminal (`-T` with
 * `tty: false`), `-F` when the config is not the default one, `-o RemoteCommand=none` for a host
 * that has a RemoteCommand of its own (ssh refuses both), and `--` so the name cannot be read as
 * an option. Throws for a name that starts with a dash.
 */
export function sshArgs(alias: string, configFile: string | undefined, line: string, o: { remoteCommandNone?: boolean; tty?: boolean } = {}): string[] {
  if (!alias || alias.startsWith('-') || /[\x00-\x1f\x7f]/.test(alias)) {
    throw new Error(`"${alias}" cannot be used as a host name here: a name must not be empty or start with a dash.`);
  }
  return [
    o.tty === false ? '-T' : '-t',
    ...(configFile ? ['-F', configFile] : []),
    ...(o.remoteCommandNone ? ['-o', 'RemoteCommand=none'] : []),
    '--',
    alias,
    line,
  ];
}

const BARE_ARGUMENT = /^[A-Za-z0-9_.\/+-][A-Za-z0-9_.:\/=+@-]*$/;

/**
 * `ssh` plus its arguments as one command line to type into a local shell that is not known (sh,
 * zsh, bash, fish, PowerShell or cmd). An argument that needs it is wrapped in plain double
 * quotes, which mean the same in all of them as long as it holds none of `" $ backtick ! %`, no
 * control character, and no `\` that a shell could take as an escape. Undefined when an argument
 * cannot be passed that way.
 */
export function localCommandLine(args: string[]): string | undefined {
  const out = ['ssh'];
  for (const a of args) {
    const word = typedWord(a);
    if (word === undefined) {
      return undefined;
    }
    out.push(word);
  }
  return out.join(' ');
}

/** One argument as it is typed into a local shell that is not known: bare, in plain double quotes, or not at all. */
function typedWord(a: string): string | undefined {
  if (BARE_ARGUMENT.test(a)) {
    return a;
  }
  // a `\` is only safe before an ordinary character (a Windows path): never doubled, never last
  if (/["$`!%\x00-\x1f\x7f]/.test(a) || /\\(?![A-Za-z0-9_.:@+ -])/.test(a)) {
    return undefined;
  }
  return `"${a}"`;
}

/**
 * The text of a small sh file for THIS computer that removes itself and then becomes `ssh` with
 * `args` (see `sshArgs`), each one single-quoted so no shell changes a character of it. It is for
 * a window that is connected to a remote, where the command has to be typed into a local shell:
 * typed whole, a long line is cut off by the terminal (macOS keeps 1023 characters while the shell
 * is still starting). Typing `sh <file>` (see `localShLine`) is short, and keeps the line out of
 * the shell's history. Write the file with mode 0600 in a folder of its own.
 */
export function localLauncherFile(args: string[]): string {
  return `rm -f -- "$0"\nexec ssh ${args.map(shq).join(' ')}\n`;
}

/**
 * `sh <file>` as a line to type into a local shell that is not known, with the path quoted by the
 * rule of `localCommandLine`. Undefined when the path cannot be passed that way.
 */
export function localShLine(file: string): string | undefined {
  const word = typedWord(file);
  return word === undefined ? undefined : `sh ${word}`;
}

/**
 * A few lines of sh that run on THIS computer around ssh. The arguments of ssh reach it as "$@",
 * so no shell ever reads the line that goes to the server. It is there for what happens when ssh
 * ends: an editor closes a terminal the moment its program ends, and reports any exit code other
 * than 0 as an error of the terminal. So when ssh could not connect (255), its message stays on
 * screen until Enter is pressed, and the terminal itself always ends with 0: the result of a
 * script was shown by the script.
 */
const LOCAL_LAUNCHER = [
  'if ! command -v ssh >/dev/null 2>&1; then',
  `printf '%s\\n%s' 'The ssh program was not found on this computer. Install the OpenSSH client and try again.' 'Press Enter to close.'`,
  'read scm_x',
  'exit 0',
  'fi',
  // Ctrl+C while ssh is still connecting ends ssh, not this shell: it goes on to close the terminal quietly
  'trap : INT',
  'ssh "$@"',
  'scm_s=$?',
  'if [ "$scm_s" = 255 ]; then',
  `printf '\\n%s' 'The connection ended with an error (see above). Press Enter to close.'`,
  'read scm_x',
  'fi',
  'exit 0',
].join('\n');

/**
 * The program and arguments for a terminal on this computer that runs `ssh` with `args` (see
 * `sshArgs`). On a Windows computer that is ssh itself. Everywhere else it is `/bin/sh` with a few
 * lines around ssh that keep a failed connection readable (see above); the arguments are handed
 * through untouched, the last one is still the line for the server.
 */
export function terminalProgram(args: string[], localPlatform: string): { shellPath: string; shellArgs: string[] } {
  if (localPlatform === 'win32') {
    return { shellPath: 'ssh', shellArgs: [...args] };
  }
  return { shellPath: '/bin/sh', shellArgs: ['-c', LOCAL_LAUNCHER, 'ssh', ...args] };
}

// ---------------------------------------------------------------- asking first, and how it ends

/** The source ids of the official catalog: the copy that ships with the extension, and its downloaded update. */
const OFFICIAL_CATALOGS: readonly string[] = ['builtin', 'online'];

/**
 * True for one of the user's own scripts that was copied from a catalog they added themselves
 * (`source.catalog` is then `custom:1` and the like). Nobody checked such a catalog, and saving a
 * copy does not change that.
 */
export function isUncheckedCopy(script: Pick<Script, 'source'>): boolean {
  const from = script.source?.catalog;
  return typeof from === 'string' && from !== '' && !OFFICIAL_CATALOGS.includes(from);
}

/**
 * Whether to show the command and ask before it runs. `seen` is true when this very text already
 * ran on that host in this session; "first" below means while it is false.
 *
 *  what runs                                    | changes (default) | always | never
 *  a `destructive` script, wherever it is from  | every time        | every  | every time
 *  straight from a catalog that is not official | every time        | every  | every time
 *  an app recipe (install, remove)              | every time        | every  | every time
 *  a command of the official catalog            | first             | every  | first
 *  an own script copied from a catalog that is  | first, also when  | every  | first
 *    not official (`isUncheckedCopy`)           |   it only reads   |        |
 *  any other own script that only reads (`safe`)| not shown         | every  | not shown
 *  any other own script                         | first             | every  | not shown
 *
 * So `never` is for the user's own scripts only, as the settings page says.
 */
export function needsConfirm(script: Script, setting: ScriptConfirm, o: { official: boolean; fromCatalog: boolean; seen: boolean; recipe?: boolean }): boolean {
  const danger = script.danger ?? 'changes';
  if (danger === 'destructive' || (o.fromCatalog && !o.official)) {
    return true;
  }
  if (setting === 'always' || o.recipe) {
    return true;
  }
  if (o.fromCatalog || isUncheckedCopy(script)) {
    return !o.seen;
  }
  if (setting === 'never') {
    return false;
  }
  return danger !== 'safe' && !o.seen;
}

/** The first `max` lines of a text for the confirm dialog, then "… N more lines". */
export function previewLines(text: string, max: number): string {
  const lines = normalize(text).replace(/\s+$/, '').split('\n');
  const keep = Math.max(1, Math.floor(max));
  if (lines.length <= keep) {
    return lines.join('\n');
  }
  const more = lines.length - keep;
  return `${lines.slice(0, keep).join('\n')}\n… ${more} more line${more === 1 ? '' : 's'}`;
}

/**
 * How a script ends: the setting when it forces one way, else what the script says, else `stay`.
 * A script marked `interactive` (it follows a log or opens a shell) follows the same rule: Ctrl+C
 * ends it like any other script, and then the login shell starts or the result is shown.
 */
export function effectiveRunMode(script: Script, setting: ScriptRunSetting): RunMode {
  if (setting === 'stay' || setting === 'close') {
    return setting;
  }
  return script.run === 'close' ? 'close' : 'stay';
}
