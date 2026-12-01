import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ago } from './backups';
import { catalogAddressProblem } from './catalog';
import { CatalogService } from './catalogService';
import { HEALTH_METHODS, intervalSeconds } from './health';
import { missingKeys } from './keys';
import { SHORTCUTS, keyCaps } from './shortcuts';
import { pickerFormatting, setPickerFormatting, setSettings } from './sshConfig';
import { readRecent } from './startModel';
import { RECENT_KEY, setStartSetting, startSettings } from './startPage';
import { PACKED_NOTE, PACKED_TITLE } from './scriptEngine';
import { promptAssistant } from './catalog';
import { PROMPT_ASSISTANTS } from './scriptTypes';
import { Store, collapseHome } from './store';
import { SYNC_MODES, SyncMode } from './sync';
import { SyncController } from './syncController';
import { remoteListPreview } from './preview';
import { ScriptsController } from './scriptsController';
import { placePending } from './scriptsPlace';
import { OS_DETECT_MODES, ROW_BUTTONS, SCRIPT_CLICKS, SCRIPT_CONFIRMS, SCRIPT_LOCATIONS, SCRIPT_RECENTS, SCRIPT_RUN_SETTINGS } from './scriptTypes';
import { artUris, page, webviewOptions } from './ui';

/** Settings a page may change in the `#@ssh-manager` line, with the values it may set. */
const FILE_SETTINGS: Record<string, string[]> = {
  sort: ['file', 'name'],
  click: ['none', 'terminal', 'window', 'newWindow', 'edit'],
  favorites: ['on', 'off'],
  autoicon: ['on', 'off'],
  'remote-subfolders': ['dashes', 'arrow', 'off'],
  'remote-favorites': ['on', 'off'],
};

/** Settings under `sshManager.scripts.` a page may change, with the values each one has. The place of the list is not here: changing it also moves the list. */
const SCRIPT_SETTINGS: Record<string, readonly (string | number)[]> = {
  run: SCRIPT_RUN_SETTINGS,
  click: SCRIPT_CLICKS,
  confirm: SCRIPT_CONFIRMS,
  rowButton: ROW_BUTTONS,
  recent: SCRIPT_RECENTS,
  detectSystem: OS_DETECT_MODES,
};
/** as many catalogs of the user's own as the Market reads */
const MAX_CATALOGS = 20;

/** The values a page may set for a key, from a list of this file's own; nothing for a key that is not in it (`__proto__` included). */
function allowed<T>(list: Record<string, readonly T[]>, key: string): readonly T[] {
  return Object.prototype.hasOwnProperty.call(list, key) ? list[key] : [];
}

