/**
 * The three settings that belong to this computer: which config file is managed, and how it is
 * shared with the user's other computers (the way of syncing and the shared file).
 *
 * They are application settings (`sshManager.local.*`): VS Code reads those from this computer's
 * own settings in every window, also one that is connected to a server, and no server, container
 * or opened folder can set them. There is one set of them for all profiles. Their older names
 * (`sshManager.configFile`, `sshManager.sync.mode`, `sshManager.sync.file`) were machine settings,
 * kept per profile, which a connected window does not take from this computer: there the extension
 * fell back to ~/.ssh/config.
 *
 * Everything else reads the three values from here and writes them through here. They are a
 * snapshot that changes only together with `onDidChange`, so nothing can write to another config
 * file than the one the window shows.
 *
 * From the old names to the one set. What a profile had under the old names is its own (`own`); a
 * profile that had nothing there used ~/.ssh/config without sync. The first window that starts with
 * this version makes what it had the one set (old values are copied to the new names, once). A
 * profile that had something else is not moved to that set behind the user's back: its windows go
 * on with what they had ("held") and ask. Once a profile goes by the one set, the old names are not
 * read in it any more. Windows that start at the same moment come out the same way: while one of
 * them is copying what it had, no other one makes what it had the one set (`copying`).
 *
 * A setting that one window writes reaches the others through VS Code, a moment after the note of it
 * (a file every window reads). VS Code does not always hand it over: a window that starts in the
 * moment of the write can go on reading the settings as they were before it, for as long as the
 * settings file stays as it is. So a window that reads a value as "not set" that the note has, and
 * that it never read itself, does not take its own reading for what the settings say, however long
 * that lasts (`ahead`): it takes the note for it, is "held" on that, notes nothing itself, and after
 * a few seconds has VS Code read the settings again (`readAgain`). When the two still differ then
 * (the line was taken out by hand while no window looked), it asks.
 *
 * A guard on top: a connected window that reads a value as "not set" that it did read before
 * keeps the value it used (also "held") and asks, instead of moving to ~/.ssh/config by itself.
 *
 * While a window is held nothing is moved, merged, pruned or synced by itself. What the windows
 * tell each other is kept in one small file in the extension's storage folder: all windows and all
 * profiles of this computer share that folder (the extension's own state, `globalState`, is kept
 * per profile; it holds only "this profile goes by the one set").
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { OpenQuestions } from './questions';
import type { SyncMode } from './sync';

export function expandHome(p: string): string {
  // on Windows a path that was picked in a dialog is kept as `~\Documents\…` (see `collapseHome`)
  return p === '~' || p.startsWith('~/') || p.startsWith('~' + path.sep) ? path.join(os.homedir(), p.slice(1)) : p;
}

export function collapseHome(p: string): string {
  const home = os.homedir();
  return p === home || p.startsWith(home + path.sep) ? '~' + p.slice(home.length) : p;
}

export const DEFAULT_CONFIG = path.join(os.homedir(), '.ssh', 'config');

// ---------------------------------------------------------------- the values

/** The three values as the settings have them: `undefined` = not set (sync off, the standard config file). */
export interface Raw {
  configFile?: string;
  syncMode?: Exclude<SyncMode, 'off'>;
  syncFile?: string;
}

export interface LocalValues {
  /** full path of the config file */
  configFile: string;
  syncMode: SyncMode;
  /** full path of the shared file, '' when none is set */
  syncFile: string;
  raw: Raw;
  /** this window goes on with other values than the settings say, until the user chooses (see the top of this file): nothing is moved, merged, pruned or synced by itself */
  held: boolean;
}

/** A change of the three values: a key that is left out stays as it is; `undefined`, '' and 'off' take a value away. */
export interface Patch {
  configFile?: string;
  syncMode?: SyncMode;
  syncFile?: string;
}

export type SetFailure = { ok: false; kind: 'held' | 'rejected' | 'noEffect'; message: string; key?: string };
export type SetResult = { ok: true } | SetFailure;

type Name = keyof Raw;
/** in the order they are written: the way of syncing last, so a change that breaks off half-way ends with sync off */
const NAMES: Name[] = ['configFile', 'syncFile', 'syncMode'];
const SECTION = 'sshManager';
const KEYS: Record<Name, string> = { configFile: 'local.configFile', syncFile: 'local.syncFile', syncMode: 'local.syncMode' };
/** the names up to 0.8.3: read until the profile goes by the one set, never written */
const OLD_KEYS: Record<Name, string> = { configFile: 'configFile', syncFile: 'sync.file', syncMode: 'sync.mode' };
/** a name that never has a value: taking it out of the settings changes nothing in them, and has VS Code read them again in the window that does it (see `refresh`) */
const REREAD_KEY = 'local.readAgain';
const WATCHED = [`${SECTION}.local`, `${SECTION}.configFile`, `${SECTION}.sync`];

/** a change of the settings that was not made here is taken after this much quiet: three keys written one after the other arrive as one */
const QUIET_MS = 300;
/** how long what a window said counts as said a moment ago: that it is copying its old values, or that it is writing values (they may still be on their way) */
const FRESH_MS = 10000;
/**
 * A window that has not been handed what another window noted for this long will not be handed it by itself: VS Code
 * took 0.2 to 0.4 s where it did hand a setting over (0.6 to 0.8 s with `QUIET_MS`), so this is that several times over.
 * It is over when a held window looks for the second time (3 s, see `watchHeld`), and long before a note stops being fresh.
 */
const STALE_MS = 2500;
/** a held window looks again after 1 s and 3 s, then this often, and whenever the user comes back to it */
const HELD_POLL_MS = 5000;
/** how long a value that was just written may take to be read back */
const READ_BACK_MS = 1000;
/** a window that waits for another one to copy its old values looks again this often: that window may have been refused, or be gone */
const WAIT_POLL_MS = 1000;
/** the window that copies says so again this often while it is at it: a write of a setting can take long */
const CLAIM_RENEW_MS = 2000;
/** how long a window waits for another one that is changing the note the windows share at this moment (that takes about a millisecond) */
const LOCK_WAIT_MS = 300;
/** a lock on that note that is this old was left behind by a window that is gone */
const LOCK_STALE_MS = 3000;

const hasAny = (raw: Raw) => NAMES.some(n => raw[n] !== undefined);
const sameRaw = (a: Raw, b: Raw) => NAMES.every(n => a[n] === b[n]);
/** the three with every name in them, also one that is not set: for `lastRead`, where "read as not set" is not "never read" */
const named = (raw: Raw): Raw => ({ configFile: raw.configFile, syncFile: raw.syncFile, syncMode: raw.syncMode });
const tripleKey = (raw: Raw) => JSON.stringify(NAMES.map(n => raw[n] ?? ''));
/** a profile that had nothing under the old names: ~/.ssh/config without sync */
const NOTHING_KEY = tripleKey({});
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
/** noted a short time ago (a time that lies ahead is no time of this computer's clock as it is now: not fresh either) */
const isFresh = (at: number) => Math.abs(Date.now() - at) < FRESH_MS;

