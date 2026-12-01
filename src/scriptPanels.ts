/**
 * The Scripts page and the Market page: two webview panels on the shared shell (ui.ts), drawn by
 * media/ui/scripts.js and media/ui/market.js from a snapshot of the state that is posted here.
 *
 * A page is trusted with nothing. It sends ids and form fields; every id is looked up in the
 * controller's or the catalog's own data before anything happens, and what runs is always the
 * text this side holds. The one message that carries the text of a script to keep is "save", and
 * it goes through the same cleaning and checks as a scripts file written by hand ("preview" and
 * "drafts" carry text too, but only to show it or to hand it back to the page later).
 *
 * State is posted only while a panel is visible, and the scripts file is watched only then. The two
 * exceptions are the first state of a page and the state that goes ahead of "open this script":
 * a page that is kept alive behind another tab still takes messages.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ago } from './backups';
import {
  APP_LOGOS, COMMAND_ICON_SHAPES, MergedCatalog, PROMPT_RULES, TaggedApp, TaggedCommand, appIcon, appLogoKey, commandIcon, commandScript, findApp, findCommand, flagLabel, flagWarnings,
  logoPath, logoPictureOk, promptAssistant, promptLine, recipeScript, recipeWarnings, recipesFor, runtimeInstallScript, whyNoRecipe,
} from './catalog';
import { CatalogService } from './catalogService';
import { ICON_SHAPES } from './iconShapes';
import { MANUAL_SYSTEMS, decodeOs, osLabel } from './osProbe';
import { BUILTIN_PLACEHOLDERS, RUNTIME_KEY, VARIANT_KEYS, VARIANT_LABELS, appliesTo, effectiveRunMode, findPlaceholders, resolveBody, PACKED_NOTE, PACKED_TITLE, isPackedLine, sessionLine } from './scriptEngine';
import { ScriptsController } from './scriptsController';
import { FOLDER_DEPTH, FOLDER_MAX, cleanScript, newScriptId, scriptBytes, scriptRefusal } from './scriptsModel';
import { INIT_KEYS, OS_FAMILIES, OsInfo, Script , PromptAssistant } from './scriptTypes';
import { Host, connectName } from './sshConfig';
import { Store, collapseHome } from './store';
import { Art, artUris, page, webviewOptions } from './ui';

// ---------------------------------------------------------------- what the pages may ask for

/** Commands the Scripts page may run by id. */
const SCRIPTS_COMMANDS = ['sshManager.market', 'sshManager.settingsPage', 'sshManager.scriptsPanel', 'sshManager.importScripts', 'sshManager.exportScripts'];
/** Commands the Market page may run by id. */
const MARKET_COMMANDS = ['sshManager.scriptsPage', 'sshManager.settingsPage'];

/** unsaved text of the Scripts page, kept for this workspace so that closing the tab by accident loses nothing */
const DRAFTS_KEY = 'scripts.drafts';
const MAX_DRAFTS = 30;
const MAX_DRAFT_BYTES = 512 * 1024;

const VARIANT_ID = /^[a-z0-9][a-z0-9-]{0,48}$/;
const DANGER_WORDS: Record<string, string> = { safe: 'Read-only', changes: 'Changes the system', destructive: 'Destructive' };
const FAMILY_NAMES: Record<string, string> = { linux: 'Linux', macos: 'macOS', freebsd: 'FreeBSD', openbsd: 'OpenBSD', netbsd: 'NetBSD', windows: 'Windows' };
/** variant keys whose text is PowerShell: the program that picks a text on a server of unknown system is sh, and cannot pick these */
const POWERSHELL_KEYS = ['winget', 'choco', 'scoop', 'windows'];

/**
 * System names a catalog may write as the system itself spells its id (`Docker apt repository (ubuntu)`),
 * with the way they are written for people. Only names that are no everyday word.
 */
const SYSTEM_WORDS: Record<string, string> = {
  ubuntu: 'Ubuntu', debian: 'Debian', raspbian: 'Raspbian', fedora: 'Fedora', rhel: 'RHEL', centos: 'CentOS', almalinux: 'AlmaLinux', rocky: 'Rocky',
  alpine: 'Alpine', opensuse: 'openSUSE', sles: 'SLES', manjaro: 'Manjaro', nixos: 'NixOS', openwrt: 'OpenWrt', macos: 'macOS', freebsd: 'FreeBSD',
  openbsd: 'OpenBSD', netbsd: 'NetBSD', linux: 'Linux', windows: 'Windows',
};

/** A label of the catalog as it is shown: a system named in brackets in lower case gets its proper spelling. */
function shownLabel(label: string): string {
  return label.replace(/\(([^()]*)\)/g, (_all, inner: string) =>
    `(${inner.replace(/[A-Za-z][A-Za-z0-9-]*/g, word => (Object.prototype.hasOwnProperty.call(SYSTEM_WORDS, word) ? SYSTEM_WORDS[word] : word))})`);
}

/** What a page is looking at things for: one of the hosts, or a system chosen by name. Neither = any system. */
interface Aim {
  host?: string;
  system?: string;
}

interface Draft {
  script: Script;
  /** `updated` of the saved script the draft was started from; 0 for a script that was never saved */
  base: number;
}

interface Page {
  panel: vscode.WebviewPanel;
  /** the page's script has loaded and asked for its state */
  ready: boolean;
  /** the next state is the first one this page gets: it also carries what is sent only once (icons, the illustration, the kept drafts) */
  first: boolean;
}