function size(bytes: number): string {
  return bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** The settings page and the setup wizard: two webview panels over the same state and actions. */
export class Panels implements vscode.Disposable {
  private settingsPanel: vscode.WebviewPanel | undefined;
  private wizardPanel: vscode.WebviewPanel | undefined;
  /** what the wizard page shows: the whole setup, or the tour of what an update brought */
  private wizardMode: 'setup' | 'update' = 'setup';
  private readonly subs: vscode.Disposable[] = [];
  /** the "Scripts & Market" section asked for the catalogs: from then on they are kept up to date for it */
  private wantsCatalogs = false;

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly store: Store,
    private readonly sync: SyncController,
    private readonly scripts: ScriptsController,
    private readonly catalog: CatalogService,
  ) {
    const refresh = () => this.post();
    this.subs.push(
      store.onDidChange(refresh),
      sync.onDidChange(refresh),
      // the config file or the sync setup is another one, or the window is (not) sure of them
      store.settings.onDidChange(refresh),
      vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('sshManager') && refresh()),
      // an update arrived, or the list of the user's catalogs is another one
      catalog.onDidChange(() => void this.loadCatalogs()),
    );
  }

  /** Opens the settings page, optionally at a section (general, home, status, scripts, folders, picker, backups, sync, keys, shortcuts, help). */
  showSettings(section?: string): void {
    if (!this.settingsPanel) {
      this.settingsPanel = this.create('sshManager.settingsPage', 'SCM Settings', ['components.js', 'settings.js']);
      this.settingsPanel.onDidDispose(() => {
        this.settingsPanel = undefined;
        this.wantsCatalogs = false;
      });
    }
    this.settingsPanel.reveal();
    if (section) {
      void this.settingsPanel.webview.postMessage({ type: 'section', id: section });
    }
  }

  /**
   * Opens the setup wizard. `restart` goes back to its first step. `mode` "update" is the short tour
   * of what a new version brought: the same page with only the steps that are new.
   */
  showWizard(restart = false, mode: 'setup' | 'update' = 'setup'): void {
    this.wizardMode = mode;
    if (!this.wizardPanel) {
      this.wizardPanel = this.create('sshManager.wizard', 'SCM Setup', ['components.js', 'wizard.js']);
      this.wizardPanel.onDidDispose(() => (this.wizardPanel = undefined));
    } else if (restart) {
      void this.wizardPanel.webview.postMessage({ type: 'restart' });
    }
    this.wizardPanel.title = mode === 'update' ? 'SCM What’s New' : 'SCM Setup';
    this.wizardPanel.reveal();
    // an open page learns which of the two it is now
    this.post();
  }

  private create(viewType: string, title: string, scripts: string[]): vscode.WebviewPanel {
    const uri = this.context.extensionUri;
    const panel = vscode.window.createWebviewPanel(viewType, title, vscode.ViewColumn.Active, { ...webviewOptions(uri), retainContextWhenHidden: true });
    panel.iconPath = vscode.Uri.joinPath(uri, 'media', 'icon.png');
    panel.webview.html = page(panel.webview, uri, { title, scripts });
    panel.webview.onDidReceiveMessage(msg => void this.handle(panel, msg));
    panel.onDidChangeViewState(() => {
      if (panel.visible) {
        this.post();
        // the list of the user's catalogs may have changed while the page was in the background
        void this.loadCatalogs();
      }
    });
    return panel;
  }

  /** Draws the open pages again: for something they show that changed without a setting or the config file changing. */
  refresh(): void {
    this.post();
  }

  private post(): void {
    for (const panel of [this.settingsPanel, this.wizardPanel]) {
      if (panel?.visible) {
        void panel.webview.postMessage({ type: 'state', state: this.state(panel.webview) });
      }
    }
  }

  /**
   * Reads the catalogs for the "Scripts & Market" section (their version, and whether the user's
   * own ones could be loaded), then posts. The extension's repository is not asked for an update:
   * looking at a setting is not a look at the Market. An address the user added is read, because
   * the section says whether it works.
   */
  private async loadCatalogs(): Promise<void> {
    if (!this.wantsCatalogs || !this.settingsPanel?.visible) {
      return;
    }
    try {
      await this.catalog.get({ update: false });
    } catch {
      // the section then says that nothing is known yet
    }
    this.post();
  }

  /** The user's own catalogs as the setting lists them: trimmed, each once, in the order they were written. */
  private catalogEntries(): string[] {
    const raw = vscode.workspace.getConfiguration('sshManager').get<unknown>('market.catalogs');
    const out: string[] = [];
    for (const item of Array.isArray(raw) ? raw : []) {
      const entry = typeof item === 'string' ? item.trim() : '';
      if (entry && !out.includes(entry)) {
        out.push(entry);
      }
    }
    return out;
  }

  /** Scripts and the Market, for their settings section. Nothing here reads the scripts file or logs in anywhere. */
  private scriptsState(now: Date): object {
    const { scripts, catalog } = this;
    const status = catalog.status();
    const merged = catalog.peek();
    const official = status.sources.filter(s => s.official && !s.error && typeof s.version === 'number');
    const entries = this.catalogEntries();
    return {
      location: scripts.location(),
      // no place was chosen and the list is not next to the terminal yet: it is put there at the first quiet moment (scriptsPlace.ts)
      placePending: placePending(scripts.placeFacts()),
      run: scripts.runSetting(),
      click: scripts.clickAction(),
      askBeforeTyping: scripts.askBeforeTyping(),
      confirm: scripts.confirmSetting(),
      rowButton: scripts.rowButtons(),
      recent: scripts.recentCount(),
      detectSystem: scripts.detectMode(),
      file: collapseHome(scripts.filePath()),
      market: {
        updates: status.updates,
        assistant: promptAssistant(vscode.workspace.getConfiguration('sshManager').get<unknown>('market.assistant')),
        // 0 = not read yet
        version: official.length ? Math.max(...official.map(s => s.version as number)) : 0,
        checked: typeof status.lastCheck === 'number' ? ago(new Date(status.lastCheck), now) : '',
        loaded: !!merged,
        max: MAX_CATALOGS,
        catalogs: entries.map((entry, i) => {
          // the Market reads the first twenty, each under the id `custom:<place in the list>`
          const source = i < MAX_CATALOGS ? status.sources.find(s => s.id === `custom:${i + 1}` && s.origin === entry) : undefined;
          return {
            entry,
            name: source && !source.error ? source.label : '',
            error: i >= MAX_CATALOGS ? `Only the first ${MAX_CATALOGS} catalogs are read.` : (source?.error ?? ''),
            entries: source && merged ? merged.apps.filter(a => a.source === source.id).length + merged.commands.filter(c => c.source === source.id).length : 0,
            known: i >= MAX_CATALOGS || !!source,
          };
        }),
      },
    };
  }

  private state(webview: vscode.Webview): object {
    const { store, sync } = this;
    const doc = store.doc;
    const hosts = doc.hosts.filter(h => !h.isPattern);
    const preview = remoteListPreview(doc);
    const missing = new Map<string, { hostId: string; alias: string; keys: string[] }>();
    for (const m of missingKeys(doc, os.homedir())) {
      const entry = missing.get(m.hostId) ?? { hostId: m.hostId, alias: m.alias, keys: [] };
      entry.keys.push(m.key);
      missing.set(m.hostId, entry);
    }
    const status = sync.status;
    const now = new Date();
    return {
      version: String(this.context.extension.packageJSON.version ?? ''),
      wizardMode: this.wizardMode,
      packedNote: { title: PACKED_TITLE, text: PACKED_NOTE },
      art: artUris(webview, this.context.extensionUri),
      config: {
        path: collapseHome(store.configPath),
        exists: store.exists,
        isDefault: store.isDefaultPath,
        // this window goes on with other values than the settings say (localSettings.ts): the page says so, with the reason
        // ('misread': it does not find its settings; 'profile': this profile had something else), and offers the two ways out
        held: store.settings.heldWhy ?? false,
        hosts: hosts.length,
        folders: doc.groups.length,
        subfolders: doc.groups.reduce((n, g) => n + g.sections.length, 0),
        loose: doc.rootHosts.filter(h => !h.isPattern).length,
      },
      s: {
        sort: doc.settings.sort ?? 'file',
        click: doc.settings.click ?? 'none',
        favorites: doc.settings.favorites ?? 'on',
        autoicon: doc.settings.autoicon ?? 'on',
        // what is in the file now; "undecided" = no choice recorded yet, it comes on with the next save
        picker: doc.settings['remote-picker'] === 'on' || doc.spacers.length > 0 ? 'on' : 'off',
        pickerUndecided: doc.settings['remote-picker'] === undefined && doc.spacers.length === 0 && pickerFormatting(doc) === 'on',
        subfolders: doc.settings['remote-subfolders'] ?? 'dashes',
        remoteFavorites: doc.settings['remote-favorites'] ?? 'off',
      },
      preview: preview.rows,
      previewMore: preview.more,
      backups: {
        dir: collapseHome(store.backupDir),
        keep: vscode.workspace.getConfiguration('sshManager').get<number>('backup.keep') ?? 30,
        items: store.backups().slice(0, 60).map(b => ({
          file: b.file,
          ago: ago(b.date, now),
          when: b.date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }),
          hosts: b.hosts,
          size: size(b.size),
        })),
      },
      sync: { ...status, lastAgo: status.last ? ago(new Date(status.last), now) : '', modes: SYNC_MODES },
      keys: { withKeys: doc.hosts.filter(h => !h.disabled && h.options.some(o => o.key.toLowerCase() === 'identityfile')).length, missing: [...missing.values()] },
      health: {
        check: vscode.workspace.getConfiguration('sshManager').get<string>('health.check') ?? 'ssh',
        animation: vscode.workspace.getConfiguration('sshManager').get<boolean>('health.animation') !== false,
        interval: intervalSeconds(vscode.workspace.getConfiguration('sshManager').get('health.interval') ?? 300),
      },
      home: { ...startSettings(), recentCount: readRecent(this.context.globalState.get(RECENT_KEY)).length, panelClick: doc.settings.click ?? 'none' },
      scripts: this.scriptsState(now),
      shortcuts: SHORTCUTS.map(s => ({ command: s.command, label: s.label, caps: keyCaps(s, process.platform), where: s.where, group: s.group })),
    };
  }

  private async handle(panel: vscode.WebviewPanel, msg: any): Promise<void> {
    const { store, sync } = this;
    const cfg = vscode.workspace.getConfiguration('sshManager');
    switch (msg?.type) {
      case 'ready':
        void panel.webview.postMessage({ type: 'state', state: this.state(panel.webview) });
        return;
      case 'set': {
        const key = String(msg.key);
        const value = String(msg.value);
        if (allowed(FILE_SETTINGS, key).includes(value)) {
          await store.mutate(d => setSettings(d, { [key]: value }));
        }
        return;
      }
      case 'picker':
        await store.mutate(d => setPickerFormatting(d, !!msg.on));
        return;
      case 'keep': {
        const n = Math.floor(Number(msg.value));
        if (n >= 1 && n <= 500) {
          await cfg.update('backup.keep', n, vscode.ConfigurationTarget.Global);
        }
        return;
      }
      case 'health': {
        if (msg.key === 'check' && (HEALTH_METHODS as readonly string[]).includes(String(msg.value))) {
          await cfg.update('health.check', String(msg.value), vscode.ConfigurationTarget.Global);
        } else if (msg.key === 'animation') {
          await cfg.update('health.animation', !!msg.value, vscode.ConfigurationTarget.Global);
        } else if (msg.key === 'interval' && [0, 60, 300, 900].includes(Number(msg.value))) {
          await cfg.update('health.interval', Number(msg.value), vscode.ConfigurationTarget.Global);
        }
        return;
      }
      case 'home':
        await setStartSetting(String(msg.key), msg.value);
        return;
      case 'scripts': {
        const key = String(msg.key);
        if (key === 'location') {
          if ((SCRIPT_LOCATIONS as readonly string[]).includes(String(msg.value))) {
            // the same as "Move Scripts Panel…" with the place already chosen: it writes the setting and moves the list
            await vscode.commands.executeCommand('sshManager.scriptsLocation', String(msg.value));
          }
          return;
        }
        if (key === 'askBeforeTyping') {
          // a switch: only a real yes or no is written
          if (typeof msg.value === 'boolean') {
            await cfg.update('scripts.askBeforeTyping', msg.value, vscode.ConfigurationTarget.Global);
          }
          return;
        }
        const value = key === 'recent' ? Number(msg.value) : String(msg.value);
        if (allowed(SCRIPT_SETTINGS, key).includes(value)) {
          await cfg.update(`scripts.${key}`, value, vscode.ConfigurationTarget.Global);
        }
        return;
      }
      case 'market':
        if (msg.key === 'updates' && typeof msg.value === 'boolean') {
          await cfg.update('market.updates', msg.value, vscode.ConfigurationTarget.Global);
        }
        if (msg.key === 'assistant' && (PROMPT_ASSISTANTS as readonly string[]).includes(String(msg.value))) {
          await cfg.update('market.assistant', msg.value, vscode.ConfigurationTarget.Global);
        }
        return;
      case 'catalogs':
        // the section is on screen: read the catalogs, so it can say their version and what came of the user's own
        this.wantsCatalogs = true;
        await this.loadCatalogs();
        return;
      case 'addCatalog':
        await this.addCatalog(msg.how === 'address' ? 'address' : 'file');
        return;
      case 'removeCatalog': {
        // only an entry that is in the list
        const entries = this.catalogEntries();
        const entry = String(msg.entry);
        if (entries.includes(entry)) {
          await cfg.update('market.catalogs', entries.filter(e => e !== entry), vscode.ConfigurationTarget.Global);
        }
        return;
      }
      case 'openScriptsFolder': {
        const file = this.scripts.filePath();
        // the file itself when there is one, so it is the one selected in the folder
        try {
          if (!fs.existsSync(file)) {
            throw new Error('no scripts file yet');
          }
          await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
        } catch {
          await vscode.env.openExternal(vscode.Uri.file(path.dirname(file)));
        }
        return;
      }
      case 'backupNow':
        await vscode.commands.executeCommand('sshManager.backupNow');
        return;
      case 'openBackups':
        await vscode.commands.executeCommand('sshManager.openBackups');
        return;
      case 'restoreBackup':
      case 'compareBackup': {
        // only files that really are backups of this config
        const backup = store.backups().find(b => b.file === msg.file);
        if (backup) {
          await vscode.commands.executeCommand(msg.type === 'restoreBackup' ? 'sshManager.restoreBackup' : 'sshManager.compareBackup', backup.file);
        }
        return;
      }
      case 'syncSetup': {
        const mode = String(msg.mode) as SyncMode;
        await sync.setup(['copy', 'link', 'include'].includes(mode) ? mode : undefined);
        return;
      }
      case 'syncNow':
        await sync.syncNow(true);
        return;
      case 'syncOff':
        await vscode.commands.executeCommand('sshManager.syncOff');
        return;
      case 'checkKeys':
        await vscode.commands.executeCommand('sshManager.checkKeys');
        return;
      case 'setupKey': {
        const host = store.doc.hosts.find(h => h.id === msg.hostId);
        if (host) {
          await vscode.commands.executeCommand('sshManager.setupKey', { type: 'host', host });
        }
        return;
      }
      case 'keybindings':
        await vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', `@ext:${this.context.extension.id}`);
        return;
      case 'browseConfig': {
        if (store.settings.values.held) {
          void store.settings.askHeld('The config file was not changed.');
          return;
        }
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          defaultUri: vscode.Uri.file(path.dirname(store.configPath)),
          openLabel: 'Manage This File',
          title: 'Choose the SSH config file to manage',
        });
        if (picked?.length && picked[0].scheme !== 'file') {
          void vscode.window.showWarningMessage('Choose a file on this computer. A file on the remote machine cannot be read from here.');
          return;
        }
        if (picked?.length) {
          await this.setConfigFile(collapseHome(picked[0].fsPath));
        }
        return;
      }
      case 'resetConfig':
        await this.setConfigFile(undefined);
        return;
      case 'heldKeep': {
        const r = await store.settings.keepRemembered();
        if (!r.ok) {
          await store.settings.report(r);
        }
        return;
      }
      case 'heldFollow':
        store.settings.followSettings();
        return;
      case 'command': {
        const id = String(msg.id);
        if (/^sshManager\.[A-Za-z]+$/.test(id)) {
          await vscode.commands.executeCommand(id);
          this.post(); // some commands change what this page shows without touching the config
        }
        return;
      }
      case 'finish':
        this.wizardPanel?.dispose();
        await vscode.commands.executeCommand('sshManager.hosts.focus');
        return;
    }
  }

  /** Chooses the config file to manage (`undefined`: ~/.ssh/config again), and says so when the setting could not be saved. */
  private async setConfigFile(file: string | undefined): Promise<void> {
    const r = await this.store.settings.set({ configFile: file });
    if (!r.ok) {
      await this.store.settings.report(r);
    }
  }

  /** Asks for a catalog file or address of the user's own and adds it to the setting `market.catalogs`. */
  private async addCatalog(how: 'file' | 'address'): Promise<void> {
    const entries = this.catalogEntries();
    if (entries.length >= MAX_CATALOGS) {
      void vscode.window.showInformationMessage(`The Market reads up to ${MAX_CATALOGS} catalogs of your own. Remove one first.`);
      return;
    }
    let entry: string | undefined;
    if (how === 'file') {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: false,
        title: 'Add a Catalog File',
        openLabel: 'Add Catalog',
        filters: { 'Catalog file': ['json'] },
        // a folder on this computer: without it, a window that is connected to a remote would browse the remote's files, and the catalog is read here
        defaultUri: vscode.Uri.file(os.homedir()),
      });
      if (picked?.length && picked[0].scheme !== 'file') {
        void vscode.window.showWarningMessage('Choose a file on this computer. A file on the remote machine cannot be read from here.');
        return;
      }
      entry = picked?.length ? collapseHome(picked[0].fsPath) : undefined;
    } else {
      entry = (await vscode.window.showInputBox({
        title: 'Add a Catalog Address',
        prompt: 'The https:// address of a catalog file. It is read when you open the Market; its entries are marked as not checked.',
        placeHolder: 'https://example.com/catalog.json',
        ignoreFocusOut: true,
        validateInput: v => (v.trim() ? catalogAddressProblem(v) : undefined),
      }))?.trim();
      if (entry && catalogAddressProblem(entry)) {
        entry = undefined;
      }
    }
    if (!entry) {
      return;
    }
    if (entries.includes(entry)) {
      void vscode.window.showInformationMessage('That catalog is in the list already.');
      return;
    }
    try {
      await vscode.workspace.getConfiguration('sshManager').update('market.catalogs', [...entries, entry], vscode.ConfigurationTarget.Global);
    } catch (e: any) {
      void vscode.window.showErrorMessage(`SSH Config Manager: could not save the setting: ${e?.message ?? e}`);
    }
  }

  dispose(): void {
    this.settingsPanel?.dispose();
    this.wizardPanel?.dispose();
    this.subs.forEach(s => s.dispose());
  }
}
