/**
 * Which host a Remote-SSH window is connected to, and which of its terminals are on that host.
 *
 * A window that "Remote - SSH" (or Cursor's, or "Open Remote - SSH") opened carries the host in its
 * remote authority, the part of a `vscode-remote://` address in front of the path:
 *
 *   ssh-remote+alias                    the name as it is in the ssh config
 *   ssh-remote+user@host:2222           with a user and a port
 *   ssh-remote+7b22686f73…227d          the hex of {"hostName":"Alias","user":"…","port":22}: the form
 *                                       for names an address cannot carry as they are (capital
 *                                       letters, for one: an address is written in small letters)
 *   ssh-remote+my\x41lias               capital letters as \x41 (older "Open Remote - SSH")
 *
 * In such a window a terminal that is a shell is a shell on that host, except the ones opened with
 * "Create New Integrated Terminal (Local)": VS Code gives those a folder of this computer to start
 * in, as an address. A terminal that runs something else (a task, a debug session, a program an
 * extension draws) is no place to type a script into (see `terminalSide`).
 *
 * Free of the vscode API so it can be tested in plain node.
 */

export const SSH_REMOTE = 'ssh-remote';
const REMOTE_SCHEME = 'vscode-remote';

/** Where ssh was told to go. */
export interface SshDestination {
  host: string;
  user?: string;
  port?: number;
}

/** A host of the config, as far as matching needs it. */
export interface HostFacts {
  /** the name ssh is called with */
  name: string;
  /** the options HostName, User and Port of its own block, when it has them */
  hostName?: string;
  user?: string;
  port?: string | number;
  /** its own block sends the connection through another machine (ProxyJump, ProxyCommand) */
  proxied?: boolean;
}

/** How a window's host was found: by the name ssh is called with, or by the address it points at. */
export type FoundBy = 'name' | 'address';

function toPort(v: unknown): number | undefined {
  const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d{1,5}$/.test(v.trim()) ? Number(v.trim()) : NaN;
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

/** `[user@]host[:port]`, also with the host in square brackets (an IPv6 address). */
function parsePlain(text: string): SshDestination | undefined {
  let rest = text.trim();
  let user: string | undefined;
  let port: number | undefined;
  const at = rest.lastIndexOf('@');
  if (at >= 0) {
    user = rest.slice(0, at) || undefined;
    rest = rest.slice(at + 1);
  }
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
  if (bracketed) {
    rest = bracketed[1];
    port = toPort(bracketed[2]);
  } else if (rest.indexOf(':') >= 0 && rest.indexOf(':') === rest.lastIndexOf(':')) {
    // one colon: a port. More than one: an IPv6 address without brackets, which has no port
    const colon = rest.indexOf(':');
    const p = toPort(rest.slice(colon + 1));
    if (p !== undefined) {
      port = p;
      rest = rest.slice(0, colon);
    }
  }
  return rest ? { host: rest, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) } : undefined;
}

/** The hex form: a JSON text with `hostName`, and perhaps `user` and `port`. Undefined for anything else. */
function parseHex(text: string): SshDestination | undefined {
  if (text.length < 4 || text.length % 2 || !/^[0-9a-f]+$/i.test(text)) {
    return undefined;
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.from(text, 'hex').toString('utf8'));
  } catch {
    // a name that happens to be made of hex digits
    return undefined;
  }
  const o = data as { hostName?: unknown; user?: unknown; port?: unknown } | null;
  if (!o || typeof o !== 'object' || typeof o.hostName !== 'string' || !o.hostName.trim()) {
    return undefined;
  }
  // the name in it may itself be "user@host"
  const inner = parsePlain(o.hostName);
  if (!inner) {
    return undefined;
  }
  const user = typeof o.user === 'string' && o.user ? o.user : inner.user;
  const port = toPort(o.port) ?? inner.port;
  return { host: inner.host, ...(user ? { user } : {}), ...(port !== undefined ? { port } : {}) };
}

/**
 * Where a window's remote authority says ssh went. Undefined when the authority is not one of an
 * ssh window, or says nothing that can be read.
 */