/** One text of a ready-made command, with the system it is for. */
interface CommandText {
  key: string;
  label: string;
  text: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The icon shapes as plain data a page can build an inline `<svg>` from (it may not use innerHTML-style markup, and has no icon font).
 * `market` adds the shapes only the tiles of the Market use.
 */
function iconData(market = false): Record<string, { box: number; paths: { d: string; rule?: string }[] }> {
  const out: Record<string, { box: number; paths: { d: string; rule?: string }[] }> = {};
  for (const [name, shape] of Object.entries(market ? COMMAND_ICON_SHAPES : ICON_SHAPES)) {
    const paths: { d: string; rule?: string }[] = [];
    for (const m of shape.body.matchAll(/<path\b([^>]*)\/>/g)) {
      const d = /\sd="([^"]*)"/.exec(m[1])?.[1];
      const rule = /\sfill-rule="([^"]*)"/.exec(m[1])?.[1];
      if (d) {
        paths.push(rule ? { d, rule } : { d });
      }
    }
    if (paths.length) {
      out[name] = { box: shape.box, paths };
    }
  }
  return out;
}

/**
 * A logo as it was read from media/logos. An outline: the one shape of its file on a 24 x 24 grid, and the color of the
 * brand when it is shown in it. A picture: the name of its file (out of `APP_LOGOS`, never from a catalog), the plate it needs,
 * and the part of it that is shown when that is not all of it.
 */
type LogoShape = { d: string; color?: string } | { file: string; plate: 'light' | 'dark' | 'theme'; view?: readonly number[] };
/** A logo as a page takes it: an outline as it is, a picture as the address the page may load it from. */
type LogoSent = { d: string; color?: string } | { src: string; plate: string; view?: readonly number[] };

/** The picture of a page, as an address the page may load. Only a name out of the extension's own list (ui.ts), never one a page or a catalog gave. */
function pageArt(webview: vscode.Webview, extensionUri: vscode.Uri, name: Extract<Art, 'scripts-page' | 'market-page'>): string {
  return artUris(webview, extensionUri)[name];
}

/** Which kind of system a variant key names, for the headings of the "Add a system" list. */
function variantGroup(key: string): string {
  if ((INIT_KEYS as readonly string[]).includes(key)) {
    return 'By service manager';
  }
  return (OS_FAMILIES as readonly string[]).includes(key) ? 'By kind of system' : 'By package manager';
}