/** What a settings file holds, made into the three values: anything that is not a usable value counts as not set. */
export function normalize(v: { configFile?: unknown; syncMode?: unknown; syncFile?: unknown } | undefined): Raw {
  const text = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : undefined);
  const out: Raw = {};
  const configFile = text(v?.configFile);
  const syncFile = text(v?.syncFile);
  if (configFile) {
    out.configFile = configFile;
  }
  if (v?.syncMode === 'copy' || v?.syncMode === 'link' || v?.syncMode === 'include') {
    out.syncMode = v.syncMode;
  }
  if (syncFile) {
    out.syncFile = syncFile;
  }
  return out;
}

function toValues(raw: Raw, held: boolean): LocalValues {
  return {
    configFile: path.resolve(expandHome(raw.configFile ?? '~/.ssh/config')),
    syncMode: raw.syncMode ?? 'off',
    syncFile: raw.syncFile ? path.resolve(expandHome(raw.syncFile)) : '',
    raw,
    held,
  };
}

/** The three values in a sentence: "~/Dropbox/SSH/config, sync off". */
export function describe(raw: Raw): string {
  const sync = raw.syncMode ? `sync "${raw.syncMode}"${raw.syncFile ? ` with ${raw.syncFile}` : ''}` : 'sync off';
  return `${raw.configFile ?? '~/.ssh/config'}, ${sync}`;
}

/** why a window is held: its settings do not say what was noted for them (it does not find them, or they were changed by hand), or its profile had something else than the one set */
export type HeldWhy = 'misread' | 'profile';

/**
 * Which values count. `plan` says where they come from:
 *
 * - `'settings'`: the new names. For a profile that goes by the one set (`joined`), for one that had
 *   exactly what the one set says (`join: 'key'`), and for one in which the extension never ran
 *   (`fresh`, with nothing of its own: `join: 'profile'`).
 * - `'first'`: no window of this computer has settled on anything yet (`established` is false), so
 *   what this window had (`own`) is what counts; old values are then copied to the new names.
 *   Also while another window is doing just that (`waiting`):
 *   nothing is decided on a look at half of them, also not when that half is what this window had.
 * - `'own'`: there is one set, and this profile had something else: the window goes on with what
 *   it had, and is `held` (`why: 'profile'`).
 *
 * What the window reads (`now`) is what the settings say, with one exception (`ahead`): the note the
 * windows share (`seen`) holds values that this window was never handed. Then the note is what the
 * settings say, for every rule above, in every kind of window, for as long as that lasts: a profile
 * that had something else keeps that and is asked; a profile that goes by the one set uses the noted
 * values and is `held` on them (`why: 'misread'`), so that nothing is moved, synced or written on the
 * strength of a note. VS Code hands a setting over within a second, as a rule, and the window is
 * released by that; the question comes only once VS Code was told to read the settings again and the
 * two still differ (see `watchHeld`): the settings were changed by hand, or this window cannot read them.
 *
 * The guard on top of `'settings'`: a connected window (`remote`) is held like that for every value
 * that was seen and reads as not set, also one that it did read before. A value that is there is
 * believed unless a window noted a moment ago that it is writing another one.
 */
export function resolve(i: {
  now: Raw; own: Raw; joined: boolean; established: boolean; fresh?: boolean; waiting?: boolean; ahead?: boolean; seen?: Raw; remote: boolean;
}): { raw: Raw; base: Raw; held: boolean; why?: HeldWhy; plan: 'settings' | 'first' | 'own'; join?: 'key' | 'profile' } {
  const seen = i.seen;
  const says = i.ahead && seen ? seen : i.now;
  let join: 'key' | 'profile' | undefined;
  if (!i.joined) {
    // Not while another window is copying what it had (it notes its values for the others before it writes them): what
    // the new names hold at such a moment is half of a change. Not "nothing set" when they are empty, and not "what this
    // window had" when they happen to say the same so far.
    if (!i.established || i.waiting) {
      return { raw: i.own, base: i.own, held: false, plan: 'first' };
    }
    // nothing under the new names is "nothing set", which is what a profile without old values had
    if (sameRaw(i.own, says)) {
      join = 'key';
    } else if (i.fresh && !hasAny(i.own)) {
      join = 'profile';
    } else {
      return { raw: i.own, base: says, held: true, why: 'profile', plan: 'own' };
    }
  }
  if (seen && (i.ahead || (i.remote && NAMES.some(n => seen[n] !== undefined && i.now[n] === undefined)))) {
    return { raw: seen, base: i.now, held: true, why: 'misread', plan: 'settings' };
  }
  return { raw: i.now, base: i.now, held: false, plan: 'settings', ...(join ? { join } : {}) };
}

// ---------------------------------------------------------------- what the windows tell each other

const STATE_FILE = 'local-settings.json';
const LOCK_FILE = `${STATE_FILE}.lock`;

export interface LocalState {
  /**
   * The three values as a window last saw them in the settings, and when. `written`: a window wrote them, and noted
   * them before it did (they may be on their way to the other windows); without it a window read them.
   */
  seen?: { raw: Raw; at: number; written?: boolean };
  /**
   * What windows had before there was one set for the whole computer (as `tripleKey`), once it was brought in line
   * with that set: it was copied to the new names, was the same already, or the user chose. `["","",""]`: nothing,
   * which is ~/.ssh/config without sync. A profile that had one of these goes by the one set.
   */
  legacy?: string[];
  /** choices an older version stored on a server (as `tripleKey`) that the user was asked about */
  server?: string[];
  /** the window that is copying its old values to the new names at this moment */
  copying?: { by: string; at: number };
  /** where the scripts file was when a window last read it (scriptsController.ts) */
  scriptsPlace?: string;
  /** the last "Leave Them There": the two places it was said about, and what they held then (scriptsController.ts) */
  scriptsLeft?: string;
}

function readStateText(dir: string): string | undefined {
  try {
    return fs.readFileSync(path.join(dir, STATE_FILE), 'utf8');
  } catch {
    return undefined;
  }
}

function parseState(text: string | undefined): LocalState {
  const out: LocalState = {};
  if (text === undefined) {
    return out;
  }
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      return out;
    }
    const strings = (x: unknown) => (Array.isArray(x) ? x.filter((e: unknown): e is string => typeof e === 'string').slice(-50) : undefined);
    if (v.seen && typeof v.seen === 'object' && typeof v.seen.at === 'number') {
      out.seen = { raw: normalize(v.seen.raw), at: v.seen.at, ...(v.seen.written === true ? { written: true } : {}) };
    }
    const legacy = strings(v.legacy);
    if (legacy) {
      out.legacy = legacy;
    }
    const server = strings(v.server);
    if (server) {
      out.server = server;
    }
    if (v.copying && typeof v.copying === 'object' && typeof v.copying.by === 'string' && typeof v.copying.at === 'number') {
      out.copying = { by: v.copying.by, at: v.copying.at };
    }
    if (typeof v.scriptsPlace === 'string' && v.scriptsPlace) {
      out.scriptsPlace = v.scriptsPlace;
    }
    if (typeof v.scriptsLeft === 'string' && v.scriptsLeft) {
      out.scriptsLeft = v.scriptsLeft;
    }
  } catch {
    // nothing remembered
  }
  return out;
}

/** Reads the file in the extension's storage folder. It never throws: a file that is missing or damaged remembers nothing. */
export function readLocalState(dir: string): LocalState {
  return parseState(readStateText(dir));
}