export function parseSshAuthority(authority: string | undefined): SshDestination | undefined {
  if (typeof authority !== 'string') {
    return undefined;
  }
  const plus = authority.indexOf('+');
  if (plus < 0 || authority.slice(0, plus).toLowerCase() !== SSH_REMOTE) {
    return undefined;
  }
  const rest = authority.slice(plus + 1);
  return parseHex(rest) ?? parsePlain(rest.replace(/\\x([0-9a-f]{2})/gi, (_, code: string) => String.fromCharCode(parseInt(code, 16))));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The host of the config that a destination stands for, and how it was found. Undefined when none
 * does or when it cannot be told which of several.
 *
 * First the name ssh is called with: as it is written, then without minding capital letters (an
 * address loses them on the way), and only when exactly one host fits that way. A name with
 * `starPrefix` in front is one of the copies this extension writes for the starred hosts
 * (`Host ★name`): it stands for the host behind it, when no host has the name as it is.
 *
 * Then the HostName option, for a window that was opened to `user@server` by hand: only when
 * exactly one host points there, with the same port and (when both say one) the same user. A host
 * whose block goes through another machine is left out: the window went to that address straight
 * from this computer, and behind a jump host the same address can be another server. A match by
 * address stays a good guess and no more: an option the host takes from a `Host *` block is not
 * seen here.
 *
 * A port that differs from the host's own means another server behind the same name (a container
 * on port 2222, say), so that is no match. A user that differs is still the same server.
 */
export function findWindowHost<T extends HostFacts>(
  dest: SshDestination | undefined, hosts: readonly T[], starPrefix = '',
): { host: T; by: FoundBy } | undefined {
  if (!dest || !dest.host) {
    return undefined;
  }
  const portFits = (h: HostFacts) => dest.port === undefined || dest.port === (toPort(h.port) ?? 22);
  /** undefined: no host has that name. null: some do, and none can be taken. */
  const byName = (name: string): T | null | undefined => {
    const named = hosts.filter(h => h.name === name);
    const fits = named.length ? named : hosts.filter(h => same(h.name, name));
    if (!fits.length) {
      return undefined;
    }
    return fits.length === 1 && portFits(fits[0]) ? fits[0] : null;
  };
  let named = byName(dest.host);
  if (named === undefined && starPrefix && dest.host.startsWith(starPrefix) && dest.host.length > starPrefix.length) {
    named = byName(dest.host.slice(starPrefix.length));
    if (named === undefined) {
      // a starred copy is written for a name, never for an address
      return undefined;
    }
  }
  if (named !== undefined) {
    return named ? { host: named, by: 'name' } : undefined;
  }
  const pointing = hosts.filter(h => !!h.hostName && !h.proxied && same(h.hostName, dest.host)
    && (dest.port ?? 22) === (toPort(h.port) ?? 22)
    && (!dest.user || !h.user || dest.user === h.user));
  return pointing.length === 1 ? { host: pointing[0], by: 'address' } : undefined;
}

/** The host of `findWindowHost`, without how it was found. */
export function matchWindowHost<T extends HostFacts>(dest: SshDestination | undefined, hosts: readonly T[], starPrefix = ''): T | undefined {
  return findWindowHost(dest, hosts, starPrefix)?.host;
}

/** `parseSshAuthority` and `matchWindowHost` in one. */
export function hostOfAuthority<T extends HostFacts>(authority: string | undefined, hosts: readonly T[], starPrefix = ''): T | undefined {
  return matchWindowHost(parseSshAuthority(authority), hosts, starPrefix);
}

/** An address, as far as this file looks at one. */
interface UriLike {
  scheme?: unknown;
  authority?: unknown;
}

const isUriLike = (v: unknown): v is UriLike => !!v && typeof v === 'object' && typeof (v as UriLike).scheme === 'string';

/**
 * The remote authority of an ssh window, read off the addresses the window holds (its folders, its
 * open files, …): the first one that is on a remote reached over ssh.
 */
export function sshAuthorityIn(uris: Iterable<unknown>): string | undefined {
  for (const u of uris) {
    if (isUriLike(u) && u.scheme === REMOTE_SCHEME && typeof u.authority === 'string' && u.authority.toLowerCase().startsWith(`${SSH_REMOTE}+`)) {
      return u.authority;
    }
  }
  return undefined;
}

/** Programs that are a shell with a prompt, by the name of their file. */
const SHELL_PROGRAMS = new Set(['sh', 'bash', 'zsh', 'fish', 'ksh', 'mksh', 'dash', 'ash', 'csh', 'tcsh', 'pwsh', 'powershell', 'cmd']);