/** The Scripts page and the Market page. */
export class ScriptPanels implements vscode.Disposable {
  private scriptsPage: Page | undefined;
  private marketPage: Page | undefined;
  private readonly subs: vscode.Disposable[] = [];
  /** held while a page is on screen: the scripts file is then re-read when another computer changes it */
  private watching: vscode.Disposable | undefined;
  /** what to show once the Scripts page has loaded */
  private scriptsIntent: { type: 'select'; id: string } | { type: 'create'; script: Script } | undefined;
  /** what to show once the Market page has loaded */
  private marketIntent: { type: 'show'; tab?: 'apps' | 'commands'; app?: string } | undefined;
  /** what the Market lists things for */
  private aim: Aim = {};
  private marketSeq = 0;
  private drafts: Draft[] | undefined;
  /** the logos of the apps, read once from media/logos */
  private logos: Promise<Record<string, LogoShape>> | undefined;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly scripts: ScriptsController,
    private readonly catalog: CatalogService,
    private readonly store: Store,
  ) {
    const both = () => {
      this.postScripts();
      void this.postMarket();
    };
    this.subs.push(
      scripts.onDidChange(() => this.postScripts()),
      scripts.onDidChangeSystems(both),
      catalog.onDidChange(() => void this.postMarket()),
      // the hosts a page offers are the hosts of the config
      store.onDidChange(both),
      vscode.workspace.onDidChangeConfiguration(e => (e.affectsConfiguration('sshManager.scripts') || e.affectsConfiguration('sshManager.market')) && both()),
    );
  }

  // ================================================================ opening

  /** Opens the Scripts page: on a script (`id`), or with a new one started from `create`. */
  showScripts(o?: { id?: string; create?: Partial<Script> }): void {
    if (!this.scriptsPage) {
      this.scriptsPage = this.create('sshManager.scriptsPage', 'SCM Scripts', 'scripts', msg => this.onScripts(msg), () => (this.scriptsPage = undefined));
    }
    if (o?.create) {
      // a new script is the page's to keep until it is saved: it gets its id here, and only what a script may hold
      const script = cleanScript({ ...o.create, id: newScriptId(), fav: undefined, updated: undefined }, Date.now());
      this.scriptsIntent = script ? { type: 'create', script } : undefined;
    } else if (o?.id) {
      this.scriptsIntent = { type: 'select', id: o.id };
    }
    this.scriptsPage.panel.reveal();
    this.deliverScripts();
  }

  /** Opens the Market page, aimed at a host and perhaps an app. */
  showMarket(o?: { host?: string; app?: string; tab?: 'apps' | 'commands' }): void {
    if (!this.marketPage) {
      this.marketPage = this.create('sshManager.marketPage', 'SCM Market', 'market', msg => this.onMarket(msg), () => (this.marketPage = undefined));
    }
    if (o?.host && this.scripts.hostByName(o.host)) {
      this.aim = { host: o.host };
    }
    const tab = o?.tab === 'apps' || o?.tab === 'commands' ? o.tab : undefined;
    if (tab || o?.app) {
      this.marketIntent = { type: 'show', tab: tab ?? (o?.app ? 'apps' : undefined), app: o?.app };
    }
    this.marketPage.panel.reveal();
    void this.postMarket().then(() => this.deliverMarket());
  }

  /** `name` is the page's script in media/ui (`scripts` or `market`), and its class on the body. */
  private create(viewType: string, title: string, name: string, handle: (msg: unknown) => Promise<void>, gone: () => void): Page {
    const uri = this.context.extensionUri;
    // kept alive while hidden: the page may hold text that is not saved yet
    const panel = vscode.window.createWebviewPanel(viewType, title, vscode.ViewColumn.Active, { ...webviewOptions(uri), retainContextWhenHidden: true });
    const made: Page = { panel, ready: false, first: true };
    panel.iconPath = vscode.Uri.joinPath(uri, 'media', 'icon.png');
    panel.webview.html = page(panel.webview, uri, { title, scripts: ['components.js', `${name}.js`], styles: ['scripts.css'], bodyClass: `page-${name}` });
    panel.webview.onDidReceiveMessage(msg => {
      handle(msg).catch(e => void vscode.window.showErrorMessage(`SSH Config Manager: ${e?.message ?? e}`));
    });
    panel.onDidChangeViewState(() => {
      this.syncWatch();
      if (panel.visible) {
        this.postScripts();
        void this.postMarket();
      }
    });
    panel.onDidDispose(() => {
      gone();
      this.syncWatch();
    });
    return made;
  }

  /** The scripts file is looked at for changes exactly while one of the pages is on screen. */
  private syncWatch(): void {
    const visible = !!this.scriptsPage?.panel.visible || !!this.marketPage?.panel.visible;
    if (visible && !this.watching) {
      this.watching = this.scripts.watch();
    } else if (!visible && this.watching) {
      this.watching.dispose();
      this.watching = undefined;
    }
  }

  private send(target: Page | undefined, message: object): void {
    // an answer can be ready after its tab was closed (a lookup on a slow server, a check for updates):
    // a closed panel has no webview any more, and asking for it throws
    if (target && (target === this.scriptsPage || target === this.marketPage)) {
      void target.panel.webview.postMessage(message);
    }
  }

  // ================================================================ what both pages show

  /** The hosts a script can run on, each with what is known about its system. */
  private hostList(): { name: string; system: string }[] {
    const out: { name: string; system: string }[] = [];
    for (const h of this.scripts.hosts()) {
      const name = connectName(h);
      if (name) {
        out.push({ name, system: this.scripts.systemLabel(h) ?? '' });
      }
    }
    return out;
  }

  private systemList(): { value: string; label: string }[] {
    return MANUAL_SYSTEMS.map(s => ({ value: s.value, label: s.label }));
  }

  /** An aim as a page sent it: only a host of this config, or one of the systems that can be chosen by hand. */
  private readAim(msg: Record<string, unknown>): Aim {
    const host = text(msg.host);
    if (host && this.scripts.hostByName(host)) {
      return { host };
    }
    const system = text(msg.system);
    return system && MANUAL_SYSTEMS.some(s => s.value === system) ? { system } : {};
  }

  /** The host and the system an aim stands for, as far as they are known. Nothing is looked up on a server. */
  private resolve(aim: Aim): { host?: Host; os?: OsInfo } {
    if (aim.host) {
      const host = this.scripts.hostByName(aim.host);
      return host ? { host, os: this.scripts.osOf(host) } : {};
    }
    return aim.system ? { os: decodeOs(aim.system) } : {};
  }

  private hostOf(msg: Record<string, unknown>): Host | undefined {
    const name = text(msg.host);
    return name ? this.scripts.hostByName(name) : undefined;
  }

  private async detect(target: Page | undefined, msg: Record<string, unknown>): Promise<void> {
    const host = this.hostOf(msg);
    if (host) {
      // the page asked by a press of Detect System: look now. The page names the system itself once it is known, so what was
      // found is a short note in the status bar, not a message on top of the page; a lookup that fails still says why
      await this.scripts.detectSystem(host, { force: true, result: 'status' });
    }
    this.send(target, { type: 'detected', host: text(msg.host) });
  }

  private async command(allowed: string[], id: string): Promise<void> {
    if (!allowed.includes(id)) {
      return;
    }
    // the two pages are what these two commands open
    if (id === 'sshManager.market') {
      this.showMarket();
    } else if (id === 'sshManager.scriptsPage') {
      this.showScripts();
    } else if (id === 'sshManager.settingsPage') {
      // straight to the section these two pages belong to
      await vscode.commands.executeCommand(id, 'scripts');
    } else {
      await vscode.commands.executeCommand(id);
    }
  }

  // ================================================================ the Scripts page

  /** `force` posts to a page behind another tab as well: its first state, and the state that has to be there before a script is opened. */
  private postScripts(force = false): void {
    const target = this.scriptsPage;
    if (target?.ready && (force || target.panel.visible)) {
      const first = target.first;
      target.first = false;
      this.send(target, { type: 'state', state: this.scriptsState(target.panel.webview, first) });
    }
  }

  /**
   * Opens a script in the page. The state goes first, whether the tab is in front or not: the script
   * may have been added while the page was hidden (from the Market, by a duplicate, by a sync), and
   * a page drops a script it has not heard of. `reveal()` only asks the editor to bring the tab up.
   */
  private openScript(target: Page, id: string): void {
    this.postScripts(true);
    this.send(target, { type: 'select', id });
  }

  private deliverScripts(): void {
    const target = this.scriptsPage;
    const intent = this.scriptsIntent;
    // a page that is ready has its first state: that one goes out as soon as it asks, in front or not
    if (!target?.ready || !intent) {
      return;
    }
    this.scriptsIntent = undefined;
    if (intent.type === 'create') {
      this.send(target, intent);
    } else if (this.scripts.get(intent.id)) {
      this.openScript(target, intent.id);
    }
  }

  private scriptsState(webview: vscode.Webview, first: boolean): object {
    const { scripts } = this;
    return {
      scripts: scripts.scripts(),
      folders: scripts.folders(),
      // every folder with its place and its color, for the list on the left
      folderList: scripts.folderTree().all.map(f => ({ path: f.path, name: f.name, depth: f.depth, color: f.color ?? '' })),
      problem: scripts.problem() ?? '',
      file: collapseHome(scripts.filePath()),
      // the same path in full, for the tooltip
      filePath: scripts.filePath(),
      hosts: this.hostList(),
      systems: this.systemList(),
      variants: VARIANT_KEYS.filter(key => key !== 'default').map(key => ({ key, label: VARIANT_LABELS[key] ?? key, group: variantGroup(key) })),
      builtins: BUILTIN_PLACEHOLDERS,
      run: scripts.runSetting(),
      // what a script that makes no choice of its own does with the setting as it is now
      runDefault: effectiveRunMode({} as Script, scripts.runSetting()),
      detect: scripts.detectMode() !== 'off',
      // the longest a name, a description and a folder's path can be: longer text would be cut when it is saved
      limits: { name: 80, description: 200, folder: FOLDER_DEPTH * (FOLDER_MAX + 1) - 1 },
      mac: process.platform === 'darwin',
      // what does not change while the page lives is sent once, when it loads
      ...(first ? { icons: iconData(), art: pageArt(webview, this.context.extensionUri, 'scripts-page'), drafts: this.readDrafts() } : {}),
    };
  }

  private readDrafts(): Draft[] {
    if (!this.drafts) {
      const stored = this.context.workspaceState.get<unknown>(DRAFTS_KEY);
      this.drafts = this.cleanDrafts(stored);
    }
    return this.drafts;
  }

  /**
   * Forgets the kept drafts of scripts that were just saved, discarded or deleted. The page says the
   * same a moment later, but its tab may be closed before that, and the old text would then come back
   * as an unsaved change the next time. Text typed during a save is not lost: the page sends it again.
   */
  private async dropDrafts(...ids: string[]): Promise<void> {
    const kept = this.readDrafts();
    const left = kept.filter(d => !ids.includes(d.script.id));
    if (left.length !== kept.length) {
      this.drafts = left;
      await this.context.workspaceState.update(DRAFTS_KEY, left.length ? left : undefined);
    }
  }

  /** Drafts as a page (or the stored state) gave them: each one cleaned like a script, and not more than fits. */
  private cleanDrafts(raw: unknown): Draft[] {
    const out: Draft[] = [];
    let bytes = 0;
    for (const item of Array.isArray(raw) ? raw : []) {
      if (!isObject(item) || out.length >= MAX_DRAFTS) {
        continue;
      }
      const script = cleanScript(item.script, Date.now());
      if (!script || out.some(d => d.script.id === script.id)) {
        continue;
      }
      bytes += scriptBytes(script);
      if (bytes > MAX_DRAFT_BYTES) {
        break;
      }
      out.push({ script: { ...script, updated: 0 }, base: typeof item.base === 'number' && Number.isFinite(item.base) && item.base > 0 ? Math.floor(item.base) : 0 });
    }
    return out;
  }

  /** What a script comes down to for a host or a system: the exact text after the choice of variant, and what happens around it. */
  private preview(raw: unknown, aim: Aim): object {
    const script = cleanScript(isObject(raw) ? { ...raw, updated: undefined } : raw, Date.now());
    if (!script) {
      return { why: scriptRefusal(raw) ?? 'That is not a script.' };
    }
    const { host, os } = this.resolve(aim);
    const unknown = !!host && !os;
    if (!script.body && !Object.keys(script.variants ?? {}).length) {
      return { why: 'Nothing to run yet: enter a command above.', unknown };
    }
    if (os && !appliesTo(script, os)) {
      return { why: `This script has no text for ${osLabel(os)}, so it is not offered there. Add a text for that system, or fill in “Every system”.`, unknown };
    }
    const found = this.scripts.describe(script, os);
    if (!found) {
      return { why: 'This script only has text for Windows servers, so the system has to be known before it runs. Choose a host whose system is known, or a system.', unknown };
    }
    const windows = os?.family === 'windows';
    const facts: string[] = [];
    // The system is not known and there are several texts: what is sent is a program that picks one of them on the
    // server. Nobody wrote that program, so the page shows the texts it picks from, each under its system.
    let parts: CommandText[] | undefined;
    if (found.key === RUNTIME_KEY) {
      const all = this.textsOf(script);
      parts = all.filter(t => !POWERSHELL_KEYS.includes(t.key));
      if (parts.length < all.length) {
        facts.push('The text for Windows is used only on a host whose system is known.');
      }
    } else if (found.key !== 'default') {
      facts.push(`Uses the text for ${VARIANT_LABELS[found.key] ?? found.key}.`);
    } else if (Object.keys(script.variants ?? {}).length) {
      facts.push('Uses the text for every system: there is no text of its own for this one.');
    }
    if (windows) {
      facts.push('Runs in PowerShell.');
    } else if (script.runAs) {
      facts.push(`Runs as the user ${script.runAs}, through sudo.`);
    } else if (script.root && found.key === 'brew') {
      facts.push('Homebrew must not run as root, so this text runs as your login user.');
    } else if (script.root) {
      facts.push('Runs as root: through sudo (or doas) when the login is not root.');
    }
    const marks = findPlaceholders(script, found.text);
    if (marks.length) {
      facts.push(`Asks for ${marks.length === 1 ? 'a value' : `${marks.length} values`} first: ${marks.map(p => p.label?.trim() || p.name).join(', ')}.`);
    }
    const setting = this.scripts.runSetting();
    const forced = setting === 'script' ? '' : ' (your setting for all scripts)';
    facts.push(effectiveRunMode(script, setting) === 'stay' ? `Afterwards the session stays open${forced}.` : `Afterwards it shows the result and ends the session${forced}.`);
    return parts ? { parts, facts, unknown } : { text: found.text, facts, unknown };
  }

  /** Every text of a script with the system it is for, in the order they are tried; what runs everywhere else comes last. */
  private textsOf(script: Script): CommandText[] {
    const out: CommandText[] = [];
    const variants = script.variants ?? {};
    for (const key of VARIANT_KEYS) {
      if (key !== 'default' && variants[key]?.trim()) {
        out.push({ key, label: VARIANT_LABELS[key] ?? key, text: variants[key] });
      }
    }
    if (script.body.trim()) {
      out.push({ key: 'default', label: out.length ? 'Every other system' : '', text: script.body });
    }
    return out;
  }

  private async onScripts(msg: unknown): Promise<void> {
    const target = this.scriptsPage;
    if (!target || !isObject(msg)) {
      return;
    }
    const { scripts } = this;
    const token = typeof msg.token === 'number' ? msg.token : 0;
    const id = text(msg.id);
    switch (msg.type) {
      case 'ready':
        target.ready = true;
        // a page that loaded again (it was moved to another window) starts from nothing, like a new one
        target.first = true;
        // the first state before the watch starts: a watch looks at the file at once, and what it finds must not overtake this.
        // It goes out even when another tab was clicked while the page loaded: it carries the kept drafts, which are sent only once.
        this.postScripts(true);
        this.syncWatch();
        this.deliverScripts();
        return;
      case 'save': {
        // the one message whose text is kept: cleaned, checked and length-limited by the controller
        const { script, error } = await scripts.put(isObject(msg.script) ? { ...msg.script, updated: undefined } : msg.script);
        if (script) {
          await this.dropDrafts(script.id, isObject(msg.script) ? text(msg.script.id) : '');
        }
        this.send(target, { type: 'saved', token, id: script?.id ?? '', script, error: script ? '' : (error ?? 'The script could not be saved.') });
        return;
      }
      case 'delete': {
        // the controller asks first, in a dialog of the editor
        const ok = !!scripts.get(id) && (await scripts.remove(id));
        if (ok) {
          await this.dropDrafts(id);
        }
        this.send(target, { type: 'deleted', id, ok });
        return;
      }
      case 'duplicate': {
        const copy = scripts.get(id) ? await scripts.duplicate(id) : undefined;
        if (copy) {
          this.openScript(target, copy.id);
        }
        return;
      }
      case 'favorite':
        if (scripts.get(id)) {
          await scripts.setFavorite(id, msg.on === true);
        }
        return;
      case 'run': {
        // by id only: what runs is the saved script, never text of the page
        if (!scripts.get(id)) {
          void vscode.window.showWarningMessage('That script is no longer there.');
          return;
        }
        const host = this.hostOf(msg);
        await scripts.run({ id }, host ? { hosts: [host] } : { ask: true });
        return;
      }
      case 'preview':
        this.send(target, { type: 'preview', token, preview: this.preview(msg.script, this.readAim(msg)) });
        return;
      case 'discard': {
        const saved = scripts.get(id);
        const go = saved ? 'Discard Changes' : 'Discard Script';
        const pick = await vscode.window.showWarningMessage(
          saved ? `Discard your changes to “${saved.name}”?` : 'Discard this new script?',
          { modal: true, detail: saved ? 'The script goes back to the way it was last saved.' : 'It was never saved, so it cannot be brought back.' },
          go,
        );
        if (pick === go) {
          await this.dropDrafts(id);
        }
        this.send(target, { type: 'discarded', token, ok: pick === go });
        return;
      }
      case 'drafts':
        this.drafts = this.cleanDrafts(msg.drafts);
        await this.context.workspaceState.update(DRAFTS_KEY, this.drafts.length ? this.drafts : undefined);
        return;
      case 'detect':
        await this.detect(target, msg);
        return;
      case 'command':
        await this.command(SCRIPTS_COMMANDS, id);
        return;
    }
  }

  // ================================================================ the Market page

  /** `force` posts to a page behind another tab as well: that is for its first state. */
  private async postMarket(force = false): Promise<void> {
    const target = this.marketPage;
    if (!target?.ready || !(force || target.panel.visible)) {
      return;
    }
    const seq = ++this.marketSeq;
    const merged = await this.catalog.get();
    // read from media/logos once, before the first state goes out; at hand from then on
    const logos = await this.logoData();
    // a later request overtook this one while the catalog was read
    if (seq !== this.marketSeq || this.marketPage !== target) {
      return;
    }
    // whichever state really goes out first carries the icons: the one asked for at "ready" may have been overtaken
    const first = target.first;
    target.first = false;
    this.send(target, { type: 'state', state: this.marketState(merged, first ? { webview: target.panel.webview, logos } : undefined) });
    this.deliverMarket();
  }

  /**
   * The logos by the key of `APP_LOGOS`. The files are read as they are. An outline that is missing or is not a
   * single plain shape is left out; so is a picture that is missing, too large, or not a plain PNG or SVG drawing.
   * The app of a logo that is left out shows its icon, or the first letter of its name.
   */
  private logoData(): Promise<Record<string, LogoShape>> {
    this.logos ??= (async () => {
      const dir = path.join(this.context.extensionUri.fsPath, 'media', 'logos');
      const out: Record<string, LogoShape> = {};
      await Promise.all(Object.entries(APP_LOGOS).map(async ([key, logo]) => {
        try {
          const bytes = await fs.promises.readFile(path.join(dir, logo.file));
          if (logo.kind === 'picture') {
            if (logoPictureOk(logo.file, bytes)) {
              out[key] = { file: logo.file, plate: logo.plate ?? 'light', ...(logo.view ? { view: logo.view } : {}) };
            }
            return;
          }
          const d = logoPath(bytes.toString('utf8'));
          if (d) {
            out[key] = logo.color ? { d, color: logo.color } : { d };
          }
        } catch {
          // no file: the icon or the letter
        }
      }));
      return out;
    })();
    return this.logos;
  }

  /** The logos as a page takes them: an outline as it is, a picture as the address this page may load it from. */
  private logosFor(webview: vscode.Webview, logos: Record<string, LogoShape>): Record<string, LogoSent> {
    const out: Record<string, LogoSent> = {};
    for (const [key, logo] of Object.entries(logos)) {
      out[key] = 'file' in logo
        ? { src: webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', 'logos', logo.file)).toString(), plate: logo.plate, ...(logo.view ? { view: logo.view } : {}) }
        : logo;
    }
    return out;
  }

  private deliverMarket(): void {
    const target = this.marketPage;
    // not before the first state: a page that has none yet takes nothing else
    if (target?.ready && !target.first && this.marketIntent) {
      this.send(target, this.marketIntent);
      this.marketIntent = undefined;
    }
  }

  /** `once` is there for the first state of a page: what does not change while the page lives goes with it. */
  private marketState(merged: MergedCatalog, once?: { webview: vscode.Webview; logos: Record<string, LogoShape> }): object {
    if (this.aim.host && !this.scripts.hostByName(this.aim.host)) {
      // the host is gone from the config
      this.aim = {};
    }
    const { host, os } = this.resolve(this.aim);
    const labels = new Map(merged.sources.map(s => [s.id, s.label]));
    const from = (entry: { source: string; official: boolean }) => (entry.official ? '' : (labels.get(entry.source) ?? entry.source));
    const titles = (groups: { id: string; title: string }[]) => new Map(groups.map(g => [g.id, g.title]));
    const categories = titles(merged.categories);
    const packs = titles(merged.packs);
    const status = this.catalog.status();
    const official = merged.sources.filter(s => s.official && !s.error && typeof s.version === 'number');
    const version = official.length ? Math.max(...official.map(s => s.version as number)) : 0;
    return {
      apps: merged.apps.map(app => {
        const recipes = os ? recipesFor(app, os, 'install') : [];
        const variants = app.variants ?? [];
        const packaged = Object.keys(app.pkg ?? {}).length > 0;
        return {
          id: app.id,
          name: app.name,
          description: app.description,
          group: app.category,
          // the key of its logo in the extension's own list, '' for an app that has none (every app of a catalog the user added)
          logo: appLogoKey(app) ?? '',
          // the icon of an app without a logo, out of the extension's own list as well; '' for an app that shows its letter
          icon: appIcon(app) ?? '',
          // no "Needs root" on an app's tile: nearly every install runs the package manager as root, so it would
          // say nothing, and the card says who each way to install runs as
          remote: recipes.length ? recipes[0].flags.includes('remote-script') : !packaged && variants.length > 0 && variants.every(v => (v.flags ?? []).includes('remote-script')),
          from: from(app),
          ok: !os || recipes.length > 0,
          hay: [app.name, app.id, app.description, categories.get(app.category) ?? '', Object.values(app.pkg ?? {}).join(' '), variants.map(v => v.label).join('\n')].join('\n').toLowerCase(),
        };
      }),
      commands: merged.commands.map(cmd => ({
        id: cmd.id,
        name: cmd.title,
        description: cmd.description,
        group: cmd.pack,
        // a name out of the known icons (the catalog check dropped anything else), '' for the icon of the pack;
        // never one that reads as a badge on an entry of a catalog the user added
        icon: commandIcon(cmd) ?? '',
        root: cmd.needsRoot,
        danger: cmd.danger,
        from: from(cmd),
        // a prompt for an AI assistant: the page lists these in a tab of their own
        prompt: cmd.prompt !== undefined,
        ok: !os || appliesTo(commandScript(cmd, cmd.source), os),
        hay: [cmd.title, cmd.id, cmd.description, packs.get(cmd.pack) ?? '', (cmd.requires ?? []).join(' '), cmd.prompt ?? cmd.cmd ?? '', Object.values(cmd.variants ?? {}).join('\n')].join('\n').toLowerCase(),
      })),
      categories: merged.categories,
      packs: merged.packs,
      hosts: this.hostList(),
      systems: this.systemList(),
      aim: {
        host: this.aim.host ?? '',
        system: this.aim.system ?? '',
        // `Ubuntu 24.04`, or '' while it is not known
        label: os ? osLabel(os) : '',
        unknown: !!host && !os,
      },
      detect: this.scripts.detectMode() !== 'off',
      status: {
        version,
        updates: status.updates,
        checked: typeof status.lastCheck === 'number' ? ago(new Date(status.lastCheck)) : '',
        sources: merged.sources.filter(s => !s.official || s.error).map(s => ({
          label: s.label,
          official: s.official,
          error: s.error ?? '',
          entries: merged.apps.filter(a => a.source === s.id).length + merged.commands.filter(c => c.source === s.id).length,
        })),
      },
      mac: process.platform === 'darwin',
      // why a command can appear in the terminal as a line of letters: one wording for every page that shows commands
      packedNote: { title: PACKED_TITLE, text: PACKED_NOTE },
      ...(once ? { icons: iconData(true), logos: this.logosFor(once.webview, once.logos), art: pageArt(once.webview, this.context.extensionUri, 'market-page') } : {}),
    };
  }

  /** `Built in`, or `Team tools · not checked` with the sentence that goes with it. */
  private origin(merged: MergedCatalog, entry: { source: string; official: boolean }): { source: string; unchecked: string } {
    const label = merged.sources.find(s => s.id === entry.source)?.label ?? entry.source;
    if (entry.official) {
      return { source: label, unchecked: '' };
    }
    return { source: `From ${label} · not checked`, unchecked: `This comes from “${label}”, a catalog you added. It has not been checked: read the commands before you run them.` };
  }

  /** Everything the detail card of an app shows, for the system the Market is aimed at. */
  private appDetail(merged: MergedCatalog, app: TaggedApp): Record<string, unknown> {
    const { host, os } = this.resolve(this.aim);
    const base = {
      kind: 'app',
      id: app.id,
      name: app.name,
      description: app.description,
      group: merged.categories.find(c => c.id === app.category)?.title ?? app.category,
      homepage: app.homepage ?? '',
      docs: app.docs ?? '',
      ...this.origin(merged, app),
    };
    if (!os) {
      // the system is not known: say where it can be installed, and show the script that finds the package manager by itself
      const auto = runtimeInstallScript(app, app.source);
      const on = new Set<string>();
      for (const pm of Object.keys(app.pkg ?? {})) {
        on.add(VARIANT_LABELS[pm] ?? pm);
      }
      for (const v of app.variants ?? []) {
        for (const pm of v.pm) {
          on.add(pm === '*' ? (v.as === 'docker' ? 'Any server with Docker' : 'Any system') : (VARIANT_LABELS[pm] ?? pm));
        }
      }
      return {
        ...base,
        ways: [],
        on: [...on],
        notes: app.notes ?? '',
        why: host
          ? `The system of ${this.aim.host} is not known yet. ${auto ? 'You can install anyway: the package manager is then found on the server. Or use' : 'Use'} Detect System to see the exact commands for it.`
          : 'Choose a host or a system above to see the exact commands for it.',
        auto: auto ? { text: auto.body, warnings: flagWarnings(app.flags ?? []) } : undefined,
        check: !!app.check,
      };
    }
    const removable = new Set(recipesFor(app, os, 'uninstall').map(r => r.variantId));
    const ways = recipesFor(app, os, 'install').map(r => ({
      variant: r.variantId,
      label: shownLabel(r.label),
      as: r.flags.includes('powershell') ? 'powershell' : r.as,
      chips: r.flags.filter(f => f !== 'powershell' && f !== 'root').map(flagLabel),
      warnings: recipeWarnings(r),
      note: r.note ?? '',
      // the exact text that runs, not the catalog's raw steps
      text: recipeScript(app, r, 'install', app.source).body,
      check: !!r.check && os.family !== 'windows',
      uninstall: removable.has(r.variantId),
    }));
    return { ...base, ways, why: ways.length ? '' : whyNoRecipe(app, os), on: [], notes: '', check: false };
  }

  /** Setting `market.assistant`: what a prompt is typed as, and which assistant a Run starts. */
  private assistant(): PromptAssistant {
    return promptAssistant(vscode.workspace.getConfiguration('sshManager').get<unknown>('market.assistant'));
  }

  /** The texts of a ready-made command for a system: the one that fits, or all of them while the system is not known. */
  private commandTexts(cmd: TaggedCommand, os: OsInfo | undefined): CommandText[] {
    const script = commandScript(cmd, cmd.source, this.assistant());
    if (os) {
      const found = appliesTo(script, os) ? resolveBody(script, os) : undefined;
      return found ? [{ key: found.key, label: found.key === 'default' ? '' : (VARIANT_LABELS[found.key] ?? found.key), text: found.text }] : [];
    }
    return this.textsOf(script);
  }

  private commandDetail(merged: MergedCatalog, cmd: TaggedCommand): Record<string, unknown> {
    const { os } = this.resolve(this.aim);
    const script = commandScript(cmd, cmd.source, this.assistant());
    const texts = this.commandTexts(cmd, os);
    const chips = [DANGER_WORDS[cmd.danger] ?? cmd.danger];
    if (cmd.needsRoot) {
      chips.push('Needs root');
    }
    if (cmd.runAs) {
      chips.push(`Runs as ${cmd.runAs}`);
    }
    if (cmd.interactive) {
      chips.push('Keeps running until you stop it');
    }
    for (const need of cmd.requires ?? []) {
      chips.push(`Needs ${need}`);
    }
    return {
      kind: 'command',
      id: cmd.id,
      name: cmd.title,
      description: cmd.description,
      note: cmd.note ?? '',
      group: merged.packs.find(p => p.id === cmd.pack)?.title ?? cmd.pack,
      ...this.origin(merged, cmd),
      danger: cmd.danger,
      chips,
      on: cmd.os.map(f => FAMILY_NAMES[f] ?? f),
      texts,
      why: texts.length ? '' : os ? `This command is not available for ${osLabel(os)}.` : 'This command has no text.',
      asks: findPlaceholders(script, texts.map(t => t.text).join('\n')).map(p => ({ label: p.label?.trim() || p.name, default: p.default ?? '' })),
      // true when one of its texts goes into a terminal packed (several lines, root, characters shells read differently)
      packed: texts.some(t => {
        try {
          return isPackedLine(sessionLine(t.text, { family: os?.family ?? 'unknown', shell: os?.shell, root: cmd.needsRoot, runAs: cmd.runAs }));
        } catch {
          return true;
        }
      }),
      // for a prompt: its words, and the rules the extension adds to every one
      prompt: cmd.prompt ?? '',
      rules: cmd.prompt !== undefined ? PROMPT_RULES : '',
      // what a click in the Scripts list puts into a terminal for it: plain text, by the setting `market.assistant`
      assistant: this.assistant(),
      typed: cmd.prompt !== undefined ? promptLine(cmd.prompt, this.assistant()) : '',
    };
  }

  /** The text a Copy button stands for: looked up here by id, exactly what the detail card shows. */
  private copyText(merged: MergedCatalog, msg: Record<string, unknown>): string | undefined {
    const id = text(msg.id);
    if (msg.kind === 'command') {
      const cmd = findCommand(merged, id);
      if (cmd?.prompt !== undefined && msg.prompt === true) {
        // Copy Prompt: the words with the rules, as the assistant gets them
        return `${cmd.prompt}\n\n${PROMPT_RULES}`;
      }
      const texts = cmd ? this.commandTexts(cmd, this.resolve(this.aim).os) : [];
      return (texts.find(t => t.key === msg.key) ?? texts[0])?.text;
    }
    const app = findApp(merged, id);
    if (!app) {
      return undefined;
    }
    const { os } = this.resolve(this.aim);
    if (!os) {
      return runtimeInstallScript(app, app.source)?.body;
    }
    const recipes = recipesFor(app, os, 'install');
    const recipe = recipes.find(r => r.variantId === msg.variant) ?? recipes[0];
    return recipe && recipeScript(app, recipe, 'install', app.source).body;
  }

  private async onMarket(msg: unknown): Promise<void> {
    const target = this.marketPage;
    if (!target || !isObject(msg)) {
      return;
    }
    const { scripts } = this;
    const id = text(msg.id);
    switch (msg.type) {
      case 'ready':
        target.ready = true;
        target.first = true;
        this.syncWatch();
        // what to show goes out behind this state, or behind the one that overtakes it
        await this.postMarket(true);
        return;
      case 'aim':
        this.aim = this.readAim(msg);
        await this.postMarket();
        return;
      case 'detail': {
        const merged = await this.catalog.get();
        const entry = msg.kind === 'command' ? findCommand(merged, id) : findApp(merged, id);
        const detail = !entry ? undefined : msg.kind === 'command' ? this.commandDetail(merged, entry as TaggedCommand) : this.appDetail(merged, entry as TaggedApp);
        this.send(target, { type: 'detail', kind: msg.kind === 'command' ? 'command' : 'app', id, detail });
        return;
      }
      case 'run': {
        // a ready-made command, by its id in the catalog: the controller shows it before it runs
        const cmd = findCommand(await this.catalog.get(), id);
        if (!cmd) {
          void vscode.window.showWarningMessage('That command is no longer in the catalog.');
          return;
        }
        const host = this.hostOf(msg);
        await scripts.run({ id: commandScript(cmd, cmd.source).id }, host ? { hosts: [host] } : { ask: true });
        return;
      }
      case 'install': {
        const action = msg.action === 'uninstall' || msg.action === 'check' ? msg.action : 'install';
        const variant = text(msg.variant);
        await scripts.install(text(msg.app), { host: this.hostOf(msg), variantId: VARIANT_ID.test(variant) ? variant : undefined, action });
        return;
      }
      case 'add': {
        const command = text(msg.command);
        const variant = text(msg.variant);
        const made = command
          ? await scripts.addToScripts({ commandId: command })
          : await scripts.addToScripts({ appId: text(msg.app), variantId: VARIANT_ID.test(variant) ? variant : undefined, os: this.resolve(this.aim).os });
        this.send(target, { type: 'added', id: made?.id ?? '', name: made?.name ?? '' });
        return;
      }
      case 'copy': {
        const found = this.copyText(await this.catalog.get(), msg);
        if (found) {
          await vscode.env.clipboard.writeText(found);
        }
        this.send(target, { type: 'copied', ok: !!found, lines: found ? found.split('\n').length : 0 });
        return;
      }
      case 'edit':
        // "Open in My Scripts" after a copy was added
        if (scripts.get(id)) {
          this.showScripts({ id });
        }
        return;
      case 'check': {
        const result = await this.catalog.refresh(true);
        this.send(target, { type: 'checked', result });
        await this.postMarket();
        return;
      }
      case 'detect':
        await this.detect(target, msg);
        return;
      case 'command':
        await this.command(MARKET_COMMANDS, id);
        return;
    }
  }

  dispose(): void {
    this.scriptsPage?.panel.dispose();
    this.marketPage?.panel.dispose();
    this.watching?.dispose();
    this.watching = undefined;
    this.subs.forEach(s => s.dispose());
  }
}