/** Stops for a few milliseconds without giving the turn to anything else in this window. */
function pause(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    for (const until = Date.now() + ms; Date.now() < until;) {
      // where a program may not wait like that
    }
  }
}

/**
 * One window at a time changes the file: a lock file next to it, which only one program can make (`wx`). Returns how
 * to give the lock back; undefined when it was not to be had in time (another window holds it for longer than a change
 * takes, or no lock can be made in this folder): then the change is made without it, as carefully as before there was one.
 * A lock that a window left behind when it went down is taken away once it is old.
 */
function lockState(dir: string): (() => void) | undefined {
  const lock = path.join(dir, LOCK_FILE);
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, 'wx', 0o600));
      return () => {
        try {
          fs.unlinkSync(lock);
        } catch {
          // it is gone already
        }
      };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') {
        return undefined;
      }
    }
    let age: number | undefined;
    try {
      age = Date.now() - fs.statSync(lock).mtimeMs;
    } catch {
      // given back in this instant: the next try gets it
    }
    if (age !== undefined && Math.abs(age) > LOCK_STALE_MS) {
      try {
        fs.unlinkSync(lock);
      } catch {
        // another window took it away
      }
    }
    if (Date.now() >= until) {
      return undefined;
    }
    pause(4);
  }
}

/**
 * Changes the file: read, changed, written next to it and renamed over it, so another window never reads half a file.
 * One window does that at a time (`lockState`), so that no window writes over a note another one made between its read
 * and its rename. Where the lock is not to be had: when another window changed the file in between, the change is made
 * again on top of what that window wrote (`change` may run more than once), which makes the time in which one can undo
 * the other's note as short as a rename. A change that leaves everything as it was writes nothing.
 */
export function changeLocalState(dir: string, change: (state: LocalState) => void): void {
  const file = path.join(dir, STATE_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(dir, { recursive: true });
  const unlock = lockState(dir);
  let written = false;
  try {
    for (let tries = 0; ; tries++) {
      const was = readStateText(dir);
      const state = parseState(was);
      const before = JSON.stringify(state);
      change(state);
      if (JSON.stringify(state) === before) {
        return;
      }
      written = true;
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      if (tries < 3 && readStateText(dir) !== was) {
        continue;
      }
      fs.renameSync(tmp, file);
      written = false;
      return;
    }
  } finally {
    if (written) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // it was never written
      }
    }
    unlock?.();
  }
}

// ---------------------------------------------------------------- the settings

export interface LocalSettingsOptions {
  /** the extension's storage folder (`context.globalStorageUri`). Without it, what is remembered lives as long as this object. */
  dir?: string;
  /** the extension's state of this profile (`context.globalState`): it keeps that the profile goes by the one set */
  profile?: vscode.Memento;
  /** the extension ran in this profile before this start: a profile in which it never ran had no arrangement of its own */
  usedBefore?: boolean;
  log?: (line: string) => void;
  /** how long to wait for quiet before a change made elsewhere is taken, in ms. 0: at once. */
  quiet?: number;
}

/** what made the values change: the window wrote them itself (`set`), or the user said "Use What the Settings Say" (`follow`) */
export type ChangeCause = 'set' | 'follow';

interface Look {
  now: { raw: Raw; present: boolean };
  /** what this profile had under the old names (nothing: ~/.ssh/config without sync) */
  own: Raw;
  ownKey: string;
  /** what an older version stored under the old names on the server this window is connected to */
  server: Raw;
  /** a connected window of a VS Code before 1.97: this computer's old values cannot be told from the server's */
  mixed: boolean;
  state: LocalState;
  plan: 'settings' | 'first' | 'own';
  join?: 'key' | 'profile';
  raw: Raw;
  base: Raw;
  held: boolean;
  why?: HeldWhy;
  /** another window is copying its old values to the new names at this moment: what it had is the one set, not what this window had, and nothing is decided yet */
  waiting: boolean;
  /** the note holds values that this window was never handed: the note is taken for what the settings say (see `contradicted`) */
  ahead: boolean;
  /** the window goes by what the settings of this computer say, as far as anybody can tell: only then is anything noted for the other windows */
  settled: boolean;
}

const JOINED_KEY = 'local.joined';
let windows = 0;

