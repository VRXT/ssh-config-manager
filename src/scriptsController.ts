/**
 * Scripts on the vscode side: everything between the lists and pages on one end and the pure
 * modules (scriptsModel, scriptEngine, osProbe, catalog) on the other.
 *
 * It owns the scripts file (read when first needed, written atomically, re-read when another
 * computer changed it), what is known about each server's system (looked up with one read-only
 * login, only after the user did something that needs it), the terminals that were opened to a
 * host (and, in a Remote-SSH window, the terminals of the window itself, which are on its host),
 * and the run itself: which text fits the server, the answers for its {{marks}}, the dialog
 * that shows the command first, and the terminal that carries it out.
 *
 * It registers no commands and opens no pages: the wiring calls its public methods, and it says
 * through two events when the user asked for the editor or the Market.
 */
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  MergedCatalog, TaggedApp, TaggedCommand, appSupports, checkScript, commandScript, commandSupports, findApp, findCommand, flagLabel, flagWarnings,
  parseCatalogScriptId, recipeScript, recipeWarnings, recipesFor, runtimeInstallScript, whyNoRecipe, promptAssistant, promptLine, promptOfCommand,
} from './catalog';
import { CatalogService } from './catalogService';
import { parseEffective } from './doctor';
import { realDeps } from './doctorPanel';
import {
  MANUAL_SYSTEMS, OS_FRESH_MS, PROBE_MAX_OUTPUT, PROBE_TIMEOUT_JUMP_MS, PROBE_TIMEOUT_MS, ProbeFailure, RemoteOs, buildProbe, classifyProbeFailure,
  decodeOs, encodeOs, forgetOnConnect, hasEnd, newNonce, osLabel, parseProbe, probeArgs, probeEnv, probeFailureText, retryAfterConnect, retryAfterMs, targetKey,
  toOsInfo,
} from './osProbe';
import { readText } from './readFile';
import type { HostScripts } from './hostRows';
import { folderProblem } from './remote';
import {
  RUNTIME_KEY, SECRET_MASK, VARIANT_LABELS, appliesTo, checkValue, effectiveRunMode, fillPlaceholders, findPlaceholders, isSecretName, isUncheckedCopy,
  PACKED_NOTE, isPackedLine, lineProblem, localCommandLine, localLauncherFile, localShLine, markPrompt, needsConfirm, pickedByFamily, previewLines, resolveBody, runLine, sessionLine, sessionLineMax, shellAtPrompt,
  sshArgs, terminalProgram,
} from './scriptEngine';
import {
  FolderTree, RecentRun, SCRIPTS_FILE_NAME, ScriptsFileProblem, cleanScript, duplicateScript, emptyScriptsFile, exportScripts, firstLine, folderPaths, folderTree, groupScripts, importScripts, mergeScriptsFiles,
  holdsAnything, newScriptId, noteRun, offeredFirst, parseScriptsFile, plainLabel, recentScripts, removeScript, scriptRefusal, scriptsFilePath, serializeScriptsFile,
  upsertScript, validateScript,
} from './scriptsModel';
import {
  OS_DETECT_MODES, OsDetectMode, OsInfo, Placeholder, ROW_BUTTONS, Recipe, RowButtons, RunMode, SCRIPT_CLICKS, SCRIPT_CONFIRMS,
  SCRIPT_RUN_SETTINGS, Script, ScriptClick, ScriptConfirm, ScriptLocation, ScriptRunSetting, ScriptsFile, PromptAssistant,
} from './scriptTypes';
import { AUTO_PLACE_KEY, LOCATION_KEY, PlaceFacts, locationFor } from './scriptsPlace';
import { FAV_PREFIX, Host, connectName, option, parse, setHostAttrs } from './sshConfig';
import { LocalValues, changeLocalState, readLocalState } from './localSettings';
import { Store, collapseHome } from './store';
import type { Node } from './tree';
import { FoundBy, SSH_REMOTE, findWindowHost, parseSshAuthority, sshAuthorityIn, terminalShell, terminalSide } from './windowHost';

// ---------------------------------------------------------------- what the wiring hands in, and what it calls with

/** The few things this controller needs from the rest of the extension. */
export interface ScriptsDeps {
  /** a line for the "Show Log" channel */
  log(line: string): void;
  /** the row a command was run on, or a pick of the hosts when there is none */
  pickHost(node: Node | undefined): Promise<Host | undefined>;
  /** the host was connected to: for the home page's recent list */
  noteConnected(h: Host): void;
  /** a terminal was just brought to the front with the cursor in it, for a script the user ran or typed */
  terminalShown?(): void;
}

/** A script to run: the user's own by id or as an object, a catalog entry by the id the catalog helpers give it. */
export type ScriptRef = { script: Script } | { id: string };

/** `run` opens a terminal and runs it, `paste` types it into an open session without pressing Enter, `copy` puts the text on the clipboard. */
export type RunHow = 'run' | 'paste' | 'copy';

export interface RunOptions {
  /** the hosts to run on; when missing, the host of the active terminal, else a pick */
  hosts?: Host[];
  how?: RunHow;
  /** always ask which host, also when the active terminal belongs to one (the "Run on…" buttons) */
  ask?: boolean;
}

// ---------------------------------------------------------------- stored state

const RECENT_KEY = 'scripts.recent';
const ANSWERS_KEY = 'scripts.answers';
const SYSTEMS_KEY = 'scripts.systems';
const TERMINALS_KEY = 'scripts.terminals';

/** a scripts file larger than this is not ours */
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const POLL_MS = 3000;
/** a scripts file that could not be read, and scripts that could not be brought over, are tried again, but not more often than this */
const RETRY_MS = 1000;
/** an open question about scripts in another place is looked at again after 1 s and 3 s (another window may be bringing them over at that very moment), then this often */
const CARRY_LOOK_MS = 5000;
/** for the log, when a question about scripts in another place is not asked (again) because it has its answer */
const LEFT_BEFORE = '"Leave Them There" was the answer already, in another window or earlier in this one.';
const PREVIEW_LINES = 14;
/** cmd.exe, which a local Windows terminal may be, reads at most 8191 characters */
const WINDOWS_TYPED_MAX = 8000;
/** a terminal whose shell is still starting keeps at most 1023 characters of a typed line on a Mac: a longer one goes through a file */
const LOCAL_TYPED_MAX = 1000;
/** how long the folder of a line that was typed into a local terminal is kept, in case that terminal never ran it */
const LAUNCHER_KEEP_MS = 5 * 60 * 1000;
/** how long after Connect in Terminal ssh may still be starting: a session that is not there yet is not taken for one that ended */
const SESSION_GRACE_MS = 10 * 1000;
const MAX_PROBES = 2;
/** how long a list waits for the local ssh to say where a host points, before it opens with what is stored */
const TARGET_WAIT_MS = 1500;
const PREVIEW_SCHEME = 'sshm-script';

const EDIT = 'Edit';
const PASTE = 'Type into Terminal';
const COPY = 'Copy';
const ADD = 'Add to My Scripts';
const MARKET = 'Show in the Market';
const SET_SYSTEM = 'Set System…';
const DETECT_SYSTEM = 'Detect System';
const CONNECT = 'Connect in Terminal';
/** set by "Don't Show Again" on the note that explains a packed line */
const PACKED_NOTE_OFF_KEY = 'scripts.packedNote.off';

/** on every question that stands before typing: types the script and switches the setting `scripts.askBeforeTyping` off */
const DONT_ASK = "Don't Ask Again";

/** What is kept about a host on this computer only (the config file may be synced or public). */
interface HostState {
  /** the system, for a host whose entry cannot be written (it comes from an Include file) */
  os?: string;
  /** that value was chosen by hand */
  pin?: boolean;
  /** `root`, `sudo`, `doas`, `none` */
  priv?: string;
  /** when the system was last looked up */
  at?: number;
  /** which server that was: see `targetKey` */
  target?: string;
  fail?: { kind: ProbeFailure; at: number; target?: string };
}

/** How a lookup of a host's system is to go: see `detectSystem`. */
interface LookOptions {
  force?: boolean;
  quiet?: boolean;
  progress?: boolean;
  result?: 'message' | 'status';
}

/** A host whose system was set by hand and left that way, although the server said something else. */
interface KeptByHand {
  alias: string;
  set: OsInfo;
  found: OsInfo;
}

/** What `ssh -G` says about a host, as far as it matters here. */
interface Effective {
  port: string;
  remoteCommand: boolean;
  /** reached through a jump host or a proxy command: slower, so it gets more time */
  proxy: boolean;
  proxyCommand: boolean;
  key: string;
}

interface ProbeOutcome {
  found?: RemoteOs;
  fail?: ProbeFailure;
  /** a problem that is not one of the usual failures, in plain words */
  error?: string;
}

/** What is going to run, before a host is known. */
type Target =
  | { kind: 'own'; script: Script; /** not what the scripts file holds (a draft): always shown before it runs */ unsaved: boolean }
  | { kind: 'command'; script: Script; cmd: TaggedCommand }
  | { kind: 'app'; app: TaggedApp; action: 'install' | 'uninstall' | 'check'; variantId?: string };

/** What is going to run on one host: the exact text, and what the dialog says about it. */
interface Plan {
  host?: Host;
  /** the name ssh is given; '' for a terminal that is not known to belong to a host */
  alias: string;
  os?: OsInfo;
  script: Script;
  /** the variant key the text came from */
  key: string;
  text: string;
  /** the same text to show: the answer to a mark that is named like a secret is not readable in it */
  shown: string;
  mode: RunMode;
  recipe?: Recipe;
  fromCatalog: boolean;
  official: boolean;
  /** installs or removes an app: asked for every time */
  isRecipe: boolean;
  unsaved: boolean;
  /** `Built in`, or the name of the user's catalog */
  origin?: string;
  warnings: string[];
  /** what is done with an app of the Market: the dialog asks about that, and its button says it */
  app?: { name: string; action: 'install' | 'uninstall' | 'check' };
  /** for "Check if Installed": the short command the catalog gives, which the dialog shows in place of the program around it */
  check?: string;
}

/** What was already answered during one run, so several hosts do not ask the same thing again. */
interface Asked {
  answers: Map<string, string>;
  variant?: string;
  /** the user pressed Esc at a question: the whole run is off, also for the hosts that were not asked yet */
  cancelled?: boolean;
}

interface Row<T> extends vscode.QuickPickItem {
  value?: T;
}

type Picked<T> = { value: T; button?: string } | 'back' | undefined;

type MenuAction =
  | { do: 'script'; id: string }
  | { do: 'all' }
  | { do: 'install' }
  | { do: 'commands' }
  | { do: 'market' }
  | { do: 'new' }
  | { do: 'detect' };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const button = (icon: string, tooltip: string): vscode.QuickInputButton => ({ iconPath: new vscode.ThemeIcon(icon), tooltip });
const separator = <T>(label = ''): Row<T> => ({ label, kind: vscode.QuickPickItemKind.Separator });
/** Text that someone else wrote (a catalog) for a row of a list: an icon mark in it is shown as it is written, not drawn. */
const plain = plainLabel;

/** The family of this computer's system by Node's name for it, where a terminal's shell can be asked about with `ps`. */
const OWN_FAMILY: Readonly<Record<string, OsInfo['family'] | undefined>> = {
  darwin: 'macos', linux: 'linux', freebsd: 'freebsd', openbsd: 'openbsd', netbsd: 'netbsd',
};

/**
 * Whether an `ssh` to `alias` runs under the process `pid`, going by a list of every process as
 * `pid parent command line`, one a line: the output of `ps -A -o pid=,ppid=,args=`, or what
 * PowerShell gives on Windows (see `processList`). It tells a terminal that is still a session on
 * a host from one where ssh has ended and a shell on this computer is left. Any process below
 * `pid` counts (a shell may start ssh through a wrapper), but only an ssh that was given this
 * host's name: after `exit`, the user may have connected the same terminal to another server by
 * hand. Undefined when nothing can be said: the list does not have `pid`, or the terminal runs
 * tmux, screen, WSL or the like.
 */
export function sshRunsUnder(ps: string, pid: number, alias: string): boolean | undefined {
  const children = new Map<number, number[]>();
  const args = new Map<number, string>();
  for (const line of ps.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)(?:\s+(.*))?$/.exec(line);
    if (m) {
      const id = Number(m[1]);
      const parent = Number(m[2]);
      args.set(id, m[3] ?? '');
      children.set(parent, [...(children.get(parent) ?? []), id]);
    }
  }
  if (!args.has(pid)) {
    return undefined;
  }
  const todo = [pid];
  const seen = new Set<number>();
  let elsewhere = false;
  while (todo.length) {
    const id = todo.pop() as number;
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const { program, rest } = commandWords(args.get(id) ?? '');
    if (/^(.*[\\/])?ssh(\.exe)?$/i.test(program) && rest.includes(alias)) {
      return true;
    }
    // tmux, screen and the like run what is typed under a process of their own, outside this terminal's, and WSL runs it
    // where this computer's list of processes does not reach: ssh may well run there
    elsewhere ||= /^(.*[\\/])?(tmux|screen|zellij|byobu|abduco|dtach|wsl|wslhost)(\.exe)?:?$/i.test(program);
    todo.push(...(children.get(id) ?? []));
  }
  return elsewhere ? undefined : false;
}

/** The program a command line starts, and the words after it. Windows gives the program in quotes when its path has a space. */
function commandWords(line: string): { program: string; rest: string[] } {
  const text = line.trim();
  const quoted = /^"([^"]*)"\s*(.*)$/.exec(text);
  const program = quoted ? quoted[1] : (text.split(/\s+/, 1)[0] ?? '');
  const after = quoted ? quoted[2] : text.slice(program.length);
  return { program, rest: after.split(/\s+/).filter(Boolean).map(w => w.replace(/^"(.*)"$/, '$1')) };
}

/** A path with its links resolved; for a file that does not exist yet, its folder's links. */
function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
    } catch {
      return file;
    }
  }
}

/** Changes when the file does: its time and size, '' when there is none. */
function fileSig(file: string): string {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return '';
  }
}

/** `Ubuntu 24.04 · apt` */
function systemText(o: OsInfo): string {
  return [osLabel(o), o.pm === 'unknown' ? '' : o.pm].filter(Boolean).join(' · ');
}

/** The question about the scripts of another place: the two places, and what both held when this window last read them (as `leftKey`). */
interface CarryQuestion {
  from: string;
  to: string;
  left?: string;
}