/** What VS Code calls the shells it knows, when it says what is in front in a terminal (`terminal.state.shell`, VS Code 1.98 and later). */
const SHELL_KINDS = new Set(['sh', 'bash', 'zsh', 'fish', 'ksh', 'csh', 'pwsh', 'cmd', 'gitbash']);

/** What a shell is started with to be a login shell or one with a prompt. Anything else may be a command for it to run. */
const PROMPT_ONLY = /^(?:-l|-i|-il|-li|--login|--interactive|-nologo)$/i;

/** The shell a program is, by the name of its file (`/usr/bin/zsh`, `C:\…\pwsh.exe`), or undefined when it is none that is known. */
function shellProgram(program: unknown): string | undefined {
  if (typeof program !== 'string') {
    return undefined;
  }
  const name = (program.trim().split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
  return SHELL_PROGRAMS.has(name) ? name : undefined;
}

/** What VS Code says is in front in a terminal right now: a text when it knows the program, undefined when it does not or does not say. */
function shellKind(state: unknown): string | undefined {
  const kind = state && typeof state === 'object' ? (state as { shell?: unknown }).shell : undefined;
  return typeof kind === 'string' && kind ? kind.toLowerCase() : undefined;
}

/** True when a shell was started with nothing but what makes it a login shell or one with a prompt. */
function promptOnly(args: unknown): boolean {
  const list = args === undefined || args === null ? [] : typeof args === 'string' ? args.trim().split(/\s+/).filter(Boolean) : args;
  return Array.isArray(list) && list.every(a => typeof a === 'string' && PROMPT_ONLY.test(a));
}

/**
 * What a terminal of a remote window is, by what VS Code keeps about how it was made
 * (`creationOptions`) and, where VS Code says so, by what is in front in it now (`state`):
 *
 *   'local'   it was given a folder of this computer to start in, as an address: that is what
 *             "Create New Integrated Terminal (Local)" does, and what makes VS Code itself start
 *             the shell here and not on the remote
 *   'remote'  a shell with a prompt on the remote the window is connected to
 *   'other'   anything that is not known to be one: a pseudoterminal an extension draws, a task or
 *             a debug session, a program that is no shell (docker, ssh to a third machine), a shell
 *             that was started with a command to run
 *
 * 'remote' needs something that says so. A terminal that another extension host or VS Code itself
 * made arrives here with its program and arguments only (no `pty`, also when an extension on the
 * server draws it), so "nothing says it is something else" proves nothing:
 *
 *   - its program is a shell and its arguments are none but those of a login shell, or
 *   - no program is told (the default one, or a terminal that came back after Reload Window) and
 *     VS Code says that a shell is in front in it.
 *
 * And when VS Code names what is in front and that is no shell (python, node), it is not one now.
 */
export function terminalSide(creationOptions: unknown, state?: unknown): 'local' | 'remote' | 'other' {
  const o = (creationOptions && typeof creationOptions === 'object' ? creationOptions : {}) as { cwd?: unknown; pty?: unknown; shellPath?: unknown; shellArgs?: unknown };
  if (o.pty) {
    return 'other';
  }
  if (isUriLike(o.cwd) && o.cwd.scheme !== REMOTE_SCHEME) {
    return 'local';
  }
  const kind = shellKind(state);
  if (o.shellPath === undefined || o.shellPath === null || o.shellPath === '') {
    return kind !== undefined && SHELL_KINDS.has(kind) ? 'remote' : 'other';
  }
  if (!shellProgram(o.shellPath) || !promptOnly(o.shellArgs) || (kind !== undefined && !SHELL_KINDS.has(kind))) {
    return 'other';
  }
  return 'remote';
}

/**
 * The shell at the prompt of a terminal, as the engine names shells (`bash`, `zsh`, `pwsh`, …):
 * what VS Code says is in front when it names a shell, else the program the terminal was made
 * with. Undefined when neither tells.
 *
 * A terminal of a remote window runs the shell of VS Code's terminal profile for that server,
 * which need not be the login shell that a lookup of the host saw.
 */
export function terminalShell(creationOptions: unknown, state?: unknown): string | undefined {
  const kind = shellKind(state);
  if (kind !== undefined && SHELL_KINDS.has(kind)) {
    return kind === 'gitbash' ? 'bash' : kind;
  }
  const o = creationOptions && typeof creationOptions === 'object' ? (creationOptions as { shellPath?: unknown }) : undefined;
  return shellProgram(o?.shellPath);
}