export class LocalSettings implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<{ before: LocalValues; after: LocalValues; cause?: ChangeCause }>();
  /** The values the window goes by are others now. It fires once per change, also when three settings were written. */
  readonly onDidChange = this.changed.event;
  /**
   * The questions of this window that have no answer yet: the ones asked here, and the one about scripts in another
   * place (scriptsController.ts). The status bar shows a sign while there is one (questions.ts).
   */
  readonly questions = new OpenQuestions();

  private readonly dir: string | undefined;
  private readonly profile: vscode.Memento | undefined;
  private readonly fresh: boolean;
  private readonly log: (line: string) => void;
  private readonly quiet: number;
  private readonly subs: vscode.Disposable[] = [];
  /** this window, for the other windows of this computer */
  private readonly token = `${process.pid}.${++windows}.${Date.now().toString(36)}`;
  private snapshot: LocalValues;
  /** what the settings themselves say, when that is not what the window goes by (held) */
  private base: Raw = {};
  private why: HeldWhy | undefined;
  private isSettled = false;
  /** what could not be written to the storage folder (everything, when there is none): it counts for this window until the file holds something newer */
  private mem: LocalState = {};
  private unwritableSaid = false;
  /** this profile goes by the one set: also kept in the state of the profile, when there is one */
  private joinedHere = false;
  private writing = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private quietTimer: ReturnType<typeof setTimeout> | undefined;
  private heldTimer: ReturnType<typeof setTimeout> | undefined;
  private waitTimer: ReturnType<typeof setTimeout> | undefined;
  /** runs while this window copies its old values: it says again that it does (see `copyOld`) */
  private claimTimer: ReturnType<typeof setInterval> | undefined;
  /** the notice of a held window is shown once per window by itself */
  private noticed = false;
  /** the old values are copied once per session; a copy that failed is tried at the next start */
  private copying = false;
  /**
   * What this window read under the new names, name by name, when it last read what the note said (or nothing was noted,
   * or it noted what it read itself): a value it read like that and reads otherwise now was changed in front of it.
   */
  private lastRead: Raw | undefined;
  /** since when the note holds values that this window was not handed */
  private aheadSince: number | undefined;
  /** VS Code was told to read the settings again in this window (`readAgain`): once per session */
  private reread: 'asked' | 'done' | undefined;
  /** the choices stored on a server (as `tripleKey`) whose question this window showed by itself: each once per window */
  private readonly serverAsked = new Set<string>();
  /** that question while it has no answer: the choice it is about (as `tripleKey`) */
  private serverOpen: string | undefined;
  private disposed = false;

  constructor(options: LocalSettingsOptions = {}) {
    this.dir = options.dir;
    this.profile = options.profile;
    this.fresh = !options.usedBefore;
    this.log = options.log ?? (() => undefined);
    this.quiet = options.quiet ?? QUIET_MS;
    this.snapshot = toValues({}, false);
    this.subs.push(
      vscode.workspace.onDidChangeConfiguration(e => {
        // what this object writes itself is looked at once, when all of it is written (see `write`)
        if (!this.writing && WATCHED.some(k => e.affectsConfiguration(k))) {
          this.later();
        }
      }),
      // a window that is held, or not sure for another reason, may have been released by what the user did in another window,
      // and a question that is open here may have been answered there
      vscode.window.onDidChangeWindowState(s => {
        if (s.focused && (this.snapshot.held || !this.isSettled || this.serverOpen !== undefined)) {
          this.sync();
        }
      }),
    );
    this.sync(true);
  }

  /** The three values this window goes by. They change only together with `onDidChange`. */
  get values(): LocalValues {
    return this.snapshot;
  }

  /** Every kind of connected window: Remote-SSH, WSL, a container, a tunnel. */
  get remote(): boolean {
    return !!vscode.env.remoteName;
  }

  /** Why this window is held, when it is. */
  get heldWhy(): HeldWhy | undefined {
    return this.snapshot.held ? this.why : undefined;
  }

  /**
   * The window goes by what the settings of this computer say for every window, as far as anybody can tell. Only then
   * does it note anything for the other windows, such as where the scripts are. Not so: a held window; one that still
   * uses its old values because they are not copied yet; a connected one that reads nothing and has nothing to compare with;
   * one that has not been handed what another window noted.
   * It can become true without `onDidChange` (the values stay the same when old values are copied).
   */
  get settled(): boolean {
    return this.isSettled;
  }

  /** For a held window: what it goes on using and what the settings say now. */
  get heldText(): string | undefined {
    if (!this.snapshot.held) {
      return undefined;
    }
    const mine = describe(this.snapshot.raw);
    const theirs = describe(this.base);
    // the window never read what was noted (see `contradicted`): what it reads itself is not said to be what the settings say
    const unread = this.aheadSince !== undefined;
    if (this.why === 'profile') {
      return `This window used ${mine} until now. The config file and the sync setup are now the same in every window and every profile of this computer, and the settings say ${theirs}. `
        + (unread ? 'That is what another window noted: this window has not read it in its own settings. ' : '')
        + 'The window keeps using the first until you choose: "Keep Using It" makes it the setting of this computer, for every profile. Nothing is moved or synced by itself meanwhile.';
    }
    return unread
      ? `This window uses ${mine}, as another window of this computer noted it, but does not find that in its own settings: it reads ${theirs} there. `
        + 'Either the settings file was changed by hand, or VS Code has not passed on to this window what the other one wrote; "Reload Window" shows which. Nothing is moved or synced by itself until you choose. '
        + '"Keep Using It" writes them into the settings. "Use What the Settings Say" has the settings read once more and goes by them, in every window of this computer.'
      : `This window used ${mine}, but its settings now say ${theirs}. It keeps using the first until you choose. Nothing is moved or synced by itself meanwhile. `
        + '"Use What the Settings Say" goes for every window of this computer.';
  }

  // ---- reading

  private inspect(key: string): { globalValue?: unknown; globalLocalValue?: unknown; globalRemoteValue?: unknown } | undefined {
    // what the user's own settings hold, not a default: only that tells "not set" from "set to the default"
    return vscode.workspace.getConfiguration(SECTION).inspect<unknown>(key) as { globalValue?: unknown; globalLocalValue?: unknown; globalRemoteValue?: unknown } | undefined;
  }

  private globalValue(key: string): unknown {
    return this.inspect(key)?.globalValue;
  }

  private readNow(): { raw: Raw; present: boolean } {
    const v = { configFile: this.globalValue(KEYS.configFile), syncMode: this.globalValue(KEYS.syncMode), syncFile: this.globalValue(KEYS.syncFile) };
    return { raw: normalize(v), present: v.configFile !== undefined || v.syncMode !== undefined || v.syncFile !== undefined };
  }

  /**
   * The old names. They are window settings now, so VS Code hands out the value of the profile's own settings file, in
   * a window on this computer and in a connected one, and never mixes in another profile's. In a connected window the
   * server's settings count for them too. VS Code tells the two apart from 1.97 on (`globalLocalValue`,
   * `globalRemoteValue`: there at run time, not in the typed API); before that only the two laid over each other are
   * to be had (`mixed`).
   */
  private readOld(): { own: Raw; server: Raw; mixed: boolean } {
    const own: Record<string, unknown> = {};
    const server: Record<string, unknown> = {};
    let mixed = false;
    for (const name of NAMES) {
      const found = this.inspect(OLD_KEYS[name]);
      const split = !!found && ('globalLocalValue' in found || 'globalRemoteValue' in found);
      own[name] = split ? found.globalLocalValue : found?.globalValue;
      if (this.remote) {
        server[name] = split ? found.globalRemoteValue : undefined;
        mixed = mixed || !split;
      }
    }
    return { own: normalize(own), server: normalize(server), mixed };
  }

  private state(): LocalState {
    const file = this.dir ? readLocalState(this.dir) : {};
    const mine = this.mem;
    const both = (a: string[] | undefined, b: string[] | undefined) => (b?.length ? [...new Set([...(a ?? []), ...b])] : a);
    return {
      ...file,
      seen: mine.seen && (!file.seen || file.seen.at <= mine.seen.at) ? mine.seen : file.seen,
      legacy: both(file.legacy, mine.legacy),
      server: both(file.server, mine.server),
    };
  }

  private saveState(change: (state: LocalState) => void): void {
    if (this.dir) {
      try {
        changeLocalState(this.dir, change);
        return;
      } catch (e: any) {
        // Remembered for this window then: the guard still works inside it, and the next change tries the folder again.
        if (!this.unwritableSaid) {
          this.unwritableSaid = true;
          this.log(`Settings: what this window remembers could not be written to ${collapseHome(this.dir)} (${e?.message ?? e}).`);
        }
      }
    }
    const next = this.state();
    change(next);
    this.mem = { seen: next.seen, legacy: next.legacy, server: next.server };
  }

  private profileJoined(): boolean {
    return this.joinedHere || this.profile?.get<boolean>(JOINED_KEY) === true;
  }

  private look(): Look {
    const now = this.readNow();
    const old = this.readOld();
    const state = this.state();
    const ownKey = tripleKey(old.own);
    const legacy = state.legacy ?? [];
    const joined = this.profileJoined() || legacy.includes(ownKey);
    // a note of what the settings said is written only by a window that goes by the one set: then there is one
    const established = now.present || legacy.length > 0 || state.seen !== undefined;
    const ahead = this.contradicted(state, now.raw);
    const noted = state.seen?.raw;
    const read = named(now.raw);
    this.lastRead = { ...this.lastRead, ...Object.fromEntries(NAMES.filter(n => !noted || read[n] === noted[n]).map(n => [n, read[n]])) };
    const waiting = this.claimedElsewhere(state);
    const r = resolve({ now: now.raw, own: old.own, joined, established, fresh: this.fresh, waiting, ahead, seen: state.seen?.raw, remote: this.remote });
    // (a window that goes by what was noted because the settings themselves have not reached it is held)
    const settled = !r.held && (r.plan === 'settings'
      // a connected window that reads nothing set, and nobody ever noted anything to compare with: it may be misreading
      ? !(this.remote && !hasAny(r.base) && state.seen === undefined)
      // nothing is set anywhere, says a window that reads its own settings; not while another window is making what it had the one set
      : !hasAny(old.own) && !this.remote && !waiting);
    return { now, own: old.own, ownKey, server: old.server, mixed: old.mixed, state, waiting, ahead, settled, ...r };
  }

  /** Another window says that it is copying its old values to the new names, and said so a short time ago. */
  private claimedElsewhere(state: LocalState): boolean {
    return !!state.copying && state.copying.by !== this.token && isFresh(state.copying.at);
  }

  /**
   * The note stands against what this window reads: it holds a value for a setting that is not in the settings as this
   * window reads them (the line is not there: one that says "off" or holds nothing was written by somebody, and is a value
   * like any other), and that the window never read.
   * The note is a file every window reads directly; a setting another window wrote is handed to this one by VS Code, a
   * moment later or, for a window that started in that moment, not at all. Time does not change that: the windows never
   * leave the new names empty where there were values (see `writeAll`), so only a hand that took the line out makes such
   * a reading true, and then the user is asked (see `resolve`). It ends when the window reads what was noted, or when
   * the note says what the window reads.
   *
   * (A value this window did read and that is gone or another one now was changed in front of it: that is what the
   * settings say.) The other way round, a value the window reads that the note does not have, or has otherwise: only
   * against a note of a moment ago by a window that wrote what it noted. That window's change may not have been handed
   * to this one; an older note that differs was overtaken by a change of the settings file that no window saw.
   */
  private contradicted(state: LocalState, now: Raw): boolean {
    const seen = state.seen;
    if (!seen) {
      return false;
    }
    const had = this.lastRead;
    const other = !!seen.written && (isFresh(seen.at) || this.aheadSince !== undefined);
    return NAMES.some(n => now[n] !== seen.raw[n] && !(had && n in had && had[n] === seen.raw[n]) && (this.globalValue(KEYS[n]) === undefined || other));
  }

  /**
   * The window has been without what was noted for longer than VS Code takes to hand a setting over, and the note has
   * been at rest that long too (the window that wrote it is done: it stamps the note again when its write returns, and
   * says while it copies).
   */
  private overdue(state: LocalState): boolean {
    const now = Date.now();
    return this.aheadSince !== undefined && !!state.seen && now - this.aheadSince >= STALE_MS && Math.abs(now - state.seen.at) >= STALE_MS
      && !this.claimedElsewhere(state);
  }

  private later(): void {
    clearTimeout(this.quietTimer);
    if (this.quiet <= 0) {
      this.sync();
      return;
    }
    this.quietTimer = setTimeout(() => this.sync(), this.quiet);
    this.quietTimer.unref?.();
  }

  /** Reads the settings and what is remembered, and takes the outcome: the one place where the snapshot changes. */
  private sync(first = false, cause?: ChangeCause): void {
    if (this.disposed || this.writing) {
      return;
    }
    clearTimeout(this.quietTimer);
    this.quietTimer = undefined;
    const l = this.look();
    this.sayAhead(l);
    if (!l.ahead) {
      // a window that was not handed what was noted decides nothing by what it reads, and notes nothing for the other windows
      this.settle(l);
      this.remember(l);
    } else if (this.reread === undefined && this.overdue(l.state)) {
      this.readAgain();
    }
    this.take(l, first, cause);
    if (!l.held && l.plan === 'first' && hasAny(l.own) && !l.waiting) {
      this.copyFirst(l);
    }
    this.serverChoice(l);
    // The window that copies is seen at work by its changes of the settings. This is for the case that there are none:
    // its copy was refused, or it is gone and what it said runs out. (A held window looks again by itself, see `watchHeld`.)
    clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    if (l.waiting && l.plan === 'first') {
      this.waitTimer = setTimeout(() => this.sync(), WAIT_POLL_MS);
      this.waitTimer.unref?.();
    }
  }

  /** The log says when a window was not handed what was noted, and how long it took until the two said the same (`QUIET_MS` included). */
  private sayAhead(l: Look): void {
    const noted = l.state.seen?.raw ?? {};
    if (l.ahead && this.aheadSince === undefined) {
      this.aheadSince = Date.now();
      this.log(`Settings: another window noted ${describe(noted)}, and this window has not been handed all of it. It ${l.plan === 'settings' ? 'goes by what was noted' : 'keeps what it had'} meanwhile.`);
    } else if (!l.ahead && this.aheadSince !== undefined) {
      const ms = Date.now() - this.aheadSince;
      this.aheadSince = undefined;
      this.log(sameRaw(noted, l.now.raw)
        ? `Settings: it was handed to this window after ${ms} ms.`
        : `Settings: the note is another one after ${ms} ms. What the window reads counts: ${describe(l.now.raw)}.`);
    }
  }

  /**
   * Has VS Code read this computer's settings again in this window: VS Code does that in the window that writes a
   * setting, before it says that the setting is written, whether the file had to change for it or not. What is "written"
   * is a name that never has a value (package.json says so), taken out once more: nothing changes in the settings file,
   * whatever this window has or has not been handed of it. False: VS Code refused (the log says why), or gave no answer.
   */
  private refresh(): Promise<boolean> {
    const read = Promise.resolve()
      .then(() => vscode.workspace.getConfiguration(SECTION).update(REREAD_KEY, undefined, vscode.ConfigurationTarget.Global))
      .then(() => true, (e: any) => {
        this.log(`Settings: VS Code did not read the settings again (${e?.message ?? e}).`);
        return false;
      });
    // not for ever: a window that gets no answer goes on, and asks the user
    return Promise.race([read, sleep(STALE_MS).then(() => false)]);
  }

  /** … by itself, once per session, when a window has not been handed what was noted for too long (see `overdue`). Whatever comes of it, the window looks again when it is done. */
  private readAgain(): void {
    this.reread = 'asked';
    void this.enqueue(async () => {
      try {
        const state = this.state();
        if (!this.disposed && this.contradicted(state, this.readNow().raw)) {
          this.log(`Settings: this window has not been handed ${describe(state.seen?.raw ?? {})} for ${Date.now() - (this.aheadSince ?? Date.now())} ms. It has VS Code read the settings again.`);
          await this.refresh();
        }
      } finally {
        this.reread = 'done';
        this.sync();
      }
    });
  }

  /** Notes that this profile goes by the one set from now on, when that is what the look found. */
  private settle(l: Look): void {
    if (l.held) {
      return;
    }
    if (l.plan === 'settings') {
      if (l.join) {
        this.join(l.join === 'key' ? l.ownKey : undefined);
      } else if (!this.profileJoined() && (hasAny(l.own) || !this.remote)) {
        // known by what it had: kept for the profile too, so that tidying the old lines away later changes nothing
        this.join();
      }
    } else if (l.plan === 'first' && !hasAny(l.own) && !this.remote && !l.waiting) {
      // Nothing was ever set here, and no window settled on anything: "nothing" is the one set from now on. Said by a window
      // on this computer only: a connected one that reads nothing may be misreading. And not while another window is copying
      // what it had: that window was first, so its values become the one set, and this profile is asked like every other
      // that had something else. The window looks again when the copy is done (see `sync`).
      if (!this.noteNothing(l)) {
        l.waiting = true;
        l.settled = false;
      }
    }
  }

  /**
   * Makes "nothing" the one set, if the note the windows share still says what the look found: no window made what it
   * had the one set, none says that it is copying what it had, and none noted values that this window does not read. That is asked
   * in the step that writes the note, so that of two windows that start in the same instant only one makes what it had the
   * one set. A note that says "nothing" already says what this window had: it goes by it, and nothing is written.
   * False: another window was first, with something else.
   */
  private noteNothing(l: Look): boolean {
    const key = l.ownKey;
    let free = true;
    this.saveState(s => {
      const noted = s.legacy ?? [];
      free = noted.includes(key) || (!noted.length && !this.claimedElsewhere(s) && !this.contradicted(s, l.now.raw));
      if (free && !noted.length) {
        s.legacy = [key];
      }
    });
    if (free) {
      this.join();
    }
    return free;
  }

  /** This profile goes by the one set. `key`: what it had before, for the other windows and profiles that had the same. */
  private join(key?: string): void {
    this.joinedHere = true;
    if (this.profile && this.profile.get<boolean>(JOINED_KEY) !== true) {
      void Promise.resolve(this.profile.update(JOINED_KEY, true)).then(undefined, (e: any) => this.log(`Settings: ${e?.message ?? e}`));
    }
    if (key !== undefined && !(this.state().legacy ?? []).includes(key)) {
      this.saveState(s => {
        s.legacy = [...new Set([...(s.legacy ?? []), key])];
      });
    }
  }

  /** Keeps what the settings say for the guard of the connected windows. Only a window that goes by them does: the others do not know. */
  private remember(l: Look): void {
    if (l.held || l.plan !== 'settings') {
      return;
    }
    const seen = l.state.seen;
    if (seen && sameRaw(seen.raw, l.base)) {
      return;
    }
    if (!seen && !hasAny(l.base)) {
      // nothing was ever set: there is nothing to guard
      return;
    }
    // What this window reads counts, a value that was taken away in front of it included. (Not what a window reads that
    // was never handed what the note holds, or the change another window is in the middle of: see `sync`. And a connected
    // window cannot take a value away from the note by itself: it would be held for that, see `resolve`.)
    this.saveState(s => {
      s.seen = { raw: l.base, at: Date.now() };
    });
    this.lastRead = named(l.base);
  }

  private take(l: Look, first = false, cause?: ChangeCause): void {
    const before = this.snapshot;
    const after = toValues(l.raw, l.held);
    const why = this.why;
    this.base = l.base;
    this.why = l.held ? l.why : undefined;
    this.isSettled = l.settled;
    if (after.held && !before.held) {
      if (l.why === 'profile') {
        this.log(`Settings: this window used ${describe(l.raw)} until now; the settings of this computer, the same in every profile now, say ${describe(l.base)}. It keeps using the first until the user chooses.`);
      } else if (!l.ahead) {
        // (for values it was never handed, `sayAhead` said so)
        this.log(`Settings: this window does not find the settings it used (${describe(l.raw)}); the settings now say ${describe(l.base)}. It keeps using the first.`);
      }
      this.watchHeld(0);
    } else if (!after.held && before.held) {
      clearTimeout(this.heldTimer);
      this.heldTimer = undefined;
      this.questions.set('held', undefined);
      this.log(`Settings: this window goes by its settings again (${describe(l.raw)}).`);
    }
    if (first || before.held !== after.held || !sameRaw(before.raw, after.raw)) {
      this.snapshot = after;
      if (!first) {
        this.changed.fire({ before, after, ...(cause ? { cause } : {}) });
      }
    } else if (after.held && why !== this.why) {
      // held for another reason now: the question is another one
      this.noticed = false;
    }
  }

  /**
   * Looks again while held: after 1 s and 3 s (the change of another window may be a moment behind), then every few seconds.
   * The question comes by itself once per window: after 3 s for settings that are not found, after 1 s for a profile that
   * had something else (that does not pass by itself); later where the settings are read again first. A window that is held once more after that opens the question at
   * the same moment without the message: the sign in the status bar stands for it (questions.ts).
   */
  private watchHeld(step: number): void {
    clearTimeout(this.heldTimer);
    this.heldTimer = setTimeout(() => {
      this.heldTimer = undefined;
      this.sync();
      if (this.disposed || !this.snapshot.held) {
        return;
      }
      // A window that was not handed what the note holds has VS Code read the settings again first (see `sync`): no
      // question is asked on the strength of the note alone, it waits for what comes of that. (The window looks every
      // 2 s meanwhile.)
      const waits = this.aheadSince !== undefined && this.reread !== 'done';
      if (!waits && (step >= 1 || this.why === 'profile')) {
        if (!this.noticed) {
          this.noticed = true;
          void this.askHeld();
        } else if (!this.questions.has('held')) {
          // Held once more in this session. The message came by itself once and does not come a second time, but the
          // question is open again, and the window moves and syncs nothing until it is answered: the sign says so.
          this.openHeld();
        }
      }
      this.watchHeld(waits ? 1 : step + 1);
    }, step === 0 ? 1000 : step === 1 ? 2000 : HELD_POLL_MS);
    this.heldTimer.unref?.();
  }

  // ---- the old names

  /**
   * The first start with the new names, in the first profile: the old values are in use already (see `resolve`); here
   * they are written under the new names, where every window of this computer finds them. One window does it: the
   * others wait and look again. A connected window that cannot tell this computer's old values from the server's
   * leaves it to a window on this computer.
   */
  private copyFirst(l: Look): void {
    if (this.copying || (this.remote && l.mixed)) {
      return;
    }
    let mine = true;
    this.saveState(s => {
      mine = !this.claimedElsewhere(s) && !this.contradicted(s, l.now.raw);
      if (mine) {
        s.copying = { by: this.token, at: Date.now() };
      }
    });
    if (!mine) {
      // the other window's writes are seen as changes of the settings; `sync` looks again by itself for the case that it gave up
      l.waiting = true;
      return;
    }
    this.copying = true;
    void this.enqueue(() => this.copyOld());
  }

  private async copyOld(): Promise<void> {
    let stale = false;
    try {
      if (this.disposed) {
        return;
      }
      // The look this copy was planned by is from a moment ago. It is made only if the look of this moment says the same:
      // no window settled on anything meanwhile (nothing is noted, and the new names hold nothing, not even "off"), no
      // other window copies, and the old values are still there. Anything else is taken as it is found (`sync`): the
      // window may be held by now, and asks.
      const l = this.look();
      if (l.plan !== 'first' || l.waiting || !hasAny(l.own)) {
        stale = true;
        return;
      }
      const own = l.own;
      // What this window said runs out (the others must not wait for a window that is gone), so it says it again while a
      // write is on its way, and asks before each setting whether the copy is still its own.
      let lost = false;
      this.claimTimer = setInterval(() => this.renewClaim(), CLAIM_RENEW_MS);
      this.claimTimer.unref?.();
      const r = await this.write(own, undefined, () => {
        lost = !this.renewClaim();
        return !lost;
      });
      if (lost) {
        // not tried to the end: when the window that took the copy over is gone too, it is this window's to make again
        this.copying = false;
      }
      this.log(r.ok
        ? `Settings: ${describe(own)} was copied from the old setting names to sshManager.local.*.`
        : lost ? `Settings: the copy of the old settings (${describe(own)}) to sshManager.local.* was stopped: this window was held up, and another window of this computer went ahead meanwhile.`
        : `Settings: the old settings (${describe(own)}) could not be copied to sshManager.local.* (${r.message}). They are used as they are; the copy is tried again at the next start.`);
    } finally {
      clearInterval(this.claimTimer);
      this.claimTimer = undefined;
      this.saveState(s => {
        if (s.copying?.by === this.token) {
          delete s.copying;
        }
      });
      if (stale) {
        // nothing was tried: a later look may find that the copy is this window's to make after all (the window it was left to is gone)
        this.copying = false;
        this.sync();
      }
    }
  }

  /**
   * The window that copies says again that it does. False: it is not its copy any more. It was stopped for longer than
   * what it said stays fresh (the computer slept, the window hung), and another window took the copy over or made what
   * it had the one set meanwhile.
   */
  private renewClaim(): boolean {
    let mine = true;
    this.saveState(s => {
      mine = !s.legacy?.length && (!s.copying || s.copying.by === this.token);
      if (mine) {
        s.copying = { by: this.token, at: Date.now() };
      }
    });
    return mine;
  }

  /**
   * A choice that a version up to 0.8.3 stored on the server (it was made from a connected window, and machine settings
   * of such a window were kept there). It is not read any more: the window goes by this computer's settings. The user is
   * told once, and can take it over for this computer.
   */
  private serverChoice(l: Look): void {
    const key = tripleKey(l.server);
    // Nothing is read from the server at this moment. That is no answer: a window that reads nothing for a moment reads
    // nothing of the server's either. The question is closed while there is nothing to ask about, and opened again
    // when the choice is back and still has no answer.
    const none = !hasAny(l.server);
    const answered = !none && (l.state.server ?? []).includes(key);
    const same = !none && !answered && !l.held && sameRaw(l.server, l.raw);
    if (this.serverOpen !== undefined && (none || answered || same || key !== this.serverOpen)) {
      // answered in another window, or there is nothing to choose between (any more, or at this moment)
      this.closeServer();
    }
    if (l.held || none || answered) {
      return;
    }
    if (same) {
      this.noteServer(key);
      return;
    }
    if (this.serverOpen === key) {
      return;
    }
    // the message comes by itself once per window and choice; after that the sign in the status bar stands for it
    const first = !this.serverAsked.has(key);
    this.serverAsked.add(key);
    if (first) {
      this.log(`Settings: the machine this window is connected to holds a choice of an older version (${describe(l.server)}). It is not used: this computer's settings say ${describe(l.raw)}.`);
    }
    this.serverOpen = key;
    this.questions.set('server', {
      label: 'Config file and sync kept on the connected machine: use them on this computer?',
      ask: () => {
        // it may have been answered in another window meanwhile
        this.sync();
        if (this.serverOpen === key) {
          this.askServer(l.server, key);
        }
      },
    });
    if (first) {
      this.askServer(l.server, key);
    }
  }

  /** The user was asked about this choice of a server, or it is what this computer's settings say anyway: no window asks about it again. */
  private noteServer(key: string): void {
    this.saveState(s => {
      s.server = [...new Set([...(s.server ?? []), key])];
    });
  }

  private closeServer(): void {
    this.serverOpen = undefined;
    this.questions.set('server', undefined);
  }

  /** The question itself. It is shown again from the sign in the status bar while it has no answer; an answer counts once. */
  private askServer(server: Raw, key: string): void {
    const use = 'Use Them on This Computer';
    const ignore = 'Ignore';
    void Promise.resolve(vscode.window.showInformationMessage(
      `SSH Config Manager: an older version kept a config file and sync setup in the settings of the machine this window is connected to: ${describe(server)}. `
        + `They are not read from there any more. This computer's own settings count in every window, and they say ${describe(this.snapshot.raw)}. Use the ones from that machine on this computer?`,
      use, ignore,
    )).then(async pick => {
      if (this.disposed || this.serverOpen !== key || (pick !== use && pick !== ignore)) {
        return;
      }
      if (pick === use) {
        const r = await this.enqueue<SetResult>(async () => (this.snapshot.held ? { ok: false, kind: 'held', message: this.heldText ?? '' } : this.write(server, 'set')));
        if (!r.ok) {
          await this.report(r);
          return;
        }
      }
      this.noteServer(key);
      this.closeServer();
    }).then(undefined, (e: any) => this.log(`Settings: ${e?.stack ?? e}`));
  }

  // ---- writing

  /**
   * Changes the three settings, in this computer's own settings whatever the window is connected to.
   * The window goes by the new values when all of them are written and read back, with one `onDidChange`.
   * When VS Code refuses a write, everything is put back. When a value was written and this window still reads
   * another one, it stays written. Both return the reason, for `report`.
   */
  set(patch: Patch): Promise<SetResult> {
    return this.enqueue<SetResult>(async () => {
      if (this.snapshot.held) {
        return { ok: false, kind: 'held', message: this.heldText ?? '' };
      }
      // on top of what the window goes by: old values that are still waiting to be copied come along
      return this.write(normalize({ ...this.snapshot.raw, ...patch }), 'set');
    });
  }

  /** One change after the other. */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * One setting. A write that VS Code refuses is not tried a second time: when it was refused because the file changed
   * under it, VS Code is left with unsaved changes in that file and refuses every further write until the user saved it.
   */
  private async update(name: Name, value: string | undefined): Promise<void> {
    await vscode.workspace.getConfiguration(SECTION).update(KEYS[name], value, vscode.ConfigurationTarget.Global);
  }

  private async write(intended: Raw, cause?: ChangeCause, go?: () => boolean): Promise<SetResult> {
    this.writing++;
    clearTimeout(this.quietTimer);
    this.quietTimer = undefined;
    try {
      return await this.writeAll(intended, go);
    } finally {
      this.writing--;
      // one look, and one event, for the whole change
      this.sync(false, cause);
    }
  }

  /** `go`: asked before each setting is written; false stops the change, and what was written of it is taken back. */
  private async writeAll(intended: Raw, go?: () => boolean): Promise<SetResult> {
    if (this.aheadSince !== undefined) {
      // A window that was not handed all the settings would take one for "as wanted" that is not, and leave it: it reads
      // them again before it compares. (When VS Code refuses that, it refuses the writes below too.)
      await this.refresh();
    }
    const before = this.state();
    const own = this.readOld().own;
    // Old values are left in place (a window of the version before still reads them). So that no profile ever takes "nothing
    // set" for "nobody chose yet" again, also when the storage folder was emptied, the new names never go back to nothing
    // while old values are about on this computer: sync is then written as "off".
    const mark = !hasAny(intended) && (hasAny(own) || (before.legacy ?? []).some(k => k !== NOTHING_KEY));
    const wanted: Record<Name, string | undefined> = { configFile: intended.configFile, syncFile: intended.syncFile, syncMode: intended.syncMode ?? (mark ? 'off' : undefined) };
    // Noted first: a window that reads the settings a moment later, or is not handed them at all, goes by this.
    this.saveState(s => {
      s.seen = { raw: intended, at: Date.now(), written: true };
    });
    const done: { name: Name; was: unknown }[] = [];
    let failure: SetFailure | undefined;
    for (const name of NAMES) {
      const was = this.globalValue(KEYS[name]);
      if (was === wanted[name]) {
        continue;
      }
      if (go && !go()) {
        failure = { ok: false, kind: 'rejected', message: 'another window of this computer went ahead meanwhile' };
        break;
      }
      try {
        await this.update(name, wanted[name]);
        // Only a write that shows can be taken back: when another settings file hides this one, `was` is that file's value.
        if (this.globalValue(KEYS[name]) === wanted[name]) {
          done.push({ name, was });
        }
      } catch (e: any) {
        failure = { ok: false, kind: 'rejected', message: `could not save the setting: ${e?.message ?? e}` };
        break;
      }
    }
    if (!failure) {
      // VS Code reads the settings again before it says that they are written; a little patience all the same
      const until = Date.now() + READ_BACK_MS;
      let off = NAMES.find(n => this.globalValue(KEYS[n]) !== wanted[n]);
      while (off && Date.now() < until) {
        await sleep(50);
        off = NAMES.find(n => this.globalValue(KEYS[n]) !== wanted[n]);
      }
      if (off) {
        const key = `${SECTION}.${KEYS[off]}`;
        failure = { ok: false, kind: 'noEffect', key, message: `the setting was saved, but VS Code still reports the old value. Another settings file holds its own \`${key}\`: remove that line there.` };
      }
    }
    if (failure?.kind === 'rejected') {
      // back to where it was, as far as VS Code lets us
      for (const d of done.reverse()) {
        try {
          await this.update(d.name, typeof d.was === 'string' ? d.was : undefined);
        } catch {
          // the sync() that follows shows what the settings hold now
        }
      }
      this.saveState(s => {
        // not when another window noted something else meanwhile: that is its note
        if (s.seen && sameRaw(s.seen.raw, intended)) {
          s.seen = before.seen;
        }
      });
    } else if (failure) {
      // Written, but this window reads another value: a settings file that counts more here holds the same key. What was
      // written stays (it is what the user asked for, and what every other window reads now); this window says where to look.
      // It knows what it wrote: what it reads in its place is not a change that it was not handed (see `contradicted`).
      this.lastRead = named(intended);
    } else {
      // The one set is what this window wrote: this profile goes by it, and so does every profile that had the same before.
      // Its old values are dealt with by that: they were copied, or the user chose something else on top of them.
      // The note of the values is from this moment: they are written now, and on their way to the other windows.
      this.saveState(s => {
        if (s.seen && sameRaw(s.seen.raw, intended)) {
          s.seen.at = Date.now();
        }
      });
      this.join(tripleKey(own));
    }
    return failure ?? { ok: true };
  }

  // ---- a held window

  /** Says that this window is held, with the two ways out. `why`: what the user asked for and what has to wait for the choice. */
  async askHeld(why?: string): Promise<void> {
    const text = this.heldText;
    if (!text) {
      return;
    }
    const keep = 'Keep Using It';
    const follow = 'Use What the Settings Say';
    this.openHeld();
    const pick = await vscode.window.showWarningMessage(`SSH Config Manager: ${why ? `${why} ` : ''}${text}`, keep, follow);
    if (pick === keep) {
      const r = await this.keepRemembered();
      if (!r.ok) {
        await this.report(r);
      }
    } else if (pick === follow) {
      this.followSettings();
    }
  }

  /** The question of a held window is open: until the window is not held any more (see `take`), however its message ends. */
  private openHeld(): void {
    this.questions.set('held', { label: 'Config file and sync: keep what this window uses, or use what the settings say?', ask: () => void this.askHeld() });
  }

  /**
   * "Keep Using It": writes the values the window goes on with into the settings, for every window and profile of this computer.
   * Not what a connected window's profile had while the window does not find what was noted for this computer: such a
   * window may not be reading its profile's settings either (they would read as "nothing", and the write would take this
   * computer's settings away). It is told so.
   */
  keepRemembered(): Promise<SetResult> {
    return this.enqueue<SetResult>(async () => {
      if (!this.snapshot.held) {
        return { ok: true };
      }
      if (this.why === 'profile' && this.remote && this.aheadSince !== undefined) {
        return {
          ok: false, kind: 'rejected',
          message: `nothing was changed. This window does not find ${describe(this.base)} in its settings, which another window of this computer noted there, so it may not be reading the settings of its profile either: `
            + `what it shows (${describe(this.snapshot.raw)}) is not made the setting of every profile from here. Reload the window, or choose in a window that is not connected to a server.`,
        };
      }
      return this.write(this.snapshot.raw, 'set');
    });
  }

  /**
   * "Use What the Settings Say": the window goes by its settings as they read now.
   * For a profile that had something else that is its answer: the profile goes by the one set from now on.
   * For a window that did not find its settings, what it reads now is noted as what the settings say, so the other
   * windows that hold on to the same values are released too (the message says so). A window that never read what was
   * noted has VS Code read the settings again first: what it read until then may be from before another window's write,
   * and is not noted on its own strength. Scripts are not brought to the new place by themselves after that: a window
   * that was held asks first (scriptsController.ts).
   */
  followSettings(): void {
    if (!this.snapshot.held) {
      return;
    }
    if (this.why === 'profile' || this.aheadSince === undefined) {
      this.follow();
      return;
    }
    void this.enqueue(async () => {
      if (await this.refresh()) {
        this.follow();
      } else if (!this.disposed) {
        void vscode.window.showErrorMessage('SSH Config Manager: nothing was changed. VS Code could not read the settings again in this window (the log says why): save the settings file if it has unsaved changes, or reload the window.');
      }
    });
  }

  private follow(): void {
    const l = this.look();
    if (l.why === 'profile') {
      this.join(l.ownKey);
    } else if (l.held) {
      this.saveState(s => {
        s.seen = { raw: l.base, at: Date.now() };
      });
    }
    this.sync(false, 'follow');
  }

  /** Tells the user why a change of the settings did not happen. */
  async report(failure: SetFailure): Promise<void> {
    if (failure.kind === 'held') {
      await this.askHeld('Nothing was changed.');
      return;
    }
    if (failure.kind === 'rejected') {
      void vscode.window.showErrorMessage(`SSH Config Manager: ${failure.message}`);
      return;
    }
    const mine = 'Open Settings (JSON)';
    const theirs = 'Open Remote Settings (JSON)';
    const pick = await vscode.window.showWarningMessage(`SSH Config Manager: ${failure.message}`, ...(this.remote ? [mine, theirs] : [mine]));
    if (pick) {
      await vscode.commands.executeCommand(pick === mine ? 'workbench.action.openSettingsJson' : 'workbench.action.openRemoteSettingsFile');
    }
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.quietTimer);
    clearTimeout(this.heldTimer);
    clearTimeout(this.waitTimer);
    // What a window that is closed in the middle of its copy said is left to run out, and is not taken back here: the
    // setting it was writing may still land, and until then no other window may take "nothing set" for the one set.
    clearInterval(this.claimTimer);
    this.subs.forEach(s => s.dispose());
    this.questions.dispose();
    this.changed.dispose();
  }
}