/** Owns the scripts file, the detected systems, the host terminals and the running of scripts. */
export class ScriptsController implements vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  /** the scripts, the problem with their file, or the place they are read from changed */
  readonly onDidChange = this.changed.event;
  private readonly targetChanged = new vscode.EventEmitter<void>();
  /** the active terminal is another one, or it closed: `target()` may give something else now */
  readonly onDidChangeTarget = this.targetChanged.event;
  private readonly systemsChanged = new vscode.EventEmitter<void>();
  /** a system was detected, set by hand or forgotten */
  readonly onDidChangeSystems = this.systemsChanged.event;
  private readonly requestEdit = new vscode.EventEmitter<{ id?: string; create?: Partial<Script> }>();
  /** the user asked to edit a script (`id`) or to write a new one (`create`): open the Scripts page */
  readonly onDidRequestEdit = this.requestEdit.event;
  private readonly recentChanged = new vscode.EventEmitter<void>();
  /** a script ran: what a host's list offers under "recent" is not the same any more */
  readonly onDidChangeRecent = this.recentChanged.event;
  private readonly requestMarket = new vscode.EventEmitter<{ host?: string; app?: string }>();
  /** the user asked for the Market page, aimed at a host and perhaps an app */
  readonly onDidRequestMarket = this.requestMarket.event;
  private readonly subs: vscode.Disposable[] = [];

  // the scripts file
  private file: ScriptsFile = emptyScriptsFile();
  /** where `file` was read from; undefined until the first read */
  private loadedFrom: string | undefined;
  private sig = '';
  private damage: { text: string; kind: ScriptsFileProblem | 'unreadable' } | undefined;
  /** the damaged file (by its time and size) the user agreed to replace */
  private replaceOk: string | undefined;
  private watchers = 0;
  private poll: NodeJS.Timeout | undefined;
  /** when the file was last read */
  private readAt = 0;
  /** the problem that was last written to the log, so a file that stays unreadable is not logged every few seconds */
  private problemLogged = '';
  /** the place whose scripts could not be brought over yet (see `carryOver`), when that was last tried, and whether the user is to be asked first */
  private carryFrom: string | undefined;
  private carryAt = 0;
  private carryAsk = false;
  /** the move the user was told about, and the reason that was last written to the log: each is said once */
  private carryTold: string | undefined;
  private carryLogged = '';
  /** the question whether to merge the scripts of the place before into the ones of the new place, while it is open (see `carryOver`) */
  private carryQuestion: CarryQuestion | undefined;
  /** the question that this window closed by itself, because there was nothing left to ask (see `lookAtCarry`): a button of its message may still be pressed */
  private carryClosed: CarryQuestion | undefined;
  /** what `carryOver` found the two files to hold when it last said that the user is to be asked (as `leftKey`) */
  private carryKey: string | undefined;
  /** looks at the open question again from time to time; what the two places and the note of the other windows were at the last look, and what it found */
  private carryTimer: ReturnType<typeof setTimeout> | undefined;
  private carryLooked = '';
  private carryFound: 'open' | 'unknown' = 'open';
  /** the file of the place before was not there at the last look: logged once each time it goes away */
  private carryAway = false;
  /** scripts files by the path their folder has in the settings, where that is another spelling of the same folder (see `named`) */
  private readonly asSet = new Map<string, string>();
  /** the moves that were asked about in this session, and the one the user said yes to */
  private readonly carryAsked = new Set<string>();
  /** the moves whose question the log of this window has a line about: one line per question, shown here or not */
  private readonly carrySaid = new Set<string>();
  private mergeOk: string | undefined;
  /** the window was not sure of its settings when the place of the file was last looked at: `from` is the place before it, when that is another one */
  private heldBack: { from?: string } | undefined;
  /** the place the scripts were last read from while the window was sure of its settings */
  private sureAt: string | undefined;
  /** the change of the settings that is being followed at this moment: what made it, and where the scripts were before it when they were not read yet */
  private move: { cause?: 'set' | 'follow'; from?: string } | undefined;

  // systems
  private readonly exec = realDeps().exec;
  private readonly effectiveCache = new Map<string, Promise<Effective>>();
  /** which server each host points at (see `targetKey`), as far as ssh was asked since the config last changed */
  private readonly targets = new Map<string, string>();
  /** hosts the user was told about: their stored system belongs to another server */
  private readonly movedTold = new Set<string>();
  private readonly probing = new Map<string, Promise<ProbeOutcome>>();
  private probes = 0;
  private readonly waiting: (() => void)[] = [];
  private lastText: string;

  // terminals
  private readonly terminals = new Map<vscode.Terminal, string>();
  /** when a terminal was last opened to a host from here: a lookup that fails on the server's key soon after is tried again (see `lookUp`) */
  private readonly connectedAt = new Map<string, number>();
  /** when a terminal was noted as a session: ssh may still be starting in it for a moment */
  private readonly notedAt = new WeakMap<vscode.Terminal, number>();
  /** terminals whose program is ssh itself (a script's own terminal): they close when ssh ends */
  private readonly sshItself = new WeakSet<vscode.Terminal>();
  /** terminals that were opened on this computer from a remote window (see `noteLocalTerminal`) */
  private readonly localOnes = new WeakSet<vscode.Terminal>();
  /** the remote authority of this window, once something told it (see `windowAuthority`) */
  private authority: string | undefined;
  /** VS Code itself was asked for the authority: it is asked once, and refuses most extensions */
  private authorityAsked = false;
  /** the host of this window, and how it was found, as worked out for the authority and the config as they were then */
  private windowHostFor: { authority: string; name: string | undefined; by: FoundBy | undefined } | undefined;
  /** the catalog as it was read without the network for a host's list (see `showHostMenu`): used until the catalogs were read in full */
  private localCatalog: MergedCatalog | undefined;
  /** folders with a line for a local terminal (see `typedLine`), and the timer that removes each */
  private readonly launchers = new Map<string, NodeJS.Timeout>();

  // running
  /** what was shown (or run without asking) on a host in this session */
  private readonly seen = new Set<string>();
  /** the note about a packed line was shown in this session of the editor */
  private packedTold = false;
  /** what a dialog really put in front of the user on a host in this session: a line that cannot be read in the terminal is typed without asking only then */
  private readonly shown = new Set<string>();
  private readonly previews = new Map<string, string>();
  private previewCount = 0;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: Store,
    private readonly catalog: CatalogService,
    private readonly deps: ScriptsDeps,
  ) {
    this.lastText = store.text;
    this.subs.push(
      store.onDidChange(() => {
        // the store also announces reloads that changed nothing
        if (store.text !== this.lastText) {
          this.lastText = store.text;
          this.effectiveCache.clear();
          this.targets.clear();
          this.movedTold.clear();
        }
        // the host of this window may be in the config now, or gone from it
        this.windowHostFor = undefined;
        if (vscode.env.remoteName === SSH_REMOTE) {
          this.targetChanged.fire();
        }
      }),
      // the scripts file follows the config file and the sync setup
      store.settings.onDidChange(e => {
        if (!store.settings.settled) {
          // what the window read while it was sure is no witness of a move any more: when it is sure again, it asks (see `refresh`)
          this.sureAt = undefined;
        }
        const loaded = this.loadedFrom !== undefined;
        // Scripts that were never read in this window are read now when the window itself moved them (the user chose another
        // config file or set sync up here): that is the moment at which they are known to belong to the place before.
        if (!loaded && e.cause !== 'set') {
          return;
        }
        this.move = { cause: e.cause, from: loaded ? undefined : this.placeOf(e.before) };
        try {
          this.refresh();
        } finally {
          this.move = undefined;
        }
      }),
      vscode.window.onDidCloseTerminal(t => {
        const was = this.terminals.delete(t);
        if (was) {
          void this.forget(t);
        }
        this.targetChanged.fire();
      }),
      vscode.window.onDidChangeActiveTerminal(() => {
        this.targetChanged.fire();
        // a session that ended while the terminal was in the background is found out here, so the Scripts list does not go on naming its host
        this.checkActive();
      }),
      // and one that ended while the terminal stayed in front: when the user comes back to the window
      vscode.window.onDidChangeWindowState(state => {
        if (state.focused) {
          this.checkActive();
          // a question about scripts in another place may have been answered in the window the user comes from
          const found = this.lookAtCarry();
          const q = this.carryQuestion;
          if (q && found === 'open') {
            // And one that this window never showed is shown now: when it came up the user was in another window, or in
            // another program, so that no window showed it. (`askCarry` shows it once per window.)
            this.askCarry(q.from, q.to, this.holdsScripts());
          }
        }
      }),
      vscode.window.onDidOpenTerminal(t => {
        void this.adopt(t);
        this.learnWindow();
      }),
      vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, { provideTextDocumentContent: uri => this.previews.get(uri.path) ?? '' }),
    );
    // A Remote-SSH window with no folder says where it is connected once a file of the server is open, or a terminal in
    // one of its folders: the line above the Scripts list is drawn again then. And what is in front in a terminal
    // (a shell, or a program that was started in it) can change what the active terminal is taken for.
    const listen = (event: ((fn: () => void) => vscode.Disposable) | undefined, fn: () => void) => {
      try {
        if (typeof event === 'function') {
          this.subs.push(event(fn));
        }
      } catch {
        // an editor built on VS Code that lacks one of these
      }
    };
    listen(vscode.workspace.onDidOpenTextDocument, () => this.learnWindow());
    listen(vscode.workspace.onDidChangeWorkspaceFolders, () => this.learnWindow());
    listen(vscode.window.tabGroups?.onDidChangeTabs, () => this.learnWindow());
    listen(vscode.window.onDidChangeTerminalState, () => {
      if (vscode.env.remoteName === SSH_REMOTE) {
        this.targetChanged.fire();
      }
    });
    // terminals that were here before a Reload Window keep their host
    void this.restore();
  }

  /** In a Remote-SSH window that has not said yet where it is connected: looks again, and has the target drawn again once it says so. */
  private learnWindow(): void {
    if (vscode.env.remoteName === SSH_REMOTE && !this.authority && this.windowAuthority()) {
      this.targetChanged.fire();
    }
  }

  // ================================================================ settings

  private get cfg(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('sshManager');
  }

  /** a setting that is one of a fixed list; anything else (also "not contributed yet") is the first of the list */
  private choice<T extends string>(key: string, allowed: readonly T[]): T {
    const v = this.cfg.get<unknown>(key);
    return (allowed as readonly unknown[]).includes(v) ? (v as T) : allowed[0];
  }

  /**
   * What is known about the place of the Scripts list: the setting `scripts.location` as the user settings have it (not
   * its default), and what this computer recorded about putting the list somewhere. See scriptsPlace.ts.
   */
  placeFacts(): PlaceFacts {
    const state = this.context.globalState;
    return {
      // The user settings only. The place of a view is one for the whole profile, so the setting is one that cannot be
      // set for a workspace (package.json: scope "application"); what a workspace file says about it is never read.
      setting: this.cfg.inspect<unknown>('scripts.location')?.globalValue,
      record: state.get<unknown>(AUTO_PLACE_KEY),
      applied: state.get<unknown>(LOCATION_KEY),
    };
  }

  /** Where the Scripts list sits: the place the user set, else next to the terminal (or its own tab, where it was left there on purpose). */
  location(): ScriptLocation {
    return locationFor(this.placeFacts());
  }

  /** setting `scripts.click`: what a click on a script in the Scripts list does */
  clickAction(): ScriptClick {
    return this.choice('scripts.click', SCRIPT_CLICKS);
  }

  /** setting `scripts.run`: each script decides, or always one way */
  runSetting(): ScriptRunSetting {
    return this.choice('scripts.run', SCRIPT_RUN_SETTINGS);
  }

  /** setting `scripts.confirm`: when the command is shown first */
  confirmSetting(): ScriptConfirm {
    return this.choice('scripts.confirm', SCRIPT_CONFIRMS);
  }

  /**
   * setting `scripts.askBeforeTyping`: whether a question may stand before a script is typed into a terminal. Only `false`
   * switches it off. It is about typing alone, which never presses Enter: nothing that runs a script reads it.
   */
  askBeforeTyping(): boolean {
    return this.cfg.get<unknown>('scripts.askBeforeTyping') !== false;
  }

  /** setting `scripts.rowButton`: which buttons a host row shows */
  rowButtons(): RowButtons {
    return this.choice('scripts.rowButton', ROW_BUTTONS);
  }

  /** setting `scripts.recent`: how many recently run scripts the host's list shows (0 to 10, 3 when not set) */
  recentCount(): number {
    const v = this.cfg.get<unknown>('scripts.recent');
    const n = typeof v === 'number' ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : NaN;
    return Number.isInteger(n) && n >= 0 && n <= 10 ? n : 3;
  }

  /** setting `scripts.detectSystem`: look the system up when needed, only from Detect System, or never */
  detectMode(): OsDetectMode {
    return this.choice('scripts.detectSystem', OS_DETECT_MODES);
  }

  // ================================================================ (1) the scripts file

  /** Where the scripts file is (or will be): next to the real config file, or next to the shared file when sync copies. */
  filePath(): string {
    return this.placeOf(this.store.settings.values);
  }

  private placeOf(v: LocalValues): string {
    const place = scriptsFilePath(realPath(v.configFile), v.syncMode, v.syncFile);
    // The folder with its links resolved. The settings may name the same folder by another path: that is the one the user knows.
    for (const named of [v.configFile, v.syncFile]) {
      const written = named && path.join(path.dirname(named), SCRIPTS_FILE_NAME);
      if (written && written !== place && realPath(written) === place) {
        this.asSet.set(place, written);
      }
    }
    return place;
  }

  /** A scripts file as the messages and the log name it: by the path its folder has in the settings, with ~ for the home folder. */
  private named(file: string): string {
    return collapseHome(this.asSet.get(file) ?? file);
  }

  /**
   * Where the scripts file was when a window last read it. Kept in the extension's storage folder, which all windows and
   * profiles of this computer share, like the settings the place follows (localSettings.ts).
   */
  private placeRemembered(): string | undefined {
    return readLocalState(this.context.globalStorageUri.fsPath).scriptsPlace;
  }

  /** `left`: the user said to leave the scripts of the place before where they are (see `leftKey`). Any other note of a place ends that answer. */
  private rememberPlace(place: string, left?: string): void {
    try {
      changeLocalState(this.context.globalStorageUri.fsPath, s => {
        s.scriptsPlace = place;
        if (left) {
          s.scriptsLeft = left;
        } else {
          delete s.scriptsLeft;
        }
      });
    } catch (e: any) {
      this.deps.log(`Scripts: could not note where the scripts file is: ${e?.message ?? e}`);
    }
  }

  /** The user's scripts. The first call reads the file. */
  scripts(): Script[] {
    this.ensure();
    return this.file.scripts;
  }

  /** Every folder there is, also the empty ones, by its whole path (`Network/DNS`), in the order a list shows them. */
  folders(): string[] {
    this.ensure();
    return folderPaths(this.file);
  }

  /** The scripts in their folders, the folders inside each other, as the Scripts list draws them. */
  folderTree(): FolderTree {
    this.ensure();
    return folderTree(this.file);
  }

  /**
   * One change to the folders: made on the file as it is on disk now, and written. `edit` gives the
   * new file, or the file it got when there is nothing to do. Returns why it could not be saved.
   */
  editFolders(edit: (file: ScriptsFile, now: number) => ScriptsFile): Promise<string | undefined> {
    return this.change(edit);
  }

  /** One of the user's own scripts. */
  get(id: string): Script | undefined {
    return this.scripts().find(s => s.id === id);
  }

  /** What is wrong with the scripts file, in a sentence; undefined when it is fine. */
  problem(): string | undefined {
    this.ensure();
    return this.damage?.text;
  }

  /**
   * Keeps the list up to date with the file while something shows it: the file is looked at every
   * three seconds (polling, because fs.watch is unreliable in cloud-synced folders). Dispose the
   * result when the list is hidden; the looking stops when nothing holds one any more.
   */
  watch(): vscode.Disposable {
    this.watchers++;
    if (!this.poll) {
      this.poll = setInterval(() => {
        try {
          this.refresh();
        } catch (e: any) {
          this.deps.log(`Scripts: could not look at the scripts file: ${e?.message ?? e}`);
        }
      }, POLL_MS);
      this.poll.unref?.();
    }
    // a list that names the host of the active terminal is about to be drawn: that session may have ended meanwhile
    this.checkActive();
    if (this.loadedFrom !== undefined) {
      // shown again after a while: what is drawn now must not be three seconds behind the file
      try {
        this.refresh();
      } catch (e: any) {
        this.deps.log(`Scripts: could not look at the scripts file: ${e?.message ?? e}`);
      }
    }
    let done = false;
    return new vscode.Disposable(() => {
      if (done) {
        return;
      }
      done = true;
      this.watchers--;
      if (this.watchers <= 0 && this.poll) {
        clearInterval(this.poll);
        this.poll = undefined;
      }
    });
  }

  /**
   * Makes sure `file` is what is on disk now. While a list or a page is on screen the poll does
   * that. A quick pick, a keyboard shortcut or a run holds no watch, so the file is looked at here
   * (its time and size) whenever nothing is polling: another window, or another computer through
   * a synced folder, may have changed or deleted a script since it was read.
   */
  private ensure(): void {
    if (this.loadedFrom === undefined) {
      this.refresh();
    } else if (!this.poll) {
      try {
        this.refresh();
      } catch (e: any) {
        this.deps.log(`Scripts: could not look at the scripts file: ${e?.message ?? e}`);
      }
    }
  }

  /**
   * Reads the file again when it changed on disk or lives somewhere else now. A file that could
   * not be read is read again although nothing about it changed: a download that finished or a
   * permission that was given back leaves its time and size as they were. `now` (a save is
   * waiting) does that at once; otherwise it is tried about once a second at most.
   */
  private refresh(o: { now?: boolean } = {}): void {
    const file = this.filePath();
    const first = this.loadedFrom === undefined;
    const now = Date.now();
    const unread = !first && file === this.loadedFrom && this.damage?.kind === 'unreadable';
    // A window that is not sure of its settings (localSettings.ts: it is held, it still goes by old values that are not
    // copied yet, or it may be misreading) reads the scripts, and nothing more.
    const unsure = !this.store.settings.settled;
    const again = (unread && (o.now === true || now - this.readAt >= RETRY_MS)) || (this.carryFrom !== undefined && now - this.carryAt >= RETRY_MS)
      || (this.heldBack !== undefined && !unsure);
    if (!first && file === this.loadedFrom && fileSig(file) === this.sig && !again) {
      return;
    }
    const before = serializeScriptsFile(this.file) + (this.damage?.text ?? '');
    // another place, also when it holds the very same list: what names the place on screen ("Kept in …") is drawn again
    const elsewhere = !first && file !== this.loadedFrom;
    const stored = this.placeRemembered();
    const previous = this.loadedFrom ?? stored;
    // the place the scripts were in before a move this window watched
    const moved = first ? this.move?.from : this.loadedFrom;
    const cause = this.move?.cause;
    // a file that keeps failing is asked once per try, not five times: this runs every few seconds
    this.read(file, unread ? 1 : undefined);
    this.loadedFrom = file;
    // the scripts of the place before this one come along, and so do those of a place they could not be brought from yet
    const pending = this.carryFrom;
    const pendingAsk = this.carryAsk;
    const from = [...new Set([pending, this.heldBack?.from, previous, moved])].filter((p): p is string => !!p && p !== file);
    this.carryFrom = undefined;
    this.carryAt = now;
    if (this.carryQuestion && this.carryQuestion.to !== file) {
      // the place changed again: the question was about another one
      this.openCarry(undefined);
    }
    if (this.carryClosed && this.carryClosed.to !== file) {
      this.carryClosed = undefined;
    }
    if (unsure) {
      // The place this window reads from may be a guess: nothing is brought over and no place is noted until it is sure.
      if (from.length && !this.heldBack?.from) {
        this.deps.log(`Scripts: nothing is brought over while ${this.unsureWhy()}.`);
      }
      this.heldBack = { from: from[0] };
      this.sureAt = undefined;
    } else {
      this.heldBack = undefined;
      for (const place of from) {
        // Scripts come along by themselves only for a move this window watched: it made the change itself, or it read them
        // from that place while it was sure of its settings and has been sure ever since, and the settings changed.
        // Everything else is a note that another window left (it may have gone by other settings), or the place of a
        // window that was not sure in between (held, then released or told "Use What the Settings Say"): then the user
        // is asked, also when the new place has no scripts.
        const watched = place === moved && (cause === 'set' || place === this.sureAt);
        const ask = place === pending ? pendingAsk : !watched;
        // an old file that keeps failing is asked once per try, like the new one: this runs every few seconds
        const done = this.carryOver(place, file, place === pending, ask);
        if (done === 'ask') {
          if (!this.carryQuestion) {
            this.openCarry({ from: place, to: file, left: this.carryKey });
          }
        } else if (!done && this.carryFrom === undefined) {
          this.carryFrom = place;
          this.carryAsk = ask;
        }
      }
      if (this.carryQuestion && !from.length) {
        // the file changed while the question is open: another window may have brought the scripts over
        this.lookAtCarry();
      }
      // While scripts are still waiting to be brought over, the old place stays the one remembered: a restart tries again.
      // The same while the user was asked and has not answered: then nothing is noted here at all, because the answer
      // may be given in another window, and that window notes it.
      const remembered = this.carryFrom ?? file;
      if (!this.carryQuestion && stored !== remembered) {
        this.rememberPlace(remembered);
      }
      this.sureAt = file;
    }
    if (elsewhere || (!first && before !== serializeScriptsFile(this.file) + (this.damage?.text ?? ''))) {
      this.changed.fire();
    }
  }

  /** Why this window is not sure of its settings (localSettings.ts), for the log: "nothing is … while …". */
  private unsureWhy(): string {
    const why = this.store.settings.heldWhy;
    return why === 'profile' ? 'this window keeps the config file and sync setup its profile had, until the question about them is answered'
      : why === 'misread' ? 'this window does not find its settings'
      : 'this window is not sure yet what the settings of this computer say';
  }

  /** Reads one scripts file. It never throws: what could not be read is said in `damage`. */
  private parseFile(file: string, tries?: number): { file: ScriptsFile; sig: string; damage?: { text: string; kind: ScriptsFileProblem | 'unreadable' } } {
    const sig = fileSig(file);
    if (!sig) {
      return { file: emptyScriptsFile(), sig };
    }
    try {
      if (fs.statSync(file).size > MAX_FILE_BYTES) {
        return { file: emptyScriptsFile(), sig, damage: { text: 'The scripts file is far too large to be a scripts file, so it was not read.', kind: 'unreadable' } };
      }
      const r = parseScriptsFile(readText(file, tries === undefined ? {} : { tries }));
      return { file: r.file, sig, damage: r.problem ? { text: r.problem, kind: r.kind ?? 'damaged' } : undefined };
    } catch (e: any) {
      if (e?.code === 'ENOENT') {
        return { file: emptyScriptsFile(), sig: '' };
      }
      return { file: emptyScriptsFile(), sig, damage: { text: `The scripts file could not be read (${e?.message ?? e}).`, kind: 'unreadable' } };
    }
  }

  private read(file: string, tries?: number): void {
    const r = this.parseFile(file, tries);
    this.file = r.file;
    this.sig = r.sig;
    this.damage = r.damage;
    this.readAt = Date.now();
    const problem = r.damage ? `${this.named(file)}: ${r.damage.text}` : '';
    if (problem && problem !== this.problemLogged) {
      this.deps.log(`Scripts: ${problem}`);
    }
    this.problemLogged = problem;
  }

  /**
   * The scripts file lives somewhere else than last time (sync was set up, or another config file
   * was chosen): the scripts of the old place come along. A new place with no scripts gets them
   * without a question, unless `ask` says that this window did not watch the move (see `refresh`).
   * When both places have scripts, the user is always asked first (`'ask'`); on a yes the two are
   * merged script by script. The old file is left where it is. Nobody is asked a second time about
   * two files of which "Leave Them There" was said, in this window or another one (see `leftKey`).
   *
   * False when that could not be done now: the old file cannot be read at the moment, the new one
   * cannot be read or is damaged (it is never written over without asking), or the write failed.
   * `refresh` then tries again (`retry`), and the user is told once where the scripts are meanwhile.
   */
  private carryOver(from: string, to: string, retry = false, ask = false): boolean | 'ask' {
    const old = this.parseFile(from, retry ? 1 : undefined);
    if (old.damage?.kind === 'unreadable') {
      return this.carryLater(from, to, 'the old file could not be read');
    }
    if (old.damage && old.damage.kind !== 'skipped') {
      // damaged, or written by a newer version: nothing in it can be brought over, now or later
      this.deps.log(`Scripts: the scripts of ${this.named(from)} were not brought over to ${this.named(to)}. ${old.damage.text}`);
      if (this.carryTold !== `${from}\n${to}`) {
        this.carryTold = `${from}\n${to}`;
        void vscode.window.showWarningMessage(`The scripts in ${this.named(from)} were not brought over to ${this.named(to)}. ${old.damage.text} That file is left where it is.`);
      }
      return true;
    }
    if (!holdsAnything(old.file)) {
      return true;
    }
    if (this.damage) {
      const state = this.damage.kind === 'unreadable' ? 'could not be read'
        : this.damage.kind === 'newer' ? 'was written by a newer version of this extension'
        : 'has to be repaired first';
      return this.carryLater(from, to, `the scripts file in the new place ${state}`);
    }
    const merged = this.carried(old.file);
    if (merged) {
      // Two lists are made into one only when the user says so: a merge adds scripts to the new place and can take
      // scripts away from it (what was deleted in the old place stays deleted), and it is not undone by moving back.
      const both = this.holdsScripts();
      if ((both || ask) && this.mergeOk !== `${from}\n${to}`) {
        const key = this.leftKey(from, to, old.file);
        if (this.placeLeft() === key) {
          // the user was asked before, about the two files as they are now
          this.deps.log(`Scripts: the scripts of ${this.named(from)} stay there: ${LEFT_BEFORE}`);
          return true;
        }
        this.carryKey = key;
        this.askCarry(from, to, both);
        return 'ask';
      }
      try {
        this.write(merged);
      } catch (e: any) {
        return this.carryLater(from, to, `the file in the new place could not be written (${e?.message ?? e})`);
      }
      // an old file with entries that could not be read gives the ones that could: it stays where it is, so nothing is lost
      this.deps.log(`Scripts: the scripts of ${this.named(from)} were brought over to ${this.named(to)}.${old.damage ? ` ${old.damage.text}` : ''}`);
    }
    if (this.carryTold === `${from}\n${to}`) {
      // the user was told that they were missing: say that they are here now
      this.carryTold = undefined;
      vscode.window.setStatusBarMessage(`Your scripts were brought over to ${this.named(to)}.`, 5000);
    }
    return true;
  }

  /** What the list of this window (`file`, as it was just read) becomes when the scripts of the place before are brought into it; undefined when it holds all of them already. */
  private carried(old: ScriptsFile): ScriptsFile | undefined {
    const merged = this.sig ? mergeScriptsFiles(old, this.file, Date.now()) : old;
    return serializeScriptsFile(merged) !== serializeScriptsFile(this.file) ? merged : undefined;
  }

  /** The place this window reads from has scripts of its own (or a note of deleted ones). */
  private holdsScripts(): boolean {
    return !!this.sig && holdsAnything(this.file);
  }

  /**
   * "Leave Them There" as the windows note it for each other: the two places, and what both hold (`old`, and the list of
   * this window as it was just read). The answer goes for the files the user was asked about; when one of them is another
   * one later, a window that still has the question asks.
   */
  private leftKey(from: string, to: string, old: ScriptsFile): string {
    const held = crypto.createHash('sha256').update(`${serializeScriptsFile(old)}\n${serializeScriptsFile(this.file)}`).digest('hex').slice(0, 16);
    return `${from}\n${to}\n${held}`;
  }

  private placeLeft(): string | undefined {
    return readLocalState(this.context.globalStorageUri.fsPath).scriptsLeft;
  }

  /**
   * Asks whether to bring the scripts of the place before over, once per move and session while the question has no
   * answer (one that comes up after an answer, or after it was over by itself, is a new question).
   * A restart asks again while there is no answer. `both`: the new place holds scripts too, so the two would be merged.
   */
  private askCarry(from: string, to: string, both: boolean): void {
    const key = `${from}\n${to}`;
    if (this.carryAsked.has(key)) {
      return;
    }
    // The log of every window that has the question says so, once per question: also the log of a window that does not show it.
    if (!this.carrySaid.has(key)) {
      this.carrySaid.add(key);
      this.deps.log(both
        ? `Scripts: ${this.named(to)} and the place before it, ${this.named(from)}, both hold scripts. They are not merged without asking.`
        : `Scripts: ${this.named(from)}, where scripts were read from before, holds scripts. This window did not see them move to ${this.named(to)}: they are not brought over without asking.`);
    }
    // Of several windows only the one the user is in asks. For the others the question stays open (the sign in the status
    // bar shows it there, see `openCarry`) until it is answered in one of them; a window the user comes to while it is
    // still open shows it then.
    if (vscode.window.state?.focused === false) {
      return;
    }
    this.carryAsked.add(key);
    this.showCarry(from, to, both);
  }

  private showCarry(from: string, to: string, both: boolean): void {
    const merge = both ? 'Merge Them' : 'Bring Them Over';
    const leave = 'Leave Them There';
    this.tell(
      vscode.window.showInformationMessage(
        both
          ? `Your scripts are now read from ${this.named(to)}. The place they were read from before, ${this.named(from)}, has scripts too. Merge them into ${this.named(to)}? The old file is left where it is.`
          : `Your scripts are now read from ${this.named(to)}, which has none. The place scripts were read from before, ${this.named(from)}, has some. Bring them over to ${this.named(to)}? The old file is left where it is.`,
        merge, leave,
      ),
      pick => this.carryAnswer(from, to, pick === merge ? 'merge' : pick === leave ? 'leave' : undefined),
    );
  }

  /**
   * Opens the question about the scripts of another place, or closes it. While it is open the status bar says so
   * (questions.ts), because its message leaves the screen by itself, and the window looks from time to time whether
   * there is still something to ask (`lookAtCarry`).
   */
  private openCarry(question: CarryQuestion | undefined): void {
    this.carryQuestion = question;
    this.carryLooked = '';
    this.carryFound = 'open';
    this.carryAway = false;
    clearTimeout(this.carryTimer);
    this.carryTimer = undefined;
    if (question) {
      this.carryClosed = undefined;
      this.watchCarry(0);
    }
    this.store.settings.questions.set('scripts', question && { label: 'Scripts in the place they were read from before: bring them over?', ask: () => this.askCarryAgain() });
  }

  private watchCarry(step: number): void {
    this.carryTimer = setTimeout(() => {
      this.carryTimer = undefined;
      try {
        this.lookAtCarry();
      } catch (e: any) {
        this.deps.log(`Scripts: could not look at the scripts files: ${e?.message ?? e}`);
      }
      if (this.carryQuestion && !this.carryTimer) {
        this.watchCarry(step + 1);
      }
    }, step === 0 ? 1000 : step === 1 ? 2000 : CARRY_LOOK_MS);
    this.carryTimer.unref?.();
  }

  /**
   * What there is to ask about the scripts of `from`, with both places read at this moment: another window may have
   * brought them over meanwhile, and a sync app may have changed either file.
   *
   * - `'there'`: the place this window reads from holds all of them already;
   * - `'gone'`: the file of the place before is there and holds no scripts any more;
   * - `'left'`: the user said "Leave Them There" in another window, about the two files as they are now;
   * - `'open'`: there is something to bring over, and nobody answered;
   * - `'unknown'`: one of the two files cannot be read as a scripts file at this moment, or the file of the place before
   *   is not there (`away`). A question is only ever open about a file that held scripts, so a file that is missing is
   *   not an empty list: its folder may be away for a moment (a cloud folder or a volume that is not connected).
   *
   * `left` is the note for "Leave Them There" (see `leftKey`), when the files could be read.
   *
   * `look`: this is one of the looks that run every few seconds. The place before is then read with one try. The list of
   * this window is read as `refresh` reads it: with the usual tries when its file changed (one interrupted read must not
   * empty the list on screen), not at all when it is the file that was read, and with one try when that could not be read.
   */
  private carryNow(from: string, to: string, look = false): { is: 'there' | 'gone' | 'left' | 'open' | 'unknown'; left?: string; away?: boolean } {
    if (!look || fileSig(to) !== this.sig) {
      this.read(to);
    } else if (this.damage?.kind === 'unreadable') {
      this.read(to, 1);
    }
    const old = this.parseFile(from, look ? 1 : undefined);
    if (this.damage || (old.damage && old.damage.kind !== 'skipped')) {
      return { is: 'unknown' };
    }
    if (!old.sig) {
      return { is: 'unknown', away: true };
    }
    if (!holdsAnything(old.file)) {
      return { is: 'gone' };
    }
    if (!this.carried(old.file)) {
      return { is: 'there' };
    }
    const left = this.leftKey(from, to, old.file);
    return { is: this.placeLeft() === left ? 'left' : 'open', left };
  }

  /** The question is over without an answer in this window: the log says what was found on disk, and the place is noted as after every move that is dealt with. */
  private settleCarry(from: string, to: string, found: 'there' | 'gone' | 'left'): void {
    this.deps.log(found === 'there' ? `Scripts: ${this.named(to)} holds all the scripts of ${this.named(from)} already (another window brought them over, or a sync app did). There is nothing left to ask.`
      : found === 'gone' ? `Scripts: ${this.named(from)} holds no scripts any more. There is nothing to bring over to ${this.named(to)}.`
      : `Scripts: the scripts of ${this.named(from)} stay there: ${LEFT_BEFORE}`);
    if (found !== 'left' && this.placeRemembered() !== to) {
      this.rememberPlace(to);
    }
  }

  /**
   * Looks at the open question again: when the user comes back to the window, from time to time, and before it is shown
   * again. When there is nothing left to ask (see `carryNow`), the question is closed and the log says why. Returns
   * what was found; undefined when no question is open, or this is not the moment to decide (the window is not sure of
   * its settings, or reads from another place than the question is about).
   */
  private lookAtCarry(): 'there' | 'gone' | 'left' | 'open' | 'unknown' | undefined {
    const q = this.carryQuestion;
    if (!q || this.loadedFrom !== q.to || this.filePath() !== q.to || !this.store.settings.settled) {
      return undefined;
    }
    // nothing is read while neither file nor the note of the other windows changed since the last look
    const looked = `${fileSig(q.from)}\n${fileSig(q.to)}\n${this.placeLeft() ?? ''}`;
    if (looked === this.carryLooked) {
      return this.carryFound;
    }
    const before = serializeScriptsFile(this.file) + (this.damage?.text ?? '');
    const now = this.carryNow(q.from, q.to, true);
    const found = now.is;
    if (found === 'open' || found === 'unknown') {
      // A file that could not be read is read again at the next look. One that is not there is looked at again when
      // that changes: the question stays open meanwhile.
      this.carryLooked = found === 'open' || now.away ? looked : '';
      if (now.away && !this.carryAway) {
        this.deps.log(`Scripts: ${this.named(q.from)} is not there at this moment. The question about its scripts stays open.`);
      }
      this.carryAway = !!now.away;
      this.carryFound = found;
      if (now.left) {
        // what the question is about now: "Leave Them There" is noted for these two files (see `carryAnswer`)
        q.left = now.left;
      }
    } else {
      this.openCarry(undefined);
      this.carryClosed = q;
      // the question is over: one about the same two places that comes up later is a new one, and is shown
      this.carryAsked.delete(`${q.from}\n${q.to}`);
      this.carrySaid.delete(`${q.from}\n${q.to}`);
      this.settleCarry(q.from, q.to, found);
    }
    if (before !== serializeScriptsFile(this.file) + (this.damage?.text ?? '')) {
      this.changed.fire();
    }
    return found;
  }

  /** The question once more, from the sign in the status bar. */
  private askCarryAgain(): void {
    const q = this.carryQuestion;
    if (!q) {
      return;
    }
    if (!this.store.settings.settled) {
      // an answer would not count (see `carryAnswer`): the question about the settings of this window comes first
      if (this.store.settings.values.held) {
        void this.store.settings.askHeld();
      } else {
        vscode.window.setStatusBarMessage('SSH Config Manager: the question about your scripts waits until this window finds its settings.', 5000);
      }
      return;
    }
    const found = this.lookAtCarry();
    if (found === 'there' || found === 'gone' || found === 'left') {
      vscode.window.setStatusBarMessage(found === 'there' ? `Your scripts are in ${this.named(q.to)} already. There is nothing left to answer.`
        : found === 'gone' ? `${this.named(q.from)} holds no scripts any more. There is nothing left to answer.`
        : `Your scripts stay in ${this.named(q.from)}, as you answered in another window.`, 6000);
      return;
    }
    this.carryAsked.add(`${q.from}\n${q.to}`);
    this.showCarry(q.from, q.to, this.holdsScripts());
  }

  private carryAnswer(from: string, to: string, answer: 'merge' | 'leave' | undefined): void {
    // The question this window closed by itself counts too: the button of its message can still be pressed.
    const asked = this.carryQuestion ?? this.carryClosed;
    // no answer, or the question is not about the place of this moment any more
    if (!answer || asked?.from !== from || asked.to !== to || this.loadedFrom !== to || this.filePath() !== to || !this.store.settings.settled) {
      return;
    }
    const open = this.carryQuestion !== undefined;
    this.openCarry(undefined);
    this.carryClosed = undefined;
    // answered: a question about the same two places that comes up later in this session is a new one, and is shown
    this.carryAsked.delete(`${from}\n${to}`);
    this.carrySaid.delete(`${from}\n${to}`);
    const before = serializeScriptsFile(this.file) + (this.damage?.text ?? '');
    // Both places as they are at this moment, not as they were when the question was asked: another window may have
    // brought the scripts over since, and then the log must not say that they were left.
    const now = this.carryNow(from, to);
    if (answer === 'merge' && now.away && open) {
      // The file the user wants the scripts from is not there at this moment. Nothing can be brought over, and the move
      // is not noted as dealt with: the question stays open, for the moment the file is back.
      this.openCarry({ from, to, left: asked.left });
      this.carryAway = true;
      this.carryAsked.add(`${from}\n${to}`);
      this.deps.log(`Scripts: the scripts of ${this.named(from)} were not brought over to ${this.named(to)}: that file is not there at this moment. The question stays open.`);
      void vscode.window.showWarningMessage(
        `Your scripts were not brought over to ${this.named(to)}: ${this.named(from)} is not there at this moment (its folder may not be connected). `
          + 'The question stays open: answer it again when the file is back, or with "Leave Them There".',
      );
    } else if (now.is === 'there' || now.is === 'gone') {
      this.settleCarry(from, to, now.is);
      if (answer === 'leave' && now.is === 'there') {
        void vscode.window.showInformationMessage(
          `Your scripts were in ${this.named(to)} already when you answered: another window, or a sync app, brought them over from ${this.named(from)} while the question was open. Nothing was changed.`,
        );
      }
    } else if (answer === 'leave') {
      this.deps.log(`Scripts: the scripts of ${this.named(from)} were left there.`);
      // Noted for the other windows that have the same question. When one of the files cannot be read at this moment, the
      // note is the one of the files as this window last read them: that is what the user was asked about.
      this.rememberPlace(to, now.left ?? asked.left);
    } else {
      this.mergeOk = `${from}\n${to}`;
      if (this.carryOver(from, to) === true) {
        this.rememberPlace(to);
      } else {
        // tried again by itself (see `refresh`); the user said yes already
        this.carryFrom = from;
        this.carryAsk = false;
        this.carryAt = Date.now();
      }
    }
    if (before !== serializeScriptsFile(this.file) + (this.damage?.text ?? '')) {
      this.changed.fire();
    }
  }

  /** The scripts of `from` stay there for now: logs why (once per reason), tells the user (once per move), and gives false. */
  private carryLater(from: string, to: string, why: string): boolean {
    const line = `the scripts of ${this.named(from)} were not brought over to ${this.named(to)} yet: ${why}.`;
    if (line !== this.carryLogged) {
      this.deps.log(`Scripts: ${line}`);
      this.carryLogged = line;
    }
    if (this.carryTold !== `${from}\n${to}`) {
      this.carryTold = `${from}\n${to}`;
      // not waited for: this runs while a list is being filled
      void vscode.window.showWarningMessage(
        `Your scripts were not brought over to ${this.named(to)} yet: ${why}. They are still in ${this.named(from)}, and this is tried again by itself.`,
      );
    }
    return false;
  }

  /** Writes the file: next to it first, then renamed over it, so a reader (or a sync app) never sees half a file. */
  private write(next: ScriptsFile): void {
    const file = this.filePath();
    const text = serializeScriptsFile(next);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    // write through a link instead of replacing it
    const target = realPath(file);
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`);
    try {
      fs.writeFileSync(tmp, text, { mode: 0o600 });
      fs.renameSync(tmp, target);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // it was never written
      }
      throw e;
    }
    this.file = parseScriptsFile(text).file;
    this.sig = fileSig(file);
    this.loadedFrom = file;
    this.damage = undefined;
    this.replaceOk = undefined;
  }

  /**
   * Whether the file may be written. A file that could not be read in full is never written over
   * without asking, and then a copy of it is kept. Returns the reason when it may not.
   */
  private async mayWrite(): Promise<string | undefined> {
    const damage = this.damage;
    if (!damage) {
      return undefined;
    }
    if (damage.kind === 'newer' || damage.kind === 'unreadable') {
      return damage.text;
    }
    if (this.replaceOk === this.sig) {
      return undefined;
    }
    const file = this.filePath();
    const n = this.file.scripts.length;
    const go = 'Keep a Copy and Save';
    const pick = await vscode.window.showWarningMessage(
      damage.kind === 'skipped' ? 'Some entries of the scripts file could not be read. Save anyway?' : 'The scripts file is damaged. Replace it?',
      {
        modal: true,
        detail: `${damage.text}\n\nIf you go on, the file as it is now is kept next to it as “${path.basename(file)}.broken”, `
          + `and a new file is written with ${n ? `the ${plural(n, 'script')} that could be read` : 'your change'}.`,
      },
      go,
    );
    if (pick !== go) {
      return 'Nothing was saved: the scripts file has to be repaired or replaced first.';
    }
    try {
      let copy = `${file}.broken`;
      for (let i = 2; fs.existsSync(copy) && i < 50; i++) {
        copy = `${file}.broken-${i}`;
      }
      fs.copyFileSync(file, copy);
      this.deps.log(`Scripts: the damaged scripts file was kept as ${collapseHome(copy)}.`);
    } catch (e: any) {
      return `Nothing was saved: a copy of the damaged scripts file could not be kept (${e?.message ?? e}).`;
    }
    this.replaceOk = this.sig;
    return undefined;
  }

  /** One change to the file: read what is on disk now, apply the change to that, write. Returns why it could not be done. */
  private async change(edit: (file: ScriptsFile, now: number) => ScriptsFile): Promise<string | undefined> {
    try {
      // a file that could not be read a moment ago is tried once more before the save is refused for it
      this.refresh({ now: true });
      const refusal = await this.mayWrite();
      if (refusal) {
        return refusal;
      }
      const next = edit(this.file, Date.now());
      if (next === this.file) {
        return undefined;
      }
      this.write(next);
    } catch (e: any) {
      return `The scripts file could not be saved (${e?.message ?? e}).`;
    }
    this.changed.fire();
    return undefined;
  }

  /**
   * Saves a script: a new one, or the one with the same id. The value may come straight from a
   * page: it is cleaned and checked here. Gives the saved script, or the reason it was not saved.
   */
  async put(raw: unknown): Promise<{ script?: Script; error?: string }> {
    const now = Date.now();
    const cleaned = cleanScript(raw, now);
    if (!cleaned) {
      return { error: scriptRefusal(raw) ?? 'That is not a script.' };
    }
    // an id that reads as a catalog entry belongs to the catalog: the user's copy gets one of its own
    const script = parseCatalogScriptId(cleaned.id) ? { ...cleaned, id: newScriptId() } : cleaned;
    // Where a script was copied from is not a form field. A saved script keeps what the file says about that, whatever a
    // page sends back: a copy from a catalog that nobody checked stays one after it was edited.
    const stored = this.get(script.id);
    if (stored) {
      if (stored.source) {
        script.source = stored.source;
      } else {
        delete script.source;
      }
    }
    const invalid = validateScript(script);
    if (invalid) {
      return { error: invalid };
    }
    const error = await this.change((file, at) => upsertScript(file, script, at));
    if (error) {
      return { error };
    }
    return { script: this.get(script.id) ?? script };
  }

  /** Saves a script (see `put`). Returns why it could not be saved, or undefined when it was. */
  async save(script: unknown): Promise<string | undefined> {
    return (await this.put(script)).error;
  }

  /** Deletes a script after asking. True when it is gone. */
  async remove(id: string): Promise<boolean> {
    const s = this.get(id);
    if (!s) {
      return false;
    }
    const go = 'Delete Script';
    const pick = await vscode.window.showWarningMessage(
      `Delete the script “${s.name}”?`,
      { modal: true, detail: 'It is removed from the scripts file, and so from your other computers when that file is synced.' },
      go,
    );
    if (pick !== go) {
      return false;
    }
    const error = await this.change((file, now) => removeScript(file, id, now));
    if (error) {
      void vscode.window.showWarningMessage(error);
      return false;
    }
    return true;
  }

  /** Adds a copy of a script, named "… copy". */
  async duplicate(id: string): Promise<Script | undefined> {
    let copy: Script | undefined;
    const error = await this.change((file, now) => {
      const r = duplicateScript(file, id, now);
      copy = r.copy;
      return r.file;
    });
    if (error) {
      void vscode.window.showWarningMessage(error);
      return undefined;
    }
    return copy && this.get(copy.id);
  }

  async setFavorite(id: string, on: boolean): Promise<void> {
    return this.setFavorites([id], on);
  }

  /** Several scripts at once, in one write: all of them, or none when the file cannot be written. */
  async setFavorites(ids: readonly string[], on: boolean): Promise<void> {
    const error = await this.change((file, now) => {
      let next = file;
      for (const id of new Set(ids)) {
        const s = next.scripts.find(x => x.id === id);
        if (s && !!s.fav !== on) {
          next = upsertScript(next, { ...s, fav: on ? true : undefined }, now);
        }
      }
      return next;
    });
    if (error) {
      void vscode.window.showWarningMessage(error);
    }
  }

  /** Asks for a scripts file (an export, or the file of another computer) and adds what is new in it. */
  async importFile(): Promise<void> {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      title: 'Import Scripts',
      openLabel: 'Import Scripts',
      filters: { 'Scripts file': ['json'] },
      // a folder on this computer: without it, a window that is connected to a remote would browse the remote's files, and the file is read here
      defaultUri: vscode.Uri.file(os.homedir()),
    });
    if (!picked?.length) {
      return;
    }
    if (picked[0].scheme !== 'file') {
      void vscode.window.showWarningMessage('Choose a file on this computer. A file on the remote machine cannot be read from here.');
      return;
    }
    let text: string;
    try {
      if (fs.statSync(picked[0].fsPath).size > MAX_FILE_BYTES) {
        void vscode.window.showWarningMessage('That file is far too large to be a scripts file.');
        return;
      }
      text = fs.readFileSync(picked[0].fsPath, 'utf8');
    } catch (e: any) {
      void vscode.window.showErrorMessage(`SSH Config Manager: could not read the file: ${e?.message ?? e}`);
      return;
    }
    let added = 0;
    let problem: string | undefined;
    const error = await this.change((file, now) => {
      const r = importScripts(file, text, now);
      added = r.added;
      problem = r.problem;
      if (r.file === file) {
        return file;
      }
      const had = new Set(file.scripts.map(s => s.id));
      // an imported script must not carry the id of a catalog entry
      return { ...r.file, scripts: r.file.scripts.map(s => (!had.has(s.id) && parseCatalogScriptId(s.id) ? { ...s, id: newScriptId() } : s)) };
    });
    if (error) {
      void vscode.window.showWarningMessage(error);
      return;
    }
    const message = added ? `Imported ${plural(added, 'script')}.` : problem ? 'No scripts were imported.' : 'No scripts were imported: they are all here already.';
    if (problem) {
      void vscode.window.showWarningMessage(`${message} ${problem}`);
    } else {
      void vscode.window.showInformationMessage(message);
    }
  }

  /** Asks where, and writes all scripts to a file that can be imported on another computer. */
  async exportFile(): Promise<void> {
    const scripts = this.scripts();
    if (!scripts.length) {
      void vscode.window.showInformationMessage('There are no scripts to export yet.');
      return;
    }
    const target = await vscode.window.showSaveDialog({
      title: 'Export Scripts',
      saveLabel: 'Export Scripts',
      defaultUri: vscode.Uri.file(path.join(os.homedir(), 'ssh-scripts.json')),
      filters: { 'Scripts file': ['json'] },
    });
    if (!target) {
      return;
    }
    try {
      fs.writeFileSync(target.fsPath, exportScripts(scripts, this.file.folders), { mode: 0o600 });
      void vscode.window.showInformationMessage(`Exported ${plural(scripts.length, 'script')} to ${collapseHome(target.fsPath)}.`);
    } catch (e: any) {
      void vscode.window.showErrorMessage(`SSH Config Manager: could not export the scripts: ${e?.message ?? e}`);
    }
  }

  // ================================================================ (2) systems

  /** Every host a script can run on, each name once: the config's own first, then the ones from Include files. */
  hosts(): Host[] {
    const seen = new Set<string>();
    return [...this.store.doc.hosts, ...this.store.included.flatMap(d => d.hosts)].filter(h => {
      const name = connectName(h);
      if (!name || seen.has(name)) {
        return false;
      }
      seen.add(name);
      return true;
    });
  }

  /** The host that ssh knows under this name. */
  hostByName(name: string): Host | undefined {
    return name ? this.hosts().find(h => connectName(h) === name) : undefined;
  }

  /** The host as the config holds it now: an object handed around may be from before the last write. */
  private fresh(h: Host): Host {
    const all = h.readonly ? this.store.included.flatMap(d => d.hosts) : this.store.doc.hosts;
    return all.find(x => x.id === h.id && x.file === h.file) ?? h;
  }

  private states(): Record<string, HostState> {
    const all = this.context.globalState.get<unknown>(SYSTEMS_KEY);
    return isObject(all) ? (all as Record<string, HostState>) : {};
  }

  private stateKey(alias: string): string {
    return `${alias}\n${this.store.configPath}`;
  }

  private state(alias: string): HostState {
    const s = this.states()[this.stateKey(alias)];
    return isObject(s) ? s : {};
  }

  /** Changes what is kept about a host; `undefined` forgets all of it. */
  private async setState(alias: string, patch: Partial<HostState> | undefined): Promise<void> {
    const all = { ...this.states() };
    const key = this.stateKey(alias);
    if (patch === undefined) {
      delete all[key];
    } else {
      const next: Record<string, unknown> = { ...(isObject(all[key]) ? all[key] : {}), ...patch };
      for (const k of Object.keys(next)) {
        if (next[k] === undefined) {
          delete next[k];
        }
      }
      all[key] = next as HostState;
    }
    const keys = Object.keys(all);
    if (keys.length > 300) {
      // hosts that are gone from this config are not remembered for ever
      const live = new Set(this.hosts().map(h => this.stateKey(connectName(h) as string)));
      const suffix = `\n${this.store.configPath}`;
      for (const k of keys) {
        if (k.endsWith(suffix) && !live.has(k)) {
          delete all[k];
        }
      }
    }
    await this.context.globalState.update(SYSTEMS_KEY, all);
  }

  /**
   * What is stored about the system of a host: its `os=` value, or what this computer keeps for a
   * host whose entry cannot be written (it comes from an Include file, or the config file is read-only).
   */
  private storedOs(h: Host): OsInfo | undefined {
    const host = this.fresh(h);
    const own = decodeOs(host.attrs.os);
    if (own) {
      return own;
    }
    const alias = connectName(host);
    return alias ? decodeOs(this.state(alias).os) : undefined;
  }

  /**
   * True when the stored system was looked up on another server than the host points at now (its
   * address, user, port or jump host was changed since). That is only known once ssh was asked
   * about the host since the config last changed (see `effective`); a value set by hand is the
   * user's word and never counts as moved.
   */
  private movedAway(h: Host): boolean {
    const alias = connectName(h);
    // this is asked for every row that is drawn: the quick answer first
    const now = alias ? this.targets.get(alias) : undefined;
    if (!alias || now === undefined) {
      return false;
    }
    const was = this.state(alias).target;
    return was !== undefined && was !== now && !this.osPinned(h);
  }

  /** The system of a host as far as it is known. One that was looked up on another server than the host points at now is not given. */
  osOf(h: Host): OsInfo | undefined {
    const stored = this.storedOs(h);
    return stored && this.movedAway(h) ? undefined : stored;
  }

  /** True when the system was chosen by hand: it is never replaced by a lookup without asking. */
  osPinned(h: Host): boolean {
    const host = this.fresh(h);
    if (decodeOs(host.attrs.os)) {
      return !!host.attrs.ospin && host.attrs.ospin !== '0';
    }
    const alias = connectName(host);
    return !!alias && this.state(alias).pin === true && !!decodeOs(this.state(alias).os);
  }

  /** `Ubuntu 24.04 · apt`, or undefined while the system is not known. */
  systemLabel(h: Host): string | undefined {
    const o = this.osOf(h);
    return o ? systemText(o) : undefined;
  }

  /** What `ssh -G` says about a host. Asked once per host until the config changes; the host's own lines when ssh cannot say. */
  private effective(h: Host, alias: string): Promise<Effective> {
    const known = this.effectiveCache.get(alias);
    if (known) {
      return known;
    }
    const asked: Promise<Effective> = this.resolveEffective(h, alias).then(eff => {
      // unless the config changed while ssh was asked
      if (this.effectiveCache.get(alias) === asked) {
        this.targets.set(alias, eff.key);
        if (this.storedOs(h) && this.movedAway(h)) {
          // the rows and pages that name this host's system must stop naming it
          this.systemsChanged.fire();
        }
      }
      return eff;
    });
    this.effectiveCache.set(alias, asked);
    return asked;
  }

  /**
   * Finds out whether a stored system still belongs to the server the host points at (see
   * `movedAway`), for a place that only reads `osOf`. It asks the local ssh once, never the
   * server, and only for a value that was looked up on this computer.
   */
  private async checkTarget(h: Host): Promise<void> {
    const host = this.fresh(h);
    const alias = connectName(host);
    if (alias && this.storedOs(host) && !this.osPinned(host) && this.state(alias).target !== undefined) {
      // ssh answers in a blink; should it ever hang, the list is not held up for it: the rows then follow when the answer is in
      await Promise.race([
        this.effective(host, alias),
        new Promise<void>(resolve => {
          setTimeout(resolve, TARGET_WAIT_MS);
        }),
      ]);
    }
  }

  private async resolveEffective(h: Host, alias: string): Promise<Effective> {
    const set = (v: string) => !!v && v.toLowerCase() !== 'none';
    let one = (key: string) => option(h, key);
    if (!alias.startsWith('-')) {
      const file = this.store.sshConfigFile;
      const r = await this.exec('ssh', [...(file ? ['-F', file] : []), '-G', '--', alias], 8000);
      if (r.code === 0 && r.stdout) {
        const m = parseEffective(r.stdout);
        one = key => m.get(key.toLowerCase())?.[0] ?? '';
      }
    }
    const port = /^\d{1,5}$/.test(one('Port')) ? one('Port') : '22';
    return {
      port,
      remoteCommand: set(one('RemoteCommand')),
      proxy: set(one('ProxyJump')) || set(one('ProxyCommand')),
      proxyCommand: set(one('ProxyCommand')),
      key: targetKey({ hostname: one('HostName') || alias, user: one('User'), port, proxyjump: one('ProxyJump') }),
    };
  }

  /**
   * The system of a host, looked up on the server when that is needed and allowed.
   *
   * Without `force` nothing is looked up unless the setting is `auto`, and then only when the
   * stored value is missing, older than 30 days or belongs to another server, and the last failed
   * try is long enough ago. A value set by hand is used as it is. `force` (Detect System) looks
   * now. The lookup is one read-only login that cannot ask for anything; `quiet` leaves out the
   * status-bar note and the message when it fails, and `progress` keeps the note all the same (for
   * a caller that waits for the answer before it does what the user asked). A lookup the user asked
   * for (`force`, not `quiet`) ends with a message that names what was found; `result: 'status'` is
   * for a caller that shows the result itself, and makes that a short note in the status bar.
   * Returns what is known afterwards.
   */
  async detectSystem(h: Host, o: LookOptions = {}): Promise<OsInfo | undefined> {
    return (await this.detectSystems([h], o))[0];
  }

  /** The same for several hosts: at most two are looked up at a time, and the config file is written once. */
  async detectSystems(hosts: Host[], o: LookOptions = {}): Promise<(OsInfo | undefined)[]> {
    return this.detectAll(hosts, o);
  }

  /**
   * Detect System for several hosts at once: each is looked up now, and one message sums it up
   * instead of one per host. It names the hosts that could not be looked up, and the ones whose
   * system was set by hand and is left as it is although the server says something else. The
   * message is not waited for.
   */
  async detectSeveral(hosts: Host[]): Promise<void> {
    const list = hosts.filter(h => !!connectName(h));
    if (!list.length) {
      return;
    }
    const kept: KeptByHand[] = [];
    const found = await this.detectAll(list, { force: true, quiet: true, kept });
    const missed = list.filter((_, i) => !found[i]).map(h => connectName(h));
    // in the order of the selection, not in the order the servers answered
    const at = (k: KeptByHand) => list.findIndex(h => connectName(h) === k.alias);
    kept.sort((a, b) => at(a) - at(b));
    const byHand = kept.length === 1
      ? ` ${kept[0].alias} is set to ${osLabel(kept[0].set)} by hand and was left as it is: the server says it runs ${osLabel(kept[0].found)}. `
        + 'Run Detect System on it alone to change that.'
      : kept.length
        ? ` Set by hand and left as they are: ${kept.map(k => `${k.alias} (the server says ${osLabel(k.found)})`).join(', ')}. `
          + 'Run Detect System on one of them alone to change it.'
        : '';
    // A message without a button is cut to one line by the editor; one with a button is shown in
    // full. So the long ones, which say what to do next, get an OK.
    const ok = byHand || missed.length ? ['OK'] : [];
    if (!missed.length) {
      void vscode.window.showInformationMessage(`The system of all ${list.length} hosts is known now.${byHand}`, ...ok);
    } else {
      void vscode.window.showWarningMessage(
        `The system of ${missed.length} of ${list.length} hosts could not be looked up: ${missed.join(', ')}. Run Detect System on one of them to see why.${byHand}`,
        ...ok,
      );
    }
  }

  /** Says what a lookup that the user asked for has found. Not waited for. */
  private tellSystem(alias: string, info: OsInfo, where: LookOptions['result']): void {
    if (where === 'status') {
      vscode.window.setStatusBarMessage(`${alias}: ${systemText(info)}`, 4000);
    } else {
      void vscode.window.showInformationMessage(`${alias} runs ${systemText(info)}.`);
    }
  }

  /**
   * `replacePinned`: the user asked for the lookup to take the place of a value set by hand.
   * `kept`: filled with the hosts whose value set by hand was left although the server says something else.
   */
  private async detectAll(hosts: Host[], o: LookOptions & { replacePinned?: boolean; kept?: KeptByHand[] }): Promise<(OsInfo | undefined)[]> {
    const found: { host: Host; alias: string; value: string; info: OsInfo }[] = [];
    const out = await Promise.all(
      hosts.map(async h => {
        try {
          return await this.lookUp(this.fresh(h), o, found);
        } catch (e: any) {
          this.deps.log(`Scripts: looking up the system of ${h.alias} failed: ${e?.message ?? e}`);
          return this.osOf(h);
        }
      }),
    );
    if (!found.length) {
      return out;
    }
    const patches: { host: Host; patch: Record<string, string | undefined> }[] = [];
    for (const f of found) {
      const at = hosts.findIndex(h => connectName(h) === f.alias);
      const pinned = this.osPinned(f.host) ? this.osOf(f.host) : undefined;
      if (pinned && encodeOs(pinned) !== f.value && !o.replacePinned) {
        // Set by hand: only the user replaces it. The question is not waited for: a notification can stay open for hours,
        // and what was found for the other hosts is written meanwhile.
        if (at >= 0) {
          out[at] = pinned;
        }
        o.kept?.push({ alias: f.alias, set: pinned, found: f.info });
        if (!o.quiet) {
          const use = 'Use What Was Found';
          this.tell(
            vscode.window.showInformationMessage(`${f.alias} is set to ${osLabel(pinned)} by hand, but the server says it runs ${osLabel(f.info)}.`, use, 'Keep My Choice'),
            pick => (pick === use ? this.writeAttrs([{ host: f.host, patch: { os: f.value, ospin: undefined } }]) : undefined),
          );
        }
        continue;
      }
      if (o.force && !o.quiet) {
        // Detect System was pressed: say what came of it
        this.tellSystem(f.alias, f.info, o.result);
      }
      patches.push({ host: f.host, patch: { os: f.value, ospin: undefined } });
    }
    // only Detect System is something the user asked for: every other lookup runs by itself, on the way to something else
    await this.writeAttrs(patches, !o.force);
    return out;
  }

  private async lookUp(
    h: Host, o: LookOptions, found: { host: Host; alias: string; value: string; info: OsInfo }[],
  ): Promise<OsInfo | undefined> {
    const alias = connectName(h);
    if (!alias) {
      if (!o.quiet) {
        this.tellNotConnectable(h);
      }
      return undefined;
    }
    const known = this.storedOs(h);
    const mode = this.detectMode();
    if (!o.force && known && this.osPinned(h)) {
      return known;
    }
    if (!o.force && mode !== 'auto' && (!known || this.state(alias).target === undefined)) {
      // nothing may be looked up, and there is nothing to compare: ssh is not even asked where the host points
      return known;
    }
    if (o.force && mode === 'off') {
      if (!o.quiet) {
        void this.tellDetectOff(h);
      }
      return this.osOf(h);
    }
    const eff = await this.effective(h, alias);
    const st = this.state(alias);
    // a looked-up value that belongs to another server (the host's address was changed) is not used; one set by hand is the user's word
    const usable = known && (this.osPinned(h) || st.target === undefined || st.target === eff.key) ? known : undefined;
    if (!o.force && mode !== 'auto') {
      // no lookup without being asked: the script then chooses its text on the server, and the user hears why
      if (known && !usable && !o.quiet) {
        this.tellMoved(h, alias, known, mode);
      }
      return usable;
    }
    if (!o.force) {
      if (usable && (st.at === undefined || Date.now() - st.at < OS_FRESH_MS)) {
        if (st.at === undefined || st.target === undefined) {
          // the value came with the config from another computer: it counts as looked up now
          await this.setState(alias, { at: Date.now(), target: eff.key });
        }
        return usable;
      }
      const connected = this.connectedAt.get(alias);
      // ssh may have been waiting for the user's "yes" to the server's key when this failed: see `retryAfterConnect`
      const again = st.fail !== undefined && connected !== undefined && retryAfterConnect(st.fail.kind, Date.now() - st.fail.at, Date.now() - connected);
      if (st.fail && st.fail.target === eff.key && Date.now() - st.fail.at < retryAfterMs(st.fail.kind) && !again) {
        return usable;
      }
      if (eff.remoteCommand) {
        // the host runs its own command on connect: looked up only when the user asks for it
        await this.setState(alias, { fail: { kind: 'remote-command', at: Date.now(), target: eff.key } });
        if (!o.quiet) {
          void this.tellFailure(h, alias, 'remote-command');
        }
        return usable;
      }
      if (eff.proxyCommand) {
        // a proxy command can open a browser login: never started for a lookup nobody asked for
        return usable;
      }
    }
    const pending = this.probeShared(alias, eff);
    // a caller that waits for this says so in the status bar, quiet or not: a server that does not answer takes eight seconds to give up
    const r = o.quiet && !o.progress
      ? await pending
      : await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Looking up the system of ${alias}…` }, () => pending);
    const value = r.found ? encodeOs(r.found) : '';
    if (r.found && value) {
      const info = decodeOs(value) ?? toOsInfo(r.found);
      const priv = r.found.priv === 'unknown' ? undefined : r.found.priv;
      await this.setState(alias, { priv, at: Date.now(), target: eff.key, fail: undefined });
      this.deps.log(`Scripts: the system of ${alias} is ${value}.`);
      found.push({ host: h, alias, value, info });
      return info;
    }
    if (r.error) {
      this.deps.log(`Scripts: the system of ${alias} was not looked up: ${r.error}`);
      if (!o.quiet) {
        void vscode.window.showWarningMessage(r.error);
      }
      return usable;
    }
    const fail = r.fail ?? 'no-shell';
    await this.setState(alias, { fail: { kind: fail, at: Date.now(), target: eff.key } });
    this.deps.log(`Scripts: the system of ${alias} could not be looked up (${fail}).`);
    if (!o.quiet) {
      void this.tellFailure(h, alias, fail);
    }
    return usable;
  }

  /** One lookup per host at a time: a second caller waits for the first one's answer. */
  private probeShared(alias: string, eff: Effective): Promise<ProbeOutcome> {
    let p = this.probing.get(alias);
    if (!p) {
      p = this.probeSlot(() => this.probe(alias, eff)).finally(() => this.probing.delete(alias));
      this.probing.set(alias, p);
    }
    return p;
  }

  /** At most two logins at once, whatever asks for them. */
  private async probeSlot<T>(fn: () => Promise<T>): Promise<T> {
    while (this.probes >= MAX_PROBES) {
      await new Promise<void>(resolve => this.waiting.push(resolve));
    }
    this.probes++;
    try {
      return await fn();
    } finally {
      this.probes--;
      this.waiting.shift()?.();
    }
  }

  /**
   * The lookup itself: the system's ssh with the probe as one argument, no shell in between. It
   * ends as soon as the answer is complete (a server whose start-up files leave something running
   * would otherwise hold the connection open), after 20 seconds (30 through a jump host), or when
   * the server floods.
   */
  private probe(alias: string, eff: Effective): Promise<ProbeOutcome> {
    const nonce = newNonce();
    let args: string[];
    try {
      // without the passwordless-sudo check: it would leave a line in the server's auth log, and nothing here needs it
      args = probeArgs(alias, this.store.sshConfigFile, buildProbe(nonce, { sudo: false }), { remoteCommandNone: eff.remoteCommand });
    } catch (e: any) {
      return Promise.resolve({ error: String(e?.message ?? e) });
    }
    return new Promise<ProbeOutcome>(resolve => {
      let stdout = '';
      let stderr = '';
      let error: string | undefined;
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      let child: cp.ChildProcess | undefined;
      const finish = (code: number | undefined) => {
        if (done) {
          return;
        }
        done = true;
        clearTimeout(timer);
        try {
          if (child?.pid !== undefined && process.platform !== 'win32' && child.exitCode === null && child.signalCode === null) {
            // ssh leads a process group of its own (`detached` below). The ssh that a jump host line starts is in it, and it
            // does not get the eight seconds limit of the first one: it must not outlive the lookup.
            process.kill(-child.pid, 'SIGTERM');
          } else {
            child?.kill();
          }
        } catch {
          try {
            child?.kill();
          } catch {
            // it is gone already
          }
        }
        const fail = classifyProbeFailure({ code, stdout, stderr, error }, nonce);
        resolve(fail ? { fail } : { found: parseProbe(stdout, nonce) });
      };
      timer = setTimeout(() => {
        error = 'TIMEOUT';
        finish(undefined);
      }, eff.proxy ? PROBE_TIMEOUT_JUMP_MS : PROBE_TIMEOUT_MS);
      try {
        child = cp.spawn('ssh', args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          // No terminal to ask on: the ssh that a jump host line starts does not get BatchMode, and would put its question for
          // a passphrase on the terminal the editor was started from.
          detached: process.platform !== 'win32',
          // An ssh older than 8.4 that has no terminal opens a password window whenever DISPLAY is set, so it is left out.
          // A ProxyCommand may need it to open a browser, and such a host is only ever looked up when the user asks.
          env: probeEnv(process.env, { keepDisplay: eff.proxyCommand }),
        });
      } catch (e: any) {
        error = e?.code === 'ENOENT' ? 'ENOENT' : undefined;
        finish(undefined);
        return;
      }
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        stdout += chunk;
        if (hasEnd(stdout, nonce) || stdout.length > PROBE_MAX_OUTPUT) {
          finish(undefined);
        }
      });
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < 64 * 1024) {
          stderr += chunk;
        }
      });
      child.on('error', (e: any) => {
        if (e?.code === 'ENOENT') {
          error = 'ENOENT';
        }
        finish(undefined);
      });
      child.on('close', code => finish(typeof code === 'number' ? code : undefined));
    });
  }

  /** Writes host attributes: the config's own hosts in ONE write of the file, the ones from Include files on this computer only. */
  private async writeAttrs(entries: { host: Host; patch: Record<string, string | undefined> }[], auto = false): Promise<void> {
    if (!entries.length) {
      return;
    }
    // A window that is not sure of its settings (localSettings.ts) writes nothing into the config file by itself (`auto`):
    // what was found is kept on this computer, as for a host from an Include file.
    const here = auto && this.store.settings.values.held;
    if (here) {
      this.deps.log(`Scripts: ${this.unsureWhy()}, so the systems that were found are kept on this computer only for now.`);
    }
    const mine = here ? [] : entries.filter(e => !e.host.readonly);
    for (const e of entries.filter(x => here || x.host.readonly)) {
      const alias = connectName(e.host);
      if (alias) {
        await this.setState(alias, { os: e.patch.os, pin: e.patch.ospin ? true : undefined });
      }
    }
    const differs = (host: Host, patch: Record<string, string | undefined>) => Object.entries(patch).some(([k, v]) => (host.attrs[k] ?? '') !== (v ?? ''));
    // every write of the config is a backup: only when a value really changes
    let wrote = true;
    if (mine.some(e => differs(this.fresh(e.host), e.patch))) {
      wrote = await this.store.mutate(doc => {
        let text = this.store.text;
        let d = doc;
        for (const e of mine) {
          const host = d.hosts.find(x => x.id === e.host.id);
          if (!host || host.readonly || !differs(host, e.patch)) {
            continue;
          }
          text = setHostAttrs(d, host.id, e.patch);
          d = parse(text, doc.file);
        }
        return text;
      });
    }
    for (const e of mine) {
      const alias = connectName(e.host);
      if (!alias) {
        continue;
      }
      if (!wrote) {
        // The config file could not be written (it is read-only, or another tool manages it). The value is kept on this
        // computer, as for a host from an Include file: otherwise the server would be asked again on every run.
        this.deps.log(`Scripts: the config file could not be written, so the system of ${alias} is kept on this computer only.`);
        await this.setState(alias, { os: e.patch.os, pin: e.patch.ospin ? true : undefined });
      } else if (this.state(alias).os !== undefined || this.state(alias).pin !== undefined) {
        // the config holds the value now: a copy from a time it could not be written must not stand in for it later
        await this.setState(alias, { os: undefined, pin: undefined });
      }
    }
    this.systemsChanged.fire();
  }

  private tellNotConnectable(h: Host): void {
    void vscode.window.showInformationMessage(h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`);
  }

  private async tellDetectOff(h: Host): Promise<void> {
    const settings = 'Open Settings';
    const pick = await vscode.window.showInformationMessage('Looking up the system of a server is switched off in the settings. You can still choose it yourself.', SET_SYSTEM, settings);
    if (pick === SET_SYSTEM) {
      await this.setSystem(h);
    } else if (pick === settings) {
      await vscode.commands.executeCommand('sshManager.settingsPage', 'scripts');
    }
  }

  /**
   * Says, once per host until the config changes, that a stored system is not used because the
   * host points at another server now, and offers the ways to make it known again. Not waited for.
   */
  private tellMoved(h: Host, alias: string, was: OsInfo, mode: OsDetectMode): void {
    if (this.movedTold.has(alias)) {
      return;
    }
    this.movedTold.add(alias);
    const off = mode === 'off';
    this.tell(
      vscode.window.showInformationMessage(
        `${alias} points at another server than the one its system was looked up on, so “${systemText(was)}” is not used for it. `
          + (off ? 'Choose the system yourself with Set System….' : 'Look it up with Detect System, or choose it yourself with Set System….'),
        ...(off ? [SET_SYSTEM] : [DETECT_SYSTEM, SET_SYSTEM]),
      ),
      pick => (pick === DETECT_SYSTEM ? this.detectSystem(h, { force: true }) : pick === SET_SYSTEM ? this.setSystem(h) : undefined),
    );
  }

  private async tellFailure(h: Host, alias: string, f: ProbeFailure): Promise<void> {
    const test = 'Test Connection…';
    const buttons = f === 'no-ssh' ? [] : f === 'hostkey-changed' ? [test] : [SET_SYSTEM, CONNECT];
    const pick = await vscode.window.showWarningMessage(probeFailureText(f, alias), ...buttons);
    const node = { type: 'host', host: this.fresh(h) };
    if (pick === SET_SYSTEM) {
      await this.setSystem(h);
    } else if (pick === CONNECT) {
      await vscode.commands.executeCommand('sshManager.connectTerminal', node);
    } else if (pick === test) {
      await vscode.commands.executeCommand('sshManager.testConnection', node);
    }
  }

  /** Lets the user say what a server runs (for one that cannot be looked up), look it up now, or forget it. */
  async setSystem(h: Host): Promise<void> {
    const host = this.fresh(h);
    const alias = connectName(host) ?? host.alias;
    // what is stored, also when it is not used any more: it is what "Forget" removes
    const current = this.storedOs(host);
    const pinned = this.osPinned(host);
    const now = current ? encodeOs(current) : '';
    type Item = vscode.QuickPickItem & { value?: string; act?: 'detect' | 'forget' };
    const items: Item[] = [
      { label: '$(search) Detect Automatically', detail: 'Logs in once in the background and asks the server', act: 'detect' },
      { label: 'Choose it yourself', kind: vscode.QuickPickItemKind.Separator },
      ...MANUAL_SYSTEMS.map((s): Item => ({ label: s.label, detail: s.detail, value: s.value, description: pinned && s.value === now ? 'current' : undefined })),
    ];
    if (current) {
      items.push({ label: '', kind: vscode.QuickPickItemKind.Separator }, { label: '$(discard) Forget', detail: 'Removes what is stored about the system of this host', act: 'forget' });
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: `System of ${alias}`,
      placeHolder: current ? `Now: ${systemText(current)}${pinned ? ' (set by hand)' : ''}` : 'Not known yet. What does this server run?',
      matchOnDetail: true,
    });
    if (!picked) {
      return;
    }
    if (picked.act === 'detect') {
      // a value set by hand stays until the server has answered: a lookup that fails loses nothing
      // (it says itself what it found)
      await this.detectAll([host], { force: true, replacePinned: true });
      return;
    }
    if (picked.act === 'forget') {
      await this.writeAttrs([{ host, patch: { os: undefined, ospin: undefined } }]);
      if (connectName(host)) {
        await this.setState(alias, undefined);
      }
      return;
    }
    if (picked.value) {
      await this.writeAttrs([{ host, patch: { os: picked.value, ospin: '1' } }]);
      if (connectName(host)) {
        await this.setState(alias, { fail: undefined });
      }
    }
  }

  // ================================================================ (3) terminals

  private savedTerminals(): Record<string, { host: string; name: string }> {
    const all = this.context.workspaceState.get<unknown>(TERMINALS_KEY);
    return isObject(all) ? (all as Record<string, { host: string; name: string }>) : {};
  }

  /**
   * Remembers that a terminal is a session on a host. Call it for every terminal the extension
   * opens to a host. The link is kept by process id as well, so it survives Reload Window.
   */
  noteTerminal(term: vscode.Terminal, hostName: string): void {
    if (!hostName) {
      return;
    }
    this.terminals.set(term, hostName);
    this.notedAt.set(term, Date.now());
    void this.remember(term, hostName);
    void this.connecting(hostName);
    if (vscode.window.activeTerminal === term) {
      this.targetChanged.fire();
    }
  }

  /**
   * A terminal that was just opened on this computer from a window that is connected to a remote
   * ("Create New Integrated Terminal (Local)"). Call it for every such terminal the extension opens:
   * the other terminals of that window are shells on the remote.
   */
  noteLocalTerminal(term: vscode.Terminal): void {
    this.localOnes.add(term);
  }

  /**
   * True for a terminal whose shell runs on this computer. In a local window that is every
   * terminal. In a window that is connected to a remote it is one the extension opened here itself,
   * or one VS Code was told to start in a folder of this computer (see `terminalSide`); every other
   * terminal there runs on the remote, and its process id is a number on that machine.
   */
  private isLocal(term: vscode.Terminal): boolean {
    return !vscode.env.remoteName || this.localOnes.has(term) || terminalSide(term.creationOptions) === 'local';
  }

  /**
   * True for a terminal of a Remote-SSH window that is known to be a shell on the host the window is
   * connected to. A task, a debug session, a terminal that an extension draws or one whose program is
   * no shell is not one (see `terminalSide`): it is asked about like any terminal that is not known.
   */
  private onWindowHost(term: vscode.Terminal): boolean {
    return vscode.env.remoteName === SSH_REMOTE && !this.localOnes.has(term)
      && terminalSide(term.creationOptions, (term as { state?: unknown }).state) === 'remote';
  }

  /**
   * The remote authority of this window (`ssh-remote+…`), or undefined while nothing tells it.
   *
   * VS Code keeps `env.remoteAuthority` for extensions it has a list of: for any other it throws.
   * So the authority is read off what the window holds: its folders, its workspace file, a terminal
   * that was started in a folder of the remote, its open files. A window with no folder and no file
   * open says nothing that way.
   */
  private windowAuthority(): string | undefined {
    if (this.authority) {
      return this.authority;
    }
    if (!this.authorityAsked) {
      this.authorityAsked = true;
      try {
        const own = (vscode.env as { remoteAuthority?: unknown }).remoteAuthority;
        if (typeof own === 'string' && own) {
          this.authority = own;
          return own;
        }
      } catch {
        // not for this extension
      }
    }
    const uris: unknown[] = [];
    const add = (list: () => unknown[]) => {
      try {
        uris.push(...list());
      } catch {
        // an editor built on VS Code that lacks one of these
      }
    };
    add(() => (vscode.workspace.workspaceFolders ?? []).map(f => f.uri));
    add(() => [vscode.workspace.workspaceFile]);
    add(() => vscode.window.terminals.map(t => (t.creationOptions as { cwd?: unknown } | undefined)?.cwd));
    add(() => (vscode.workspace.textDocuments ?? []).map(d => d.uri));
    add(() => (vscode.window.tabGroups?.all ?? []).flatMap(g => g.tabs.map(t => (t.input as { uri?: unknown } | undefined)?.uri)));
    this.authority = sshAuthorityIn(uris);
    return this.authority;
  }

  /**
   * The host of the config that this window is connected to, in a Remote-SSH window. Undefined in
   * every other window, when the window does not say where it is connected (see `windowAuthority`),
   * and when its host is not in the config (or it cannot be told which of several it is).
   */
  private windowHost(): Host | undefined {
    if (vscode.env.remoteName !== SSH_REMOTE) {
      return undefined;
    }
    const authority = this.windowAuthority();
    if (!authority) {
      return undefined;
    }
    if (this.windowHostFor?.authority !== authority) {
      const facts = this.hosts().map(h => ({
        name: connectName(h) ?? '', hostName: option(h, 'HostName'), user: option(h, 'User'), port: option(h, 'Port'),
        proxied: [option(h, 'ProxyJump'), option(h, 'ProxyCommand')].some(v => !!v && v.toLowerCase() !== 'none'),
      }));
      // a window that was opened from a starred copy in Remote-SSH's own list ("★name") is on the host behind it
      const found = findWindowHost(parseSshAuthority(authority), facts, FAV_PREFIX);
      this.windowHostFor = { authority, name: found?.host.name, by: found?.by };
    }
    return this.windowHostFor.name ? this.hostByName(this.windowHostFor.name) : undefined;
  }

  /**
   * The user is connecting to a host in a terminal. A lookup that failed because the server's key
   * was not confirmed yet, or (a while ago) because the login was refused, is forgotten: the
   * terminal is where that gets settled, so the next look at the host tries once more.
   */
  private async connecting(alias: string): Promise<void> {
    this.connectedAt.set(alias, Date.now());
    try {
      const fail = this.state(alias).fail;
      if (fail && forgetOnConnect(fail.kind, Date.now() - fail.at)) {
        await this.setState(alias, { fail: undefined });
      }
    } catch (e: any) {
      this.deps.log(`Scripts: ${e?.message ?? e}`);
    }
  }

  /**
   * A key was set up for a host (Set Up SSH Key…): a lookup that failed because the login was
   * refused is tried again the next time the system is needed.
   */
  async noteKeySetUp(h: Host): Promise<void> {
    const alias = connectName(h);
    if (alias && this.state(alias).fail?.kind === 'auth') {
      await this.setState(alias, { fail: undefined });
    }
  }

  /** The terminal is no longer a session on a host. */
  private unlink(term: vscode.Terminal): void {
    if (this.terminals.delete(term)) {
      void this.forget(term);
      this.targetChanged.fire();
    }
  }

  /**
   * False when a terminal that was noted as a session on `alias` is not one now: ssh is not
   * running in it, so what is typed there would land in a shell on this computer. That happens to
   * a Connect in Terminal session after `exit` or a lost connection: the terminal stays open. The
   * link to the host is dropped then, unless ssh may still be starting.
   *
   * It asks this computer for its list of processes (see `processList`). Whenever that cannot
   * say, the terminal is taken for what it was noted as.
   *
   * A terminal of a remote window whose shell is on the remote is never looked up there: its
   * process id is a number on that machine, and this computer's list says nothing about it.
   */
  private async stillOnHost(term: vscode.Terminal, alias: string): Promise<boolean> {
    // a name with other than plain characters may not come out of the list of processes the way it went in
    if (this.sshItself.has(term) || !alias || /[^\x21-\x7e]/.test(alias) || !this.isLocal(term)) {
      return true;
    }
    let running: boolean | undefined;
    try {
      const pid = await term.processId;
      if (pid === undefined) {
        return true;
      }
      const list = await this.processList();
      running = list === undefined ? undefined : sshRunsUnder(list, pid, alias);
    } catch {
      running = undefined;
    }
    if (running !== false) {
      return true;
    }
    if (Date.now() - (this.notedAt.get(term) ?? 0) > SESSION_GRACE_MS && this.terminals.get(term) === alias) {
      this.deps.log(`Scripts: the session on ${alias} has ended, so its terminal is no longer a place to type scripts into.`);
      this.unlink(term);
    }
    return false;
  }

  /**
   * The system of this computer, for a terminal that is a shell on it and stands at its prompt:
   * what is typed there is read by that shell, so a script's text for this system can be typed as
   * it is. Only the family and the shell are filled in. Undefined whenever that is not certain:
   * something else is in front in the terminal (ssh typed by hand, tmux, a container), the shell
   * runs on a remote, the list of processes cannot be asked, or this computer runs Windows (its
   * terminals may be PowerShell, cmd or a Unix shell, and `ps` is not there to tell).
   */
  private async ownSystem(term: vscode.Terminal): Promise<OsInfo | undefined> {
    const family = OWN_FAMILY[process.platform];
    if (!family || !this.isLocal(term)) {
      return undefined;
    }
    try {
      const pid = await term.processId;
      if (pid === undefined) {
        return undefined;
      }
      // one -o for each column: FreeBSD reads a list with commas and "=" as the heading of one column
      const r = await this.exec('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'tpgid=', '-o', 'comm='], 3000);
      const shell = r.code === 0 && r.stdout ? shellAtPrompt(r.stdout, pid) : undefined;
      return shell === undefined
        ? undefined
        : { family, distro: '', version: '', pm: 'unknown', pmSupported: false, arch: '', init: '', shell, platform: '' };
    } catch {
      return undefined;
    }
  }

  /**
   * Every process of this computer as `pid parent command line`, one a line: from `ps`, and on
   * Windows from PowerShell, which every Windows has. Undefined when it could not be asked.
   */
  private async processList(): Promise<string | undefined> {
    const r = process.platform === 'win32'
      ? await this.exec(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $_.CommandLine }"],
        5000,
      )
      : await this.exec('ps', ['-A', '-o', 'pid=,ppid=,args='], 3000);
    return r.code === 0 && r.stdout ? r.stdout : undefined;
  }

  /** Finds out whether the active terminal is still the session it was noted as, so that nothing goes on naming a host whose session has ended. */
  private checkActive(): void {
    const active = this.target();
    if (active) {
      void this.stillOnHost(active.terminal, connectName(active.host) ?? '');
    }
  }

  private async remember(term: vscode.Terminal, hostName: string): Promise<void> {
    try {
      const pid = await term.processId;
      // a terminal on a remote has a process id of that machine: nothing to know a terminal of this computer by
      if (pid === undefined || !this.terminals.has(term) || !this.isLocal(term)) {
        return;
      }
      const live = await this.livePids();
      const next: Record<string, { host: string; name: string }> = {};
      for (const [id, entry] of Object.entries(this.savedTerminals())) {
        // entries of terminals that are gone are dropped here
        if (live.has(id)) {
          next[id] = entry;
        }
      }
      next[String(pid)] = { host: hostName, name: term.name };
      await this.context.workspaceState.update(TERMINALS_KEY, next);
    } catch {
      // the link then lasts until the window reloads
    }
  }

  private async forget(term: vscode.Terminal): Promise<void> {
    try {
      const pid = await term.processId;
      const saved = { ...this.savedTerminals() };
      if (pid !== undefined && saved[String(pid)]) {
        delete saved[String(pid)];
        await this.context.workspaceState.update(TERMINALS_KEY, saved);
      }
    } catch {
      // a stale entry is dropped the next time a terminal is noted
    }
  }

  private async livePids(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const t of vscode.window.terminals) {
      const pid = await t.processId;
      if (pid !== undefined) {
        out.add(String(pid));
      }
    }
    return out;
  }

  /** After Reload Window the terminals come back as new objects with the same process: link them to their hosts again. */
  private async restore(): Promise<void> {
    if (!Object.keys(this.savedTerminals()).length) {
      return;
    }
    for (const t of vscode.window.terminals) {
      await this.adopt(t);
    }
  }

  private async adopt(t: vscode.Terminal): Promise<void> {
    try {
      // a terminal on a remote may have the process id that a terminal of this computer had: it is not that terminal
      if (this.terminals.has(t) || !this.isLocal(t)) {
        return;
      }
      const saved = this.savedTerminals();
      if (!Object.keys(saved).length) {
        return;
      }
      const pid = await t.processId;
      const entry = pid === undefined ? undefined : saved[String(pid)];
      // the name too: after a full restart another terminal can get the same process id
      if (entry && typeof entry.host === 'string' && entry.name === t.name && !this.terminals.has(t) && t.exitStatus === undefined) {
        this.terminals.set(t, entry.host);
        if (vscode.window.activeTerminal === t) {
          this.targetChanged.fire();
        }
      }
    } catch {
      // not one of ours
    }
  }

  /**
   * The host of the active terminal: the one that terminal was opened to from here, or, for a
   * terminal of a Remote-SSH window, the host the window is connected to.
   */
  target(): { host: Host; terminal: vscode.Terminal; guessed?: true } | undefined {
    const terminal = vscode.window.activeTerminal;
    if (!terminal || terminal.exitStatus !== undefined) {
      return undefined;
    }
    const name = this.terminals.get(terminal);
    if (name) {
      const noted = this.hostByName(name);
      return noted ? { host: noted, terminal } : undefined;
    }
    const host = this.onWindowHost(terminal) ? this.windowHost() : undefined;
    if (!host) {
      return undefined;
    }
    // `guessed`: the window was opened to an address, and the host is the one that points there. Good enough to name it
    // and to type into the terminal; a run starts a connection of its own by the host's name, so that asks for the host.
    return this.windowHostFor?.by === 'address' ? { host, terminal, guessed: true } : { host, terminal };
  }

  /**
   * An open terminal that is a session on a host: the active one when it is, else the one opened
   * last to it from here, else the one shell of a Remote-SSH window that is connected to it.
   * With several shells in such a window and none of them in front, none is picked: `several`.
   */
  private async terminalOf(alias: string): Promise<{ terminal?: vscode.Terminal; several?: boolean }> {
    const open = [...this.terminals].filter(([t, name]) => name === alias && t.exitStatus === undefined).map(([t]) => t).reverse();
    const active = vscode.window.activeTerminal;
    const own = this.windowHost();
    let several = false;
    if (own && connectName(own) === alias) {
      const shells = vscode.window.terminals.filter(t => !this.terminals.has(t) && t.exitStatus === undefined && this.onWindowHost(t));
      if (active && shells.includes(active)) {
        open.push(active);
      } else if (shells.length === 1) {
        open.push(shells[0]);
      } else {
        several = shells.length > 1;
      }
    }
    for (const t of active && open.includes(active) ? [active, ...open.filter(x => x !== active)] : open) {
      if (await this.stillOnHost(t, alias)) {
        return { terminal: t };
      }
    }
    return { several };
  }

  // ================================================================ (4) running

  /**
   * Runs a script (or types or copies it, see `RunHow`). Asks for whatever is missing: the host,
   * the answers for the script's {{marks}}, and the user's go-ahead when the command has to be
   * shown first. Esc at any question cancels the run. It never throws.
   */
  async run(ref: ScriptRef, o: RunOptions = {}): Promise<void> {
    try {
      const target = await this.resolve(ref);
      if (!target) {
        void vscode.window.showWarningMessage('That script is no longer there.');
        return;
      }
      const hosts = (o.hosts ?? []).filter(h => !!h);
      const how = o.how ?? 'run';
      if (how === 'copy') {
        await this.copy(target, hosts[0] ?? this.target()?.host);
      } else if (how === 'paste') {
        await this.paste(target, hosts);
      } else {
        await this.runOn(target, hosts.length ? hosts : await this.pickRunHost(o.ask === true));
      }
    } catch (e: any) {
      this.deps.log(`Scripts: running failed: ${e?.stack ?? e}`);
      void vscode.window.showErrorMessage(`SSH Config Manager: could not run the script: ${e?.message ?? e}`);
    }
  }

  /** Runs a script on a selection of hosts, one terminal each. Above five hosts it asks first. */
  async runOnHosts(ref: ScriptRef, hosts: Host[]): Promise<void> {
    const list = hosts.filter(h => !!connectName(h));
    if (!list.length) {
      if (hosts.length) {
        this.tellNotConnectable(hosts[0]);
      }
      return;
    }
    if (list.length > 5) {
      const name = 'id' in ref ? (this.get(ref.id)?.name ?? 'this script') : ref.script.name;
      const go = `Run on ${list.length} Hosts`;
      const pick = await vscode.window.showWarningMessage(
        `Run “${name}” on ${list.length} hosts?`,
        { modal: true, detail: `A terminal opens for each of them:\n${list.map(h => connectName(h)).join(', ')}` },
        go,
      );
      if (pick !== go) {
        return;
      }
    }
    await this.run(ref, { hosts: list });
  }

  private async pickRunHost(ask: boolean): Promise<Host[]> {
    const known = ask ? undefined : this.target();
    // a terminal whose session has ended does not say where to run any more, and neither does a host that is a guess
    const active = known && !known.guessed && (await this.stillOnHost(known.terminal, connectName(known.host) ?? '')) ? known : undefined;
    const h = active?.host ?? (await this.deps.pickHost(undefined));
    return h ? [h] : [];
  }

  /**
   * Shows a message without waiting for it. A notification that nobody closes stays open for
   * hours, and neither the other hosts of a run nor anything else may wait that long. `then` gets
   * the button that was pressed.
   */
  private tell(message: Thenable<string | undefined>, then?: (pick: string | undefined) => unknown): void {
    void Promise.resolve(message).then(then).then(undefined, (e: any) => this.deps.log(`Scripts: ${e?.stack ?? e}`));
  }

  /** What a reference stands for: a catalog entry when the id reads as one and the catalog has it, else the user's own script. */
  private async resolve(ref: ScriptRef): Promise<Target | undefined> {
    const id = 'id' in ref ? ref.id : ref.script?.id;
    const parsed = typeof id === 'string' ? parseCatalogScriptId(id) : undefined;
    if (parsed) {
      // running an entry is not a look at the Market: the repository is not asked for an update because of it
      const merged = await this.catalog.get({ update: false });
      // the official catalog is one, whether it is the built-in copy or its update
      const same = (entry: { source: string; official: boolean }) =>
        entry.source === parsed.source || (entry.official && (parsed.source === 'builtin' || parsed.source === 'online'));
      if (parsed.kind === 'command') {
        const cmd = findCommand(merged, parsed.commandId);
        if (cmd && same(cmd)) {
          return { kind: 'command', cmd, script: commandScript(cmd, cmd.source, this.assistant()) };
        }
      } else {
        const app = findApp(merged, parsed.appId);
        if (app && same(app)) {
          return parsed.kind === 'check' ? { kind: 'app', app, action: 'check' } : { kind: 'app', app, action: parsed.action, variantId: parsed.variantId };
        }
      }
    }
    if ('script' in ref) {
      const script = cleanScript(ref.script, Date.now());
      if (!script || validateScript(script)) {
        return undefined;
      }
      const stored = this.get(script.id);
      const same = !!stored && JSON.stringify({ ...stored, fav: undefined, updated: 0 }) === JSON.stringify({ ...script, fav: undefined, updated: 0 });
      return { kind: 'own', script, unsaved: !same };
    }
    const own = typeof id === 'string' ? this.get(id) : undefined;
    return own ? { kind: 'own', script: own, unsaved: false } : undefined;
  }

  /** True when the right text cannot be chosen without knowing the system: a failed lookup is then worth a message. */
  private needsSystem(target: Target): boolean {
    if (target.kind === 'app') {
      return target.action !== 'check';
    }
    return Object.keys(target.script.variants ?? {}).length > 0 || !!target.script.os?.length;
  }

  /** Where a catalog entry comes from, for the dialog: `Built in`, or `Team tools · not checked` with the sentence that goes with it. */
  private originOf(source: string, official: boolean): { origin: string; warnings: string[] } {
    const label = this.catalog.peek()?.sources.find(s => s.id === source)?.label ?? source;
    if (official) {
      return { origin: label, warnings: [] };
    }
    return { origin: `${label} · not checked`, warnings: [`This comes from “${label}”, a catalog you added. It has not been checked: read it before you run it.`] };
  }

  /** The script a target comes down to on one host, and what the dialog has to say about it. Undefined after telling why not. */
  private async scriptOf(
    target: Target, host: Host | undefined, alias: string, system: OsInfo | undefined, asked: Asked,
  ): Promise<Pick<Plan, 'script' | 'recipe' | 'fromCatalog' | 'official' | 'isRecipe' | 'unsaved' | 'origin' | 'warnings' | 'app' | 'check'> | undefined> {
    if (target.kind === 'own') {
      const own = { script: target.script, fromCatalog: false, official: false, isRecipe: false, unsaved: target.unsaved };
      // a copy keeps saying that nobody checked the catalog it came from. Which catalog is not said: the copy only knows its place in the list of catalogs
      return isUncheckedCopy(target.script)
        ? { ...own, origin: 'a copy from a catalog you added · not checked', warnings: ['This was copied from a catalog you added. It has not been checked: read it before you run it.'] }
        : { ...own, warnings: [] };
    }
    if (target.kind === 'command') {
      const { cmd } = target;
      return { script: target.script, fromCatalog: true, official: cmd.official, isRecipe: false, unsaved: false, ...this.originOf(cmd.source, cmd.official) };
    }
    const { app, action } = target;
    const { origin, warnings: extra } = this.originOf(app.source, app.official);
    const base = { fromCatalog: true, official: app.official, unsaved: false, origin, app: { name: app.name, action } };
    const where = alias || 'this server';
    if (action === 'check') {
      if (system?.family === 'windows') {
        void vscode.window.showInformationMessage(`Whether ${app.name} is installed cannot be checked on a Windows server from here.`);
        return undefined;
      }
      const variant = system && target.variantId ? recipesFor(app, system, 'install').find(r => r.variantId === target.variantId) : undefined;
      const check = variant?.check ?? app.check;
      const script = check ? checkScript({ ...app, check }, app.source) : undefined;
      if (!script) {
        void vscode.window.showInformationMessage(`The catalog does not say how to check whether ${app.name} is installed.`);
        return undefined;
      }
      return { ...base, script, isRecipe: false, warnings: extra, check };
    }
    if (!system) {
      // the system is not known: the simple package install can still find the package manager on the server itself
      const wanted = target.variantId;
      const auto = action === 'install' && (!wanted || wanted === 'auto' || wanted === 'package') ? runtimeInstallScript(app, app.source) : undefined;
      if (auto) {
        return { ...base, script: auto, isRecipe: true, warnings: [...flagWarnings(app.flags ?? []), ...extra] };
      }
      const what = action === 'uninstall'
        ? `To remove ${app.name}, the system of ${where} has to be known first.`
        : `${app.name} is installed in a different way on each system, and the system of ${where} is not known yet.`;
      if (!host) {
        void vscode.window.showWarningMessage(what);
        return undefined;
      }
      this.tell(
        vscode.window.showWarningMessage(`${what} Look it up with Detect System, or choose it yourself with Set System…. Then try again.`, DETECT_SYSTEM, SET_SYSTEM),
        pick => (pick === DETECT_SYSTEM ? this.detectSystem(host, { force: true }) : pick === SET_SYSTEM ? this.setSystem(host) : undefined),
      );
      return undefined;
    }
    const recipes = recipesFor(app, system, action);
    if (!recipes.length) {
      void vscode.window.showInformationMessage(action === 'install' ? whyNoRecipe(app, system) : `The catalog has no steps to remove ${app.name} on ${osLabel(system)}.`);
      return undefined;
    }
    const wanted = target.variantId === 'auto' ? 'package' : (target.variantId ?? asked.variant);
    let recipe = wanted ? recipes.find(r => r.variantId === wanted) : undefined;
    if (!recipe && (recipes.length === 1 || target.variantId === 'auto')) {
      recipe = recipes[0];
    }
    if (!recipe) {
      type Item = vscode.QuickPickItem & { recipe: Recipe };
      const picked = await vscode.window.showQuickPick(
        recipes.map((r): Item => ({
          label: plain(r.label), description: plain(r.flags.filter(f => f !== 'powershell').map(flagLabel).join(' · ')), detail: r.note ? plain(r.note) : undefined, recipe: r,
        })),
        {
          title: action === 'install' ? `Install ${app.name} on ${where}` : `Remove ${app.name} from ${where}`,
          placeHolder: action === 'install' ? 'Choose how to install it' : 'Choose what to remove',
          matchOnDescription: true,
        },
      );
      if (!picked) {
        asked.cancelled = true;
        return undefined;
      }
      recipe = picked.recipe;
      asked.variant = recipe.variantId;
    }
    return {
      ...base,
      script: recipeScript(app, recipe, action, app.source),
      recipe,
      isRecipe: true,
      // the recipe's note is for the Market page: the dialog holds the commands and the warnings
      warnings: [...recipeWarnings(recipe), ...extra],
    };
  }

  /** Asks for the answers a text needs. Undefined when the user pressed Esc: the run is off (`asked.cancelled`). */
  private async askMarks(script: Script, marks: Placeholder[], asked: Asked, o: { powershell: boolean }): Promise<Record<string, string> | undefined> {
    const values: Record<string, string> = {};
    const all = this.context.globalState.get<unknown>(ANSWERS_KEY);
    const remembered = isObject(all) && isObject(all[script.id]) ? (all[script.id] as Record<string, unknown>) : {};
    const todo = marks.filter(p => !asked.answers.has(p.name));
    let n = 0;
    for (const p of marks) {
      const before = asked.answers.get(p.name);
      if (before !== undefined && checkValue(p, before, o) === undefined) {
        values[p.name] = before;
        continue;
      }
      n++;
      // An answer under a name like `db_password` is asked for every time, typed as dots and never kept. Nothing is filled
      // in for it, not the default either: what stands in a box of dots must be what the user typed, because it cannot be read.
      // The default is still there to use: the box left empty means the default, and the prompt says so.
      const secret = isSecretName(p.name);
      const orDefault = secret && !!p.default;
      const meant = (typed: string) => (orDefault && typed === '' ? (p.default as string) : typed);
      const last = remembered[p.name];
      const offered = secret ? '' : typeof last === 'string' && checkValue(p, last, o) === undefined ? last : (p.default ?? '');
      const answer = await vscode.window.showInputBox({
        title: todo.length > 1 ? `${script.name} (${Math.min(n, todo.length)}/${todo.length})` : script.name,
        prompt: markPrompt(p, orDefault),
        value: offered,
        placeHolder: orDefault ? "Leave empty to use the script's default" : p.default && !secret ? `For example ${p.default}` : undefined,
        password: secret,
        ignoreFocusOut: true,
        validateInput: v => checkValue(p, meant(v), o),
      });
      if (answer === undefined || checkValue(p, meant(answer), o) !== undefined) {
        asked.cancelled = true;
        return undefined;
      }
      values[p.name] = meant(answer);
      asked.answers.set(p.name, meant(answer));
    }
    const keep = Object.entries(values).filter(([name]) => !isSecretName(name));
    if (keep.length) {
      const next: Record<string, unknown> = isObject(all) ? { ...all } : {};
      delete next[script.id];
      next[script.id] = { ...remembered, ...Object.fromEntries(keep) };
      const ids = Object.keys(next);
      for (const old of ids.slice(0, Math.max(0, ids.length - 200))) {
        delete next[old];
      }
      await this.context.globalState.update(ANSWERS_KEY, next);
    }
    return values;
  }

  /**
   * Everything about one run on one host, short of doing it: the system, the script, the text
   * with its answers filled in. `detect: false` uses only what is known already. Undefined after
   * telling the user why it cannot run there, or when a question was cancelled (`asked.cancelled`).
   * A message it shows is never waited for: other hosts may be next in line.
   */
  private async plan(target: Target, host: Host | undefined, asked: Asked, o: { detect: boolean; own?: OsInfo }): Promise<Plan | undefined> {
    let alias = '';
    let system: OsInfo | undefined;
    if (host) {
      const name = connectName(host);
      if (!name) {
        this.tellNotConnectable(host);
        return undefined;
      }
      alias = name;
      // the terminal waits for this lookup, so the status bar says what is going on, also when a failure is not worth a message
      if (o.detect) {
        system = await this.detectSystem(host, { quiet: !this.needsSystem(target), progress: true });
      } else {
        await this.checkTarget(host);
        system = this.osOf(host);
      }
    }
    const made = await this.scriptOf(target, host, alias, system, asked);
    if (!made) {
      return undefined;
    }
    const { script } = made;
    if (!host && o.own && pickedByFamily(script)) {
      // a shell on this computer: its system needs no looking up, and no program that finds it out when the script runs
      system = o.own;
    }
    const body = system && !appliesTo(script, system) ? undefined : resolveBody(script, system);
    if (!body) {
      if (system) {
        const pinned = host && this.osPinned(host);
        this.tell(
          vscode.window.showInformationMessage(
            `“${script.name}” is not available for ${osLabel(system)}${alias ? `, which is what ${alias} runs` : ''}.`, ...(host && pinned ? [SET_SYSTEM] : [])),
          pick => (pick === SET_SYSTEM && host ? this.setSystem(host) : undefined),
        );
      } else if (host) {
        this.tell(
          vscode.window.showInformationMessage(
            `“${script.name}” is written for Windows servers only, and the system of ${alias} is not known yet. `
              + 'Look it up with Detect System, or choose it yourself with Set System….',
            DETECT_SYSTEM, SET_SYSTEM),
          pick => (pick === DETECT_SYSTEM ? this.detectSystem(host, { force: true }) : pick === SET_SYSTEM ? this.setSystem(host) : undefined),
        );
      } else {
        void vscode.window.showInformationMessage(`“${script.name}” is written for Windows servers only, and it is not known what this terminal is connected to.`);
      }
      return undefined;
    }
    const marks = findPlaceholders(script, body.text);
    // a text for a Windows server is PowerShell, which reads some characters in an answer in its own way
    const values = await this.askMarks(script, marks, asked, { powershell: system?.family === 'windows' });
    if (!values) {
      return undefined;
    }
    let sshPort = '22';
    let root: boolean | undefined;
    if (host) {
      const eff = await this.effective(host, alias);
      const st = this.state(alias);
      sshPort = eff.port;
      // who the login is, as the last lookup saw it, and only while the host still points at the same server
      root = st.target === eff.key ? (st.priv === 'root' ? true : st.priv === 'sudo' || st.priv === 'sudo-nopasswd' ? false : undefined) : undefined;
    }
    const builtins = { sshPort, root, windows: system?.family === 'windows' };
    const text = fillPlaceholders(body.text, values, builtins);
    // What the dialog and Show Full Script show: a secret answer was typed as dots, and it is not put on screen afterwards
    // either. Only an answer the user typed: a default is part of the script, and is shown like the rest of it.
    const shown = fillPlaceholders(body.text, values, builtins, { maskSecrets: true, defaults: Object.fromEntries(marks.map(p => [p.name, p.default])) });
    return { ...made, host, alias, os: system, key: body.key, text, shown, mode: effectiveRunMode(script, this.runSetting()) };
  }

  private seenKey(p: Plan): string {
    return `${p.alias}\n${p.script.id}\n${crypto.createHash('sha256').update(p.text).digest('hex')}`;
  }

  private mustConfirm(p: Plan): boolean {
    if (p.unsaved) {
      return true;
    }
    return needsConfirm(p.script, this.confirmSetting(), { official: p.official, fromCatalog: p.fromCatalog, seen: this.seen.has(this.seenKey(p)), recipe: p.isRecipe });
  }

  /** Where a text runs, as whom and how it ends: the first lines under the dialog's question, and the head of Show Full Script. */
  private facts(group: Plan[]): string[] {
    const p = group[0];
    const windows = p.os?.family === 'windows';
    const systems = [...new Set(group.map(x => (x.os ? systemText(x.os) : '')))];
    const lines = [group.length === 1 ? `Host: ${p.alias || 'the active terminal'}` : `Hosts: ${group.map(x => x.alias).join(', ')}`];
    if (systems.length === 1 && systems[0]) {
      lines.push(`System: ${systems[0]}`);
    } else if (systems.length === 1) {
      const onServer = p.key === RUNTIME_KEY || (p.isRecipe && !p.recipe);
      lines.push(onServer ? 'System: not detected yet (the right commands are chosen on the server)' : 'System: not detected yet');
    } else {
      lines.push(`Systems: ${systems.map(s => s || 'not detected yet').join('; ')}`);
    }
    if (p.script.runAs) {
      lines.push(`Runs as: ${p.script.runAs} (through sudo)`);
    } else if (p.script.root && !windows && p.key !== 'brew') {
      lines.push('Runs as: root (through sudo, unless you log in as root)');
    }
    lines.push(`Afterwards: ${p.mode === 'stay' ? 'you stay connected' : 'the result is shown and the session ends'}`);
    if (p.origin) {
      lines.push(`From: ${p.origin}`);
    }
    if (p.script.requires?.length) {
      lines.push(`Needs on the server: ${p.script.requires.join(', ')}`);
    }
    return lines;
  }

  /** True when the dialog holds every line of the text that runs, so there is nothing more for Show Full Script to show. */
  private showsAll(p: Plan): boolean {
    return !p.check && previewLines(p.shown, PREVIEW_LINES) === previewLines(p.shown, Number.MAX_SAFE_INTEGER);
  }

  /** What the dialog says under the question: where, as whom, how it ends, the text itself, and the warnings. */
  private detail(group: Plan[], typing = false): string {
    const p = group[0];
    const lines = this.facts(group);
    if (typing) {
      // the dialog comes before typing only for a text that goes into the terminal packed: said here, so the line of
      // letters that appears there is no surprise
      lines.push('In the terminal: one line of base64 (letters and digits). It is the text below, packed so that every shell reads it the same.');
    }
    if (p.check) {
      // "Check if Installed" only reads. The dialog shows the command a person knows (`git --version`), not the program around
      // it that turns its result into "Installed" or "Not installed"; Show Full Script has that one.
      lines.push('', previewLines(p.check, PREVIEW_LINES), '', 'This only looks. It changes nothing on the server.');
    } else {
      lines.push('', previewLines(p.shown, PREVIEW_LINES));
    }
    if (p.shown !== p.text) {
      lines.push('', `(${SECRET_MASK} stands for an answer you typed as a secret.)`);
    }
    const warnings = [...p.warnings];
    if (p.script.danger === 'destructive') {
      warnings.unshift('This is marked as destructive: it can delete data, stop services or restart the server.');
    }
    if (warnings.length) {
      lines.push('', ...warnings.map(w => `• ${w}`));
    }
    return lines.join('\n');
  }

  /**
   * Opens the whole text as a read-only document, so it can be read to the end before it runs.
   * Returns the name the document goes by, for `closePreview`.
   *
   * The question that follows is a list at the top of the window, and it lies over the first lines
   * of the editor. So the document starts with a few comment lines that say where the text will
   * run, and the text itself begins below the list, at any window size.
   */
  private async showFull(group: Plan[], question: string, go: string): Promise<string> {
    const p = group[0];
    // the file name gives the editor the language: shell, or PowerShell for a Windows server
    const title = p.script.name.replace(/[^\w .()-]+/g, ' ').trim() || 'script';
    const name = `/${++this.previewCount}/${title}${p.os?.family === 'windows' ? '.ps1' : '.sh'}`;
    const waits = go === 'Type Into Terminal' ? 'Nothing is typed' : 'Nothing runs';
    const head = [question, ...this.facts(group), '', `The script starts below this line. ${waits} until you choose ${go} at the top.`];
    this.previews.set(name, [...head.map(line => (line ? `# ${line}` : '#')), '', p.shown.endsWith('\n') ? p.shown : p.shown + '\n'].join('\n'));
    for (const old of [...this.previews.keys()].slice(0, Math.max(0, this.previews.size - 20))) {
      this.previews.delete(old);
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.from({ scheme: PREVIEW_SCHEME, path: name }));
    // a tab of its own, not the one tab the editor reuses for previews: closing it afterwards then takes nothing of the user's along
    await vscode.window.showTextDocument(doc, { preview: false });
    return name;
  }

  /** Closes the tab of Show Full Script: the question it was opened for is answered. */
  private async closePreview(name: string): Promise<void> {
    this.previews.delete(name);
    try {
      const tabs = vscode.window.tabGroups.all
        .flatMap(g => g.tabs)
        .filter(t => t.input instanceof vscode.TabInputText && t.input.uri.scheme === PREVIEW_SCHEME && t.input.uri.path === name);
      if (tabs.length) {
        await vscode.window.tabGroups.close(tabs, true);
      }
    } catch (e: any) {
      // the tab then stays open: it is read-only and does nothing
      this.deps.log(`Scripts: the preview of the script could not be closed: ${e?.message ?? e}`);
    }
  }

  /**
   * Shows the command and asks. `verb` is what goes ahead; an app of the Market names its own button (Install, Uninstall, Check).
   * `never` is the answer of Don't Ask Again: go ahead, and no question before typing from now on. Only the question about
   * typing offers it, so a run never gets that answer.
   */
  private async confirm(group: Plan[], verb: 'Run' | 'Type Into Terminal'): Promise<'yes' | 'no' | 'never'> {
    const p = group[0];
    const where = group.length === 1 ? p.alias || 'the active terminal' : `${group.length} hosts`;
    const name = p.script.name;
    const act = verb === 'Run' ? p.app : undefined;
    const go = act ? { install: 'Install', uninstall: 'Uninstall', check: 'Check' }[act.action] : verb;
    // a terminal that is not known to belong to a host has no name to go by
    const into = group.length === 1 && !p.alias ? 'into the active terminal' : `into the terminal of ${where}`;
    const question = verb !== 'Run' ? `Type “${name}” ${into}?`
      : act?.action === 'check' ? `Check if ${act.name} is installed on ${where}?`
      : act ? `${go} ${act.name} ${act.action === 'uninstall' ? 'from' : 'on'} ${where}?`
      : `Run “${name}” on ${where}?`;
    const full = 'Show Full Script';
    const typing = verb !== 'Run';
    // Show Full Script is offered only when there is more to read than the dialog holds
    const pick = await vscode.window.showWarningMessage(
      question, { modal: true, detail: this.detail(group, typing) }, go, ...(typing ? [DONT_ASK] : []), ...(this.showsAll(p) ? [] : [full]));
    if (pick !== full) {
      return pick === go ? 'yes' : typing && pick === DONT_ASK ? 'never' : 'no';
    }
    const preview = await this.showFull(group, question, go);
    try {
      // asked again in a way that leaves the editor free: a dialog would keep the script from being scrolled
      type Item = vscode.QuickPickItem & { go: 'yes' | 'no' | 'never' };
      const again = await vscode.window.showQuickPick<Item>(
        [
          { label: `$(play) ${go}`, description: typing ? into : `${act?.action === 'uninstall' ? 'from' : 'on'} ${where}`, go: 'yes' },
          ...(typing ? [{ label: `$(check-all) ${DONT_ASK}`, description: 'type it, and type scripts without this question from now on', go: 'never' as const }] : []),
          { label: '$(close) Cancel', go: 'no' },
        ],
        { title: question, placeHolder: 'Read the script in the editor, then choose', ignoreFocusOut: true },
      );
      return again?.go ?? 'no';
    } finally {
      await this.closePreview(preview);
    }
  }

  /**
   * The run itself, for one or more hosts: plan each, ask once per distinct text, then open the
   * terminals. A host the script cannot run on is left out (after saying why) and the others go
   * on. Esc at any question calls the whole run off: nothing is asked again for the next host, and
   * no terminal opens anywhere.
   */
  private async runOn(target: Target, hosts: Host[]): Promise<void> {
    if (!hosts.length) {
      return;
    }
    const asked: Asked = { answers: new Map() };
    const plans: Plan[] = [];
    if (hosts.length > 1) {
      // several hosts: their systems are looked up side by side first (two at a time), and written in one go
      await this.detectSystems(hosts, { quiet: true, progress: true });
    }
    for (const h of hosts) {
      const p = await this.plan(target, this.fresh(h), asked, { detect: true });
      if (asked.cancelled) {
        return;
      }
      if (p) {
        plans.push(p);
      }
    }
    const groups = new Map<string, Plan[]>();
    for (const p of plans) {
      const key = `${p.script.id}\n${p.mode}\n${p.text}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    // every question first, then every terminal: a "no" to the second text must not find the first one running already
    for (const group of groups.values()) {
      if (!group.some(p => this.mustConfirm(p))) {
        continue;
      }
      // only a plain yes runs: the setting about typing has no say here
      if ((await this.confirm(group, 'Run')) !== 'yes') {
        return;
      }
      for (const p of group) {
        this.shown.add(this.seenKey(p));
      }
    }
    for (const p of plans) {
      await this.open(p, target);
    }
  }

  /** Opens the terminal that runs a plan: ssh gets the line as one argument, so no local shell ever reads it. */
  private async open(p: Plan, target: Target): Promise<void> {
    const host = p.host;
    if (!host) {
      return;
    }
    const family = p.os?.family ?? 'unknown';
    const folder = (host.attrs.folder ?? '').trim();
    const cd = p.mode === 'stay' && family !== 'windows' && folder && !folderProblem(folder) ? folder : undefined;
    let args: string[];
    try {
      const line = runLine(p.text, { mode: p.mode, family, root: p.script.root, runAs: p.script.runAs, brew: p.key === 'brew', cd });
      const problem = lineProblem(line, process.platform, p.os);
      if (problem) {
        void vscode.window.showWarningMessage(problem);
        return;
      }
      const eff = await this.effective(host, p.alias);
      args = sshArgs(p.alias, this.store.sshConfigFile, line, { remoteCommandNone: eff.remoteCommand });
    } catch (e: any) {
      void vscode.window.showWarningMessage(String(e?.message ?? e));
      return;
    }
    // the script first: two terminals to one host are then told apart in the terminal list, which cuts a long name at its end
    const name = `${p.script.name} · ${p.alias}`;
    let term: vscode.Terminal | undefined;
    if (vscode.env.remoteName) {
      // In a window that is itself connected to a remote, a new terminal would open ON that remote.
      // The config and the keys are on this computer, so the command is typed into a local terminal.
      const typed = this.typedLine(args);
      if (!typed.line) {
        void vscode.window.showWarningMessage(typed.problem ?? 'This cannot be started from a remote window. Open a local window and run it there.');
        return;
      }
      const before = new Set(vscode.window.terminals);
      await vscode.commands.executeCommand('workbench.action.terminal.newLocal');
      const fresh = vscode.window.terminals.find(t => !before.has(t));
      if (fresh) {
        this.noteLocalTerminal(fresh);
      }
      term = fresh ?? vscode.window.activeTerminal;
      term?.show();
      term?.sendText(typed.line);
      if (term) {
        this.deps.terminalShown?.();
      }
    } else {
      // isTransient: a terminal that is brought back after a restart would run its program again, and with it the script
      // a system without /bin/sh gets ssh itself, as a Windows computer does
      const program = terminalProgram(args, fs.existsSync('/bin/sh') ? process.platform : 'win32');
      term = vscode.window.createTerminal({ name, ...program, iconPath: new vscode.ThemeIcon('zap'), isTransient: true });
      this.sshItself.add(term);
      term.show();
      this.deps.terminalShown?.();
    }
    if (term && p.mode === 'stay') {
      // it stays a session on that host; one that closes after the script is not a place to type into
      this.noteTerminal(term, p.alias);
    }
    this.seen.add(this.seenKey(p));
    await this.noteRecent(p, target);
    if (term) {
      await this.connecting(p.alias);
    }
    this.deps.noteConnected(host);
  }

  /**
   * The line to type into a local terminal so that it starts ssh with `args`, for a window that is
   * connected to a remote.
   *
   * The whole command cannot be typed there: the new terminal's shell is still starting, and until
   * it is ready the terminal keeps only the first 1023 characters of a line on a Mac (4095 on
   * Linux). The rest would be dropped, or ssh would start with a script that has a hole in it. So
   * the command is written to a small file in a folder of its own that only this user can read,
   * and what is typed is `sh <file>`. The file removes itself when it starts; the folder goes
   * after a few minutes, or when the extension stops.
   *
   * A Windows computer has no `sh`: there the command is typed whole, as far as cmd.exe can read it.
   */
  private typedLine(args: string[]): { line?: string; problem?: string } {
    const whole = localCommandLine(args);
    const unsafe = 'This cannot be started from a remote window: the host name or the path of the config file holds a character '
      + 'that cannot be typed safely. Open a local window and run it there.';
    if (process.platform === 'win32') {
      if (!whole) {
        return { problem: unsafe };
      }
      return whole.length > WINDOWS_TYPED_MAX
        ? { problem: 'This script is too long to start from a remote window on a Windows computer. Open a local window and run it there.' }
        : { line: whole };
    }
    let dir: string | undefined;
    try {
      // mkdtemp makes the folder for this user only
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scm-'));
      const file = path.join(dir, 'run');
      const line = localShLine(file);
      if (line) {
        fs.writeFileSync(file, localLauncherFile(args), { mode: 0o600 });
        const timer = setTimeout(() => this.dropLauncher(dir as string), LAUNCHER_KEEP_MS);
        timer.unref?.();
        this.launchers.set(dir, timer);
        return { line };
      }
    } catch (e: any) {
      this.deps.log(`Scripts: could not write the command for the local terminal to a file: ${e?.message ?? e}`);
    }
    if (dir) {
      this.dropLauncher(dir);
    }
    // the folder for temporary files cannot be used (or its path cannot be typed): a short command is still typed whole
    if (whole && whole.length <= LOCAL_TYPED_MAX) {
      return { line: whole };
    }
    return {
      problem: whole
        ? 'This script could not be started from a remote window: the folder for temporary files on this computer cannot be used, '
          + 'and the command is too long to type. Open a local window and run it there.'
        : unsafe,
    };
  }

  /** Removes the folder of a typed line, with the file when the terminal never ran it. */
  private dropLauncher(dir: string): void {
    clearTimeout(this.launchers.get(dir));
    this.launchers.delete(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // it holds nothing a later run could trip over
    }
  }

  private async noteRecent(p: Plan, target: Target): Promise<void> {
    if (target.kind === 'app' || !p.alias) {
      // installing an app is not something to offer again in "Recent"
      return;
    }
    const runs = this.context.globalState.get<RecentRun[]>(RECENT_KEY);
    await this.context.globalState.update(RECENT_KEY, noteRun(Array.isArray(runs) ? runs : [], p.script.id, p.alias, Date.now()));
    this.recentChanged.fire();
  }

  /** `copy`: the text for a host's system (or for any system), with its answers filled in, on the clipboard. Nothing is looked up for it. */
  private async copy(target: Target, host: Host | undefined): Promise<void> {
    const p = await this.plan(target, host && connectName(host) ? this.fresh(host) : undefined, { answers: new Map() }, { detect: false });
    if (!p) {
      return;
    }
    await vscode.env.clipboard.writeText(p.text);
    vscode.window.setStatusBarMessage(`Copied: ${firstLine({ ...p.script, body: p.shown, variants: undefined }, 60)}`, 2500);
  }

  /**
   * `paste`: types the script into an open session without pressing Enter. With hosts given, into
   * each one's open terminal; without, into the active terminal when it is a host's (in a
   * Remote-SSH window a shell of the window is its host's). A terminal
   * that is not known to be a session on a host is never typed into without asking, unless the
   * user switched that question off (`scripts.askBeforeTyping`): then the active terminal gets the
   * text as it is. Typing never turns into running: where there is nothing to type into, the user
   * is asked first, whatever that setting says.
   */
  private async paste(target: Target, hosts: Host[]): Promise<void> {
    const asked: Asked = { answers: new Map() };
    const run = 'Run in a New Terminal';
    if (hosts.length) {
      for (const h of hosts) {
        const host = this.fresh(h);
        const alias = connectName(host);
        if (!alias) {
          this.tellNotConnectable(host);
          continue;
        }
        const { terminal, several } = await this.terminalOf(alias);
        if (terminal) {
          await this.pasteInto(target, host, terminal, asked);
          if (asked.cancelled) {
            // Esc at a question: not asked again for the next host
            return;
          }
          continue;
        }
        if (several) {
          // which of the window's shells is meant is the user's to say
          this.tell(vscode.window.showInformationMessage(`This window has more than one terminal on ${alias}. Click into the one to type into, then try again.`));
          continue;
        }
        // not waited for: the next host's terminal is typed into meanwhile
        this.tell(vscode.window.showInformationMessage(`There is no open terminal to ${alias} to type into.`, run, CONNECT), pick => {
          if (pick === run) {
            return this.runOn(target, [host]);
          }
          return pick === CONNECT ? vscode.commands.executeCommand('sshManager.connectTerminal', { type: 'host', host }) : undefined;
        });
      }
      return;
    }
    const pickHost = 'Run on a Host…';
    const known = this.target();
    const alias = known ? connectName(known.host) : undefined;
    if (known && (await this.stillOnHost(known.terminal, alias ?? ''))) {
      await this.pasteInto(target, known.host, known.terminal, asked);
      return;
    }
    const active = vscode.window.activeTerminal;
    if (!active || active.exitStatus !== undefined) {
      // no terminal at all: there is nothing to type into. Running is another thing than typing, so it is offered, never done by itself.
      const pick = await vscode.window.showInformationMessage('No terminal is open to type into. Run the script on a host instead?', pickHost);
      if (pick === pickHost) {
        await this.runOn(target, await this.pickRunHost(true));
      }
      return;
    }
    if (!this.askBeforeTyping()) {
      // the user said so: a click types, and Enter is theirs to press
      await this.pasteInto(target, undefined, active, asked);
      return;
    }
    const anyway = 'Type Into the Active Terminal Anyway';
    const pick = await vscode.window.showWarningMessage(
      // a terminal that was a session until ssh ended in it is a shell on this computer now
      known && alias ? `The active terminal is not connected to ${alias} now.` : 'The active terminal was not opened to a host from here.',
      {
        modal: true,
        detail: (known ? 'ssh is not running in it' : 'It is not known what it is connected to')
          + ', so the script is not typed into it by itself. '
          + 'Run the script on a host you pick, or type it into this terminal if you know it is the right place. '
          + `Typing never presses Enter. “${DONT_ASK}” types it, and from then on a script is typed without a question first.`,
      },
      pickHost, anyway, DONT_ASK,
    );
    if (pick === pickHost) {
      await this.runOn(target, await this.pickRunHost(true));
    } else if (pick === anyway) {
      await this.pasteInto(target, undefined, active, asked);
    } else if (pick === DONT_ASK) {
      // this click is answered with it too: the text of a packed line is not asked about either. The setting is written
      // where the text is typed, so a click that types nothing (Esc at a question of the script, a script that cannot
      // be typed here) leaves the question on.
      await this.pasteInto(target, undefined, active, asked, { never: true });
    }
  }

  /**
   * Don't Ask Again: writes `scripts.askBeforeTyping: false` to the user settings, and says once where the question is
   * switched back on. The message is not waited for: the script is typed meanwhile.
   */
  private async stopAskingBeforeTyping(): Promise<void> {
    try {
      await this.cfg.update('scripts.askBeforeTyping', false, vscode.ConfigurationTarget.Global);
    } catch (e: any) {
      // the question then comes again the next time
      void vscode.window.showErrorMessage(`SSH Config Manager: could not save the setting: ${e?.message ?? e}`);
      return;
    }
    const settings = 'Open Settings';
    this.tell(
      vscode.window.showInformationMessage(
        'Scripts are now typed into the terminal without a question first. You can switch the question back on in Settings → Scripts & Market.', settings),
      pick => (pick === settings ? vscode.commands.executeCommand('sshManager.settingsPage', 'scripts') : undefined),
    );
  }

  /**
   * `never`: the user just chose Don't Ask Again for this very click, so nothing more is asked about typing it, and the
   * setting is switched off once it is known that there is something to type.
   */
  private async pasteInto(target: Target, host: Host | undefined, terminal: vscode.Terminal, asked: Asked, o: { never?: boolean; notOwn?: boolean } = {}): Promise<void> {
    const own = host || o.notOwn ? undefined : await this.ownSystem(terminal);
    const p = await this.plan(target, host, asked, { detect: true, own });
    if (!p) {
      return;
    }
    // the text was picked for this computer's system because the terminal's own shell stood at its prompt: `stillOwn`
    // asks once more right before the text is typed, since a question may have been open for a while in between
    const stillOwn = async () => !own || p.os !== own || !!(await this.ownSystem(terminal));
    // The shell that reads the line: the login shell that the lookup saw, for a session that was opened from here. A
    // terminal of a Remote-SSH window runs the shell of VS Code's terminal profile for that server instead, so there it
    // is the terminal that tells (and when it does not, no shell is given: the line is then made for any of them).
    const ofWindow = !!host && !this.terminals.has(terminal) && this.onWindowHost(terminal);
    const shell = ofWindow ? (terminalShell(terminal.creationOptions, (terminal as { state?: unknown }).state) ?? '') : p.os?.shell;
    let line: string;
    try {
      // A prompt for an AI assistant is words, not a script: it goes in as plain text that can be read, the words alone
      // or behind the command of the assistant the settings name. Nothing of it is packed.
      // A copy of a prompt that was saved with "Add to My Scripts" is a script like any other in the file: it is known
      // again by its text, as long as that is still the command that was made for the prompt.
      const prompt = p.script.prompt ?? promptOfCommand(p.script.body);
      line = prompt !== undefined
        ? promptLine(prompt, this.assistant())
        : sessionLine(p.text, { family: p.os?.family ?? 'unknown', root: p.script.root, runAs: p.script.runAs, brew: p.key === 'brew', shell });
    } catch (e: any) {
      void vscode.window.showWarningMessage(String(e?.message ?? e));
      return;
    }
    if (Buffer.byteLength(line, 'utf8') > sessionLineMax(p.os && shell !== undefined ? { ...p.os, shell } : p.os)) {
      const run = 'Run in a New Terminal';
      this.tell(
        vscode.window.showInformationMessage(
          `“${p.script.name}” is too long to type into an open session.${host ? ' It can run in a new terminal instead.' : ''}`, ...(host ? [run] : [])),
        pick => (pick === run && host ? this.runOn(target, [host]) : undefined),
      );
      return;
    }
    // A line the user can read needs no dialog: nothing runs until Enter is pressed. The packed form cannot be read in the
    // terminal, so its text is shown first: until a dialog has shown it on this host in this session whatever the script is
    // marked as (a run that needed no dialog does not count), and after that by the usual rule. Only "never" leaves it out
    // for the user's own scripts, as it does for a run.
    // With `scripts.askBeforeTyping` off that dialog is left out too: the user chose to have the text typed and to look at
    // it, or not, before pressing Enter.
    // a few plain commands joined into one line read as they are too
    const readable = !isPackedLine(line);
    // typed without the dialog it would have had
    let unshown = false;
    // Don't Ask Again, from the question about the terminal or from the one about the text
    let never = o.never === true;
    if (!readable) {
      const first = this.confirmSetting() !== 'never' && !this.shown.has(this.seenKey(p));
      if (first || this.mustConfirm(p)) {
        if (never || !this.askBeforeTyping()) {
          unshown = true;
        } else {
          const answer = await this.confirm([p], 'Type Into Terminal');
          if (answer === 'no') {
            asked.cancelled = true;
            return;
          }
          this.shown.add(this.seenKey(p));
          never = answer === 'never';
        }
      }
    }
    if (!(await stillOwn())) {
      // something was started in the terminal meanwhile (an ssh, say): what it is connected to is not known any more, so
      // the text is made anew for a system that is not known. The answers that were given are kept.
      return this.pasteInto(target, host, terminal, asked, { ...o, never, notOwn: true });
    }
    if (never) {
      // only now: from here on the text is typed
      await this.stopAskingBeforeTyping();
    }
    terminal.show();
    terminal.sendText(line, false);
    this.deps.terminalShown?.();
    if (!readable) {
      if (!unshown) {
        // A text that no dialog showed does not count as seen: a later Run of it on this host asks as if it was never
        // typed. Switching the question about typing off never takes a question away from running.
        this.seen.add(this.seenKey(p));
      }
      // what stands in the terminal now tells nothing by itself
      vscode.window.setStatusBarMessage(`“${p.script.name}” was typed as one line of base64. Press Enter in the terminal to run it.`, 6000);
      this.notePacked(p);
    }
    await this.noteRecent(p, target);
  }

  /**
   * After a text went into the terminal packed: says what the line of letters is, once per session of the editor, with
   * the text itself one click away. A line nobody can read is a fair thing to distrust, so it is not left unexplained.
   * "Don't Show Again" is kept for this computer.
   */
  /** Setting `market.assistant`: what a prompt of the Market is put into a terminal as, and which assistant a Run starts. */
  assistant(): PromptAssistant {
    return promptAssistant(this.cfg.get<unknown>('market.assistant'));
  }

  private notePacked(p: Plan): void {
    if (this.packedTold || this.context.globalState.get<boolean>(PACKED_NOTE_OFF_KEY) === true) {
      return;
    }
    this.packedTold = true;
    const show = 'Show Its Text';
    const never = "Don't Show Again";
    this.tell(
      vscode.window.showInformationMessage(
        `What was typed is “${p.script.name}” as one line of base64: the same text in letters and digits, which every shell hands on unchanged. `
          + 'Nothing is added or hidden, and nothing runs until you press Enter.', show, never),
      async pick => {
        if (pick === show) {
          const doc = await vscode.workspace.openTextDocument({ content: `# ${p.script.name}\n# ${PACKED_NOTE}\n\n${p.shown.endsWith('\n') ? p.shown : p.shown + '\n'}`, language: p.os?.family === 'windows' ? 'powershell' : 'shellscript' });
          await vscode.window.showTextDocument(doc, { preview: false });
        } else if (pick === never) {
          await this.context.globalState.update(PACKED_NOTE_OFF_KEY, true);
        }
      },
    );
  }

  // ================================================================ (5) the host's list

  private pick<T>(o: {
    title: string;
    placeHolder?: string;
    items: Row<T>[];
    back?: boolean;
    /** called once the list is on screen, to fill in what is still being looked up; `open()` is false after it closed */
    live?: (qp: vscode.QuickPick<Row<T>>, open: () => boolean) => void;
  }): Promise<Picked<T>> {
    return new Promise<Picked<T>>(resolve => {
      const qp = vscode.window.createQuickPick<Row<T>>();
      let result: Picked<T>;
      let open = true;
      qp.title = o.title;
      qp.placeholder = o.placeHolder;
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;
      qp.items = o.items;
      if (o.back) {
        qp.buttons = [vscode.QuickInputButtons.Back];
      }
      const done = (r: Picked<T>) => {
        result = r;
        qp.hide();
      };
      qp.onDidTriggerButton(b => {
        if (b === vscode.QuickInputButtons.Back) {
          done('back');
        }
      });
      qp.onDidTriggerItemButton(e => {
        if (e.item.value !== undefined) {
          done({ value: e.item.value, button: e.button.tooltip });
        }
      });
      qp.onDidAccept(() => {
        const item = qp.selectedItems[0] ?? qp.activeItems[0];
        if (item?.value !== undefined) {
          done({ value: item.value });
        }
      });
      qp.onDidHide(() => {
        open = false;
        qp.dispose();
        resolve(result);
      });
      qp.show();
      o.live?.(qp, () => open);
    });
  }

  /** The line under a row that is not from the official catalog. The words come first: a long name cannot push them out of sight. */
  private uncheckedNote(source: string): string {
    const label = this.knownCatalog()?.sources.find(s => s.id === source)?.label;
    return `Not checked · from ${label ? plain(label) : 'a catalog you added'}`;
  }

  private scriptRow(s: Script, system: OsInfo | undefined, own: boolean): Row<MenuAction> {
    // a command of a catalog the user added, or a copy of one: its name is the catalog's, and it says where it is from
    const unchecked = isUncheckedCopy(s);
    return {
      label: own && !unchecked ? s.name : plain(s.name),
      description: system && !appliesTo(s, system) ? `not for ${osLabel(system)}` : own && !unchecked ? firstLine(s, 70) : plain(firstLine(s, 70)),
      // which catalog is only said for a command straight from it: a copy does not know the catalog's name
      ...(unchecked ? { detail: own ? 'Not checked · a copy from a catalog you added' : this.uncheckedNote(s.source?.catalog ?? '') } : {}),
      value: { do: 'script', id: s.id },
      buttons: own ? [button('edit', EDIT), button('terminal', PASTE), button('copy', COPY)] : [button('terminal', PASTE), button('copy', COPY)],
    };
  }

  /**
   * The rows of the host's list. `everyRow` is for filling in a list that is on screen: no row is
   * left out or added, so nothing moves under the user's hand. A script that does not fit the
   * system stays and says so, and the Detect System row stays as "look again".
   */
  private menuItems(one: Host | undefined, system: OsInfo | undefined, o: { everyRow?: boolean } = {}): Row<MenuAction>[] {
    const { favorites, recent, all } = this.hostList(one, system, o);
    const own = new Set(all.map(s => s.id));
    const items: Row<MenuAction>[] = [];
    if (favorites.length) {
      items.push(separator('Favorites'), ...favorites.map(s => this.scriptRow(s, system, true)));
    }
    if (recent.length) {
      items.push(separator('Recent'), ...recent.map(s => this.scriptRow(s, system, own.has(s.id))));
    }
    items.push(
      separator(),
      { label: '$(list-unordered) Show All Scripts…', description: all.length ? plural(all.length, 'script') : 'none yet', value: { do: 'all' } },
      { label: '$(cloud-download) Install an App…', value: { do: 'install' } },
      { label: '$(library) Ready-Made Commands…', value: { do: 'commands' } },
      separator(),
      { label: '$(extensions) Browse the Market', value: { do: 'market' } },
      { label: '$(add) New Script…', value: { do: 'new' } },
    );
    if (one && (!system || o.everyRow)) {
      items.push({ label: '$(search) Detect System', description: 'Logs in once and asks the server what it runs', value: { do: 'detect' } });
    }
    return items;
  }

  private menuPlaceholder(one: Host | undefined, system: OsInfo | undefined, count: number): string {
    if (!one) {
      return `${count} hosts: a terminal opens for each`;
    }
    if (system) {
      return systemText(system) + (this.osPinned(one) ? ' (set by hand)' : '');
    }
    return this.storedOs(one) ? 'System not known: this host points at another server now' : 'System not detected yet';
  }

  /**
   * The list for one host (or a selection): favorites, recently run scripts, and the ways on to
   * every script, to installing an app and to the ready-made commands. Without hosts it asks for one.
   */
  async showHostMenu(hosts: Host[]): Promise<void> {
    try {
      const list = await this.menuHosts(hosts);
      if (!list.length) {
        return;
      }
      let look = await this.openingList(list);
      for (;;) {
        const current = list.map(h => this.fresh(h));
        const one = current.length === 1 ? current[0] : undefined;
        const system = one ? this.osOf(one) : undefined;
        const picked = await this.pick<MenuAction>({
          title: one ? `Run on ${connectName(one)}` : `Run on ${current.length} hosts`,
          placeHolder: this.menuPlaceholder(one, system, current.length),
          items: this.menuItems(one, system),
          live: look && one ? (qp, open) => {
            qp.busy = true;
            void this.detectSystem(one, { quiet: true }).then(found => {
              if (!open()) {
                return;
              }
              qp.busy = false;
              if (!found) {
                return;
              }
              const host = this.fresh(one);
              qp.placeholder = this.menuPlaceholder(host, found, 1);
              // The user may be on a row already, about to press Enter. An editor puts the highlight back on the first row
              // whenever a list gets new rows, and the first row is a script. So the rows stay where they are (only what
              // they say changes) and the highlight is put back on the row it was on.
              const before = qp.items;
              const next = this.menuItems(host, found, { everyRow: true });
              const same = next.length === before.length && next.every((row, i) => row.label === before[i].label && row.kind === before[i].kind);
              if (!same || next.every((row, i) => row.description === before[i].description && row.detail === before[i].detail)) {
                // the scripts changed meanwhile, or there is nothing new to say: the line above the list says the system
                return;
              }
              const at = qp.activeItems.length ? before.indexOf(qp.activeItems[0]) : -1;
              qp.keepScrollPosition = true;
              qp.items = next;
              if (at >= 0) {
                qp.activeItems = [next[at]];
              }
            }, (e: any) => {
              qp.busy = false;
              this.deps.log(`Scripts: ${e?.stack ?? e}`);
            });
          } : undefined,
        });
        look = false;
        if (!picked || picked === 'back') {
          return;
        }
        const action = picked.value;
        let back: 'back' | void = undefined;
        switch (action.do) {
          case 'script':
            await this.rowAction({ id: action.id }, current, picked.button);
            return;
          case 'all':
            // the system may have been found while the first list was open
            back = await this.pickScript(current, one ? this.osOf(this.fresh(one)) : undefined);
            break;
          case 'install':
            back = await this.pickApp(current, true);
            break;
          case 'commands':
            back = await this.pickCommand(current, true);
            break;
          case 'market':
            this.requestMarket.fire({ host: one ? connectName(one) : undefined });
            return;
          case 'new':
            this.requestEdit.fire({ create: {} });
            return;
          case 'detect':
            if (one) {
              // the list opens again and names the system above its rows: a note in the status bar is enough
              await this.detectSystem(one, { force: true, result: 'status' });
            }
            back = 'back';
            break;
        }
        if (back !== 'back') {
          return;
        }
      }
    } catch (e: any) {
      this.deps.log(`Scripts: the host's list failed: ${e?.stack ?? e}`);
      void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`);
    }
  }

  /**
   * What opening a host's list does before its rows are drawn. True when the host's system is
   * to be looked up now, in the background: one host, system not known, and the setting allows it.
   */
  private async openingList(list: Host[]): Promise<boolean> {
    if (list.length === 1) {
      // a system that was looked up before the host's address was changed belongs to another server: it must not choose the rows
      await this.checkTarget(list[0]);
    }
    // opening the list is the moment the system is looked up, in the background, when it is not known yet
    const look = list.length === 1 && !this.osOf(list[0]) && this.detectMode() === 'auto';
    // A script in "Recent" that comes from the catalog needs the catalog to be shown. Opening this list never asks the
    // network, neither the extension's repository nor an address of the user's own: only files on this computer are read
    // for it. A row from a catalog at an address comes once the Market or one of its lists was opened.
    const runs = this.context.globalState.get<RecentRun[]>(RECENT_KEY);
    if (Array.isArray(runs) && runs.some(r => typeof r?.id === 'string' && !!parseCatalogScriptId(r.id)) && !this.catalog.peek()) {
      this.localCatalog = await this.catalog.getLocal();
    }
    return look;
  }

  /**
   * "Show Scripts Here" on a host of the Hosts panel: the same moment as opening its Run Script…
   * list, so the same things happen and no more. False when the host cannot be connected to (it says why).
   * The lookup of the system is not waited for: the rows follow when it is known (`onDidChangeSystems`).
   */
  async openHostRows(h: Host): Promise<boolean> {
    try {
      const [host] = await this.menuHosts([h]);
      if (!host) {
        return false;
      }
      if (await this.openingList([host])) {
        void this.detectSystem(host, { quiet: true }).then(undefined, (e: any) => this.deps.log(`Scripts: ${e?.stack ?? e}`));
      }
      return true;
    } catch (e: any) {
      this.deps.log(`Scripts: the host's scripts could not be shown: ${e?.stack ?? e}`);
      void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`);
      return false;
    }
  }

  /**
   * What a host's list offers: the favorites and the scripts run last that fit `system`, and every
   * script of the user's. The Run Script… list and the rows under a host in the Hosts panel both
   * come from here. `one` is undefined for a selection of hosts.
   */
  hostList(one: Host | undefined, system: OsInfo | undefined, o: { everyRow?: boolean } = {}): HostScripts {
    const all = this.scripts();
    const { runs, pool } = this.recentPool(all);
    const fits = (s: Script) => !!o.everyRow || appliesTo(s, system);
    return { ...offeredFirst(all, pool, runs, one ? connectName(one) : undefined, this.recentCount(), fits), all };
  }

  /** The hosts a list is for: the ones given that can be connected to, or one the user picks. */
  private async menuHosts(hosts: Host[]): Promise<Host[]> {
    let list = hosts.filter(h => !!h);
    if (!list.length) {
      const h = await this.deps.pickHost(undefined);
      list = h ? [h] : [];
    }
    const usable = list.filter(h => connectName(h));
    if (list.length && !usable.length) {
      this.tellNotConnectable(list[0]);
    }
    return usable;
  }

  /** What a row of a list does: run it, or what the button on it says. */
  private async rowAction(ref: { id: string }, hosts: Host[], pressed: string | undefined): Promise<void> {
    if (pressed === EDIT) {
      this.requestEdit.fire({ id: ref.id });
    } else if (pressed === PASTE) {
      await this.run(ref, { hosts, how: 'paste' });
    } else if (pressed === COPY) {
      await this.run(ref, { hosts: hosts.slice(0, 1), how: 'copy' });
    } else if (pressed === ADD) {
      const parsed = parseCatalogScriptId(ref.id);
      if (parsed?.kind === 'command') {
        await this.addToScripts({ commandId: parsed.commandId });
      }
    } else {
      await this.runOnHosts(ref, hosts);
    }
  }

  /** Every script, folder by folder. */
  private async pickScript(hosts: Host[], system: OsInfo | undefined): Promise<'back' | void> {
    const groups = groupScripts(this.scripts());
    const items: Row<MenuAction>[] = [];
    if (groups.loose.length) {
      items.push(...(groups.folders.length ? [separator<MenuAction>('Not in a folder')] : []), ...groups.loose.map(s => this.scriptRow(s, system, true)));
    }
    for (const folder of groups.folders) {
      items.push(separator(folder.name), ...folder.scripts.map(s => this.scriptRow(s, system, true)));
    }
    if (!items.length) {
      items.push({ label: '$(add) New Script…', value: { do: 'new' } }, { label: '$(extensions) Browse the Market', value: { do: 'market' } });
    }
    const where = hosts.length === 1 ? connectName(hosts[0]) : `${hosts.length} hosts`;
    const picked = await this.pick<MenuAction>({
      title: `Run on ${where}`,
      placeHolder: this.scripts().length ? 'Choose a script to run' : 'No scripts yet',
      items,
      back: true,
    });
    if (!picked || picked === 'back') {
      return picked;
    }
    if (picked.value.do === 'script') {
      await this.rowAction({ id: picked.value.id }, hosts, picked.button);
    } else if (picked.value.do === 'new') {
      this.requestEdit.fire({ create: {} });
    } else {
      this.requestMarket.fire({ host: hosts.length === 1 ? connectName(hosts[0]) : undefined });
    }
  }

  /** The apps of the catalog that can be installed on the host's system, by category. */
  private async pickApp(hosts: Host[], back: boolean): Promise<'back' | void> {
    const one = hosts.length === 1 ? hosts[0] : undefined;
    // the list depends on the system, so this waits for the lookup the first time
    const system = one ? await this.detectSystem(one) : undefined;
    const merged = await this.catalog.get();
    const apps = merged.apps.filter(a => appSupports(a, system));
    const items: Row<string>[] = [];
    for (const category of merged.categories) {
      const inIt = apps.filter(a => a.category === category.id);
      if (inIt.length) {
        items.push(separator(plain(category.title)), ...inIt.map((a): Row<string> => ({
          label: plain(a.name),
          description: plain(a.description),
          ...(a.official ? {} : { detail: this.uncheckedNote(a.source) }),
          value: a.id,
          buttons: [button('extensions', MARKET)],
        })));
      }
    }
    const where = one ? connectName(one) : `${hosts.length} hosts`;
    let placeHolder = system ? `Apps for ${systemText(system)}` : one ? 'System not detected yet: the package manager is found on the server' : 'Choose an app to install';
    if (!items.length) {
      placeHolder = system && !system.pmSupported ? `Apps are not installed the usual way on ${osLabel(system)}.` : 'The catalog has no app for this system.';
      items.push({ label: '$(extensions) Browse the Market', value: '' });
    }
    const picked = await this.pick<string>({ title: `Install an app on ${where}`, placeHolder, items, back });
    if (!picked || picked === 'back') {
      return picked;
    }
    if (!picked.value || picked.button === MARKET) {
      this.requestMarket.fire({ host: one ? connectName(one) : undefined, ...(picked.value ? { app: picked.value } : {}) });
      return;
    }
    const app = findApp(merged, picked.value);
    if (app) {
      await this.runOn({ kind: 'app', app, action: 'install' }, hosts);
    }
  }

  /** The ready-made commands of the catalog that fit the host's system, by pack. */
  private async pickCommand(hosts: Host[], back: boolean): Promise<'back' | void> {
    const one = hosts.length === 1 ? hosts[0] : undefined;
    // the list waits for this, so the status bar says so; a failure is not worth a message here
    const system = one ? await this.detectSystem(one, { quiet: true, progress: true }) : undefined;
    // the repository is asked for an update when the Market or the list of apps is opened, not for this list
    const merged = await this.catalog.get({ update: false });
    const commands = merged.commands.filter(c => commandSupports(c, system));
    const items: Row<string>[] = [];
    for (const pack of merged.packs) {
      const inIt = commands.filter(c => c.pack === pack.id);
      if (inIt.length) {
        // a pack of prompts for an AI assistant can have the name of a pack of commands
        items.push(separator(plain(inIt.every(c => c.prompt !== undefined) ? `AI prompts: ${pack.title}` : pack.title)), ...inIt.map((c): Row<string> => ({
          label: plain(c.title),
          description: plain(c.description),
          ...(c.official ? {} : { detail: this.uncheckedNote(c.source) }),
          value: commandScript(c, c.source).id,
          buttons: [button('terminal', PASTE), button('copy', COPY), button('add', ADD)],
        })));
      }
    }
    const where = one ? connectName(one) : `${hosts.length} hosts`;
    const picked = await this.pick<string>({
      title: `Run on ${where}`,
      placeHolder: items.length ? (system ? `Commands for ${systemText(system)}` : 'Choose a command to run') : 'The catalog has no command for this system.',
      items,
      back,
    });
    if (!picked || picked === 'back') {
      return picked;
    }
    await this.rowAction({ id: picked.value }, hosts, picked.button);
  }

  /**
   * "Install an App…" for a host (or a selection): the apps that fit its system, then the way to
   * install when there are several, then the dialog that shows the commands. With `appId` the
   * list is skipped. Without hosts it asks for one.
   */
  async showInstall(hosts: Host[], appId?: string): Promise<void> {
    try {
      const list = await this.menuHosts(hosts);
      if (!list.length) {
        return;
      }
      if (!appId) {
        await this.pickApp(list, false);
        return;
      }
      const app = findApp(await this.catalog.get(), appId);
      if (!app) {
        void vscode.window.showWarningMessage('That app is no longer in the catalog.');
        return;
      }
      await this.runOn({ kind: 'app', app, action: 'install' }, list);
    } catch (e: any) {
      this.deps.log(`Scripts: installing failed: ${e?.stack ?? e}`);
      void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`);
    }
  }

  /**
   * Installs, removes or checks an app of the catalog on a host (asked for when missing). The
   * host's system is looked up first; while it is not known, an app with a plain package is still
   * installed by a script that finds the package manager on the server, and anything else is
   * explained. The commands are always shown before they run.
   */
  async install(appId: string, o: { host?: Host; variantId?: string; action?: 'install' | 'uninstall' | 'check' } = {}): Promise<void> {
    try {
      // the Market page, where this comes from, has asked for an update itself when it opened
      const app = findApp(await this.catalog.get({ update: false }), appId);
      if (!app) {
        void vscode.window.showWarningMessage('That app is no longer in the catalog.');
        return;
      }
      const host = o.host ?? (await this.deps.pickHost(undefined));
      if (!host) {
        return;
      }
      await this.runOn({ kind: 'app', app, action: o.action ?? 'install', variantId: o.variantId }, [host]);
    } catch (e: any) {
      this.deps.log(`Scripts: installing failed: ${e?.stack ?? e}`);
      void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`);
    }
  }

  /**
   * The ways to install (or remove) an app on a host, as far as its system is known, for a
   * preview. Nothing is looked up on the server. `why` says why the list is empty.
   */
  async recipesForHost(appId: string, h: Host | undefined, action: 'install' | 'uninstall' = 'install'): Promise<{ recipes: Recipe[]; why?: string }> {
    const app = findApp(await this.catalog.get({ update: false }), appId);
    if (!app) {
      return { recipes: [], why: 'That app is no longer in the catalog.' };
    }
    if (!h) {
      return { recipes: [], why: 'Choose a host to see the exact commands for its system.' };
    }
    await this.checkTarget(h);
    const system = this.osOf(h);
    if (!system) {
      const auto = action === 'install' && runtimeInstallScript(app, app.source);
      return {
        recipes: [],
        why: `The system of ${connectName(h) ?? h.alias} is not known yet. `
          + `${auto ? 'You can install anyway: the package manager is then found on the server. Or use' : 'Use'} Detect System to see the exact commands.`,
      };
    }
    const recipes = recipesFor(app, system, action);
    if (recipes.length) {
      return { recipes };
    }
    return { recipes, why: action === 'install' ? whyNoRecipe(app, system) : `The catalog has no steps to remove ${app.name} on ${osLabel(system)}.` };
  }

  /**
   * Saves a copy of a catalog entry among the user's own scripts, in the folder "Market": a
   * ready-made command with all its per-system texts, or one way to install an app for one system
   * (`os`; without it the script that finds the package manager on the server). The copy is the
   * user's from then on, and it keeps saying where it came from (`source`): a copy from a catalog
   * that nobody checked is shown before it is added, and again before its first run on a host,
   * whatever it is marked as. Undefined after telling why it could not be made, or when the user said no.
   */
  async addToScripts(ref: { appId: string; variantId?: string; os?: OsInfo } | { commandId: string }): Promise<Script | undefined> {
    try {
      const merged = await this.catalog.get({ update: false });
      let made: Script | undefined;
      let entry: { source: string; official: boolean } | undefined;
      if ('commandId' in ref) {
        const cmd = findCommand(merged, ref.commandId);
        made = cmd && commandScript(cmd, cmd.source, this.assistant());
        entry = cmd;
      } else {
        const app = findApp(merged, ref.appId);
        entry = app;
        if (app && ref.os) {
          const recipes = recipesFor(app, ref.os, 'install');
          const recipe = ref.variantId ? recipes.find(r => r.variantId === ref.variantId) : recipes[0];
          if (!recipe) {
            void vscode.window.showInformationMessage(recipes.length ? `That way to install ${app.name} is not offered for ${osLabel(ref.os)}.` : whyNoRecipe(app, ref.os));
            return undefined;
          }
          const script = recipeScript(app, recipe, 'install', app.source);
          // the steps are for one package manager: the copy says so, and does not run anywhere else
          made = ref.os.pm === 'unknown' ? script : { ...script, body: '', variants: { [ref.os.pm]: script.body } };
        } else if (app) {
          made = runtimeInstallScript(app, app.source);
          if (!made) {
            void vscode.window.showInformationMessage(`${app.name} is installed in a different way on each system. Choose a host whose system is known, then add it from there.`);
            return undefined;
          }
        }
      }
      if (!made) {
        void vscode.window.showWarningMessage('That entry is no longer in the catalog.');
        return undefined;
      }
      // the same text under the same name is the same copy
      const texts = (s: Script) => JSON.stringify([s.body, ...Object.entries(s.variants ?? {}).sort(([x], [y]) => (x < y ? -1 : 1))]);
      const same = (s: Script) => s.folder === 'Market' && s.name === made?.name && texts(s) === texts(made as Script);
      const have = this.scripts().find(same);
      if (have) {
        vscode.window.setStatusBarMessage(`“${have.name}” is already among your scripts.`, 3000);
        return have;
      }
      if (entry && !entry.official) {
        // nobody checked this catalog, and the list the entry was picked from showed its name only: the text is read before it is kept
        const { origin, warnings } = this.originOf(entry.source, false);
        const parts = [made.body, ...Object.entries(made.variants ?? {}).map(([key, text]) => `# ${VARIANT_LABELS[key] ?? key}\n${text}`)].filter(Boolean);
        const pick = await vscode.window.showWarningMessage(
          `Add “${made.name}” to your scripts?`,
          { modal: true, detail: [`From: ${origin}`, '', previewLines(parts.join('\n\n'), PREVIEW_LINES), '', ...warnings.map(w => `• ${w}`)].join('\n') },
          ADD,
        );
        if (pick !== ADD) {
          return undefined;
        }
      }
      // the official catalog is one, built in or updated: a copy made on another computer says the same
      const source = made.source && (made.source.catalog === 'online' ? { ...made.source, catalog: 'builtin' } : made.source);
      const { script, error } = await this.put({ ...made, id: newScriptId(), folder: 'Market', fav: undefined, source });
      if (!script) {
        void vscode.window.showWarningMessage(error ?? 'The script could not be saved.');
        return undefined;
      }
      vscode.window.setStatusBarMessage(`Added “${script.name}” to your scripts, in the folder Market.`, 4000);
      return script;
    } catch (e: any) {
      void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`);
      return undefined;
    }
  }

  // ================================================================ (6) small helpers for the views

  /**
   * The scripts run last, newest first: on `host` first when one is given, then anywhere. Ready-made
   * commands of the catalog are among them once the catalog has been read in this session.
   */
  recent(host?: string, n: number = this.recentCount()): Script[] {
    return this.recentList(host, n);
  }

  /** The catalog as far as it was read in this session, without reading anything now. */
  private knownCatalog(): MergedCatalog | undefined {
    return this.catalog.peek() ?? this.localCatalog;
  }

  /** The runs that were noted, and every script one of them can stand for: the user's own, and the ready-made commands of the catalog as far as it is known. */
  private recentPool(own: Script[] = this.scripts()): { runs: RecentRun[]; pool: Script[] } {
    const stored = this.context.globalState.get<RecentRun[]>(RECENT_KEY);
    const runs = Array.isArray(stored) ? stored : [];
    const pool = [...own];
    const merged = this.knownCatalog();
    if (merged) {
      for (const id of new Set(runs.map(r => r?.id))) {
        const parsed = typeof id === 'string' ? parseCatalogScriptId(id) : undefined;
        const cmd = parsed?.kind === 'command' ? findCommand(merged, parsed.commandId) : undefined;
        if (cmd && !pool.some(s => s.id === id)) {
          pool.push({ ...commandScript(cmd, cmd.source, this.assistant()), id: id as string });
        }
      }
    }
    return { runs, pool };
  }

  private recentList(host: string | undefined, n: number, exclude?: Set<string>): Script[] {
    const { runs, pool } = this.recentPool();
    return recentScripts(runs, pool, host, Math.max(0, n), exclude);
  }

  /** The text of a script for a system (see `resolveBody`): for a tooltip or a preview. */
  describe(script: Script, system?: OsInfo): { text: string; key: string } | undefined {
    return resolveBody(script, system);
  }

  dispose(): void {
    if (this.poll) {
      clearInterval(this.poll);
      this.poll = undefined;
    }
    clearTimeout(this.carryTimer);
    this.store.settings.questions.set('scripts', undefined);
    for (const dir of [...this.launchers.keys()]) {
      this.dropLauncher(dir);
    }
    this.subs.forEach(s => s.dispose());
    this.changed.dispose();
    this.targetChanged.dispose();
    this.systemsChanged.dispose();
    this.requestEdit.dispose();
    this.recentChanged.dispose();
    this.requestMarket.dispose();
  }
}
