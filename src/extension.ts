import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { PublicKey, addIdentityFile, installKeyCommand, keyFileName, keygenArgs, listPublicKeys, missingKeys } from './keys';
import {
  Container, Host, addGroup, addSection, allContainers, connectName, containerPath, deleteContainer, deleteHost,
  PROVIDERS, findContainer, findHost, hostTags, hostToForm, optionAll, isDisabled, moveGroup, moveHost, moveSection, option, parse, renameContainer, setContainerAttrs, setContainerEnabled, setHostAttrs, setHostEnabled, setPickerFormatting, skipsSectionLevel,
} from './sshConfig';
import { ago } from './backups';
import { CatalogService } from './catalogService';
import { DoctorPanels } from './doctorPanel';
import { HEALTH_METHODS, HealthMethod, normalizeCheck, urlProblem } from './health';
import { HealthController } from './healthController';
import { clickGate } from './hostRows';
import { openHostEditor } from './hostEditor';
import { Panels } from './panels';
import { describeFilter, emptyFilter } from './search';
import { folderProblem, sshInFolder } from './remote';
import { findRemoteProvider, suggestedProvider } from './remoteProvider';
import { osLabel } from './osProbe';
import { appliesTo } from './scriptEngine';
import { colorFolder, deleteFolder, newFolder, renameFolder } from './scriptFolderActions';
import { ScriptPanels } from './scriptPanels';
import { ScriptsController } from './scriptsController';
import { LocalSettings } from './localSettings';
import { firstLine } from './scriptsModel';
import { QUESTIONS_COMMAND, questionsSign } from './questions';
import { AUTO_PLACE_KEY, LOCATION_KEY, placePending, placer } from './scriptsPlace';
import { SCRIPTS_VIEW_ID, ScriptNode, createScriptsView } from './scriptsTree';
import { SCRIPT_LOCATIONS, Script, ScriptLocation } from './scriptTypes';
import { SearchViewProvider } from './searchView';
import { DotStatus, Theme, folderStatus, statusIconName, statusIconSvg } from './statusIcon';
import { NEWS_KEY, NEWS_VERSION, feedbackUrl, newsToShow, opensOnStartup, systemName } from './startModel';
import { StartPage } from './startPage';
import { Store, collapseHome, expandHome } from './store';
import { SyncController } from './syncController';
import { COLORS, HOST_ROW_CLICK, HostNode, HostTree, ICONS, Node, RowNode, autoIcon, esc, hostDetail, hostSummary, isFav } from './tree';

/** Set by the window that opened the setup of a first start, so that another window that starts with it does not open it too. */
const WIZARD_OPENED_KEY = 'wizard.opened';

export function activate(context: vscode.ExtensionContext): { activationMs: number } {
  const started = Date.now();
  // Created first, with a fixed id, so nothing later in activation can keep it from showing
  // and VS Code remembers whether the user hid it (status bar context menu).
  const status = vscode.window.createStatusBarItem('sshManager.status', vscode.StatusBarAlignment.Left, 10000);
  status.name = 'SSH Config Manager';
  status.text = '$(plug) SSH';
  status.tooltip = 'SSH Config Manager: connect to a host';
  status.command = 'sshManager.quickConnect';
  status.show();
  context.subscriptions.push(status);

  // the log: what went wrong and what to do about it, for "Show Details" and for bug reports
  const output = vscode.window.createOutputChannel('SSH Config Manager');
  context.subscriptions.push(output);
  const log = (line: string) => output.appendLine(`${new Date().toLocaleTimeString()}  ${line}`);
  // which config file, and how it is shared: this computer's own settings, the same in every window (localSettings.ts).
  // `wizard.shown` is set at the end of the first start in a profile: when it is there, the extension ran in this profile before.
  const settings = new LocalSettings({
    dir: context.globalStorageUri.fsPath, profile: context.globalState, usedBefore: context.globalState.get<boolean>('wizard.shown') === true, log,
  });
  context.subscriptions.push(settings);
  // Its questions, and the one about scripts in another place, are messages that leave the screen by themselves: while one
  // has no answer, a sign in the status bar says so, and a click on it (or the command) asks again.
  context.subscriptions.push(
    questionsSign(settings.questions),
    vscode.commands.registerCommand(QUESTIONS_COMMAND, () => settings.questions.show()),
  );
  const store = new Store(vscode.Uri.joinPath(context.globalStorageUri, 'backups').fsPath, log, settings);
  const tree = new HostTree(store);
  const view = vscode.window.createTreeView('sshManager.hosts', {
    treeDataProvider: tree,
    dragAndDropController: tree,
    canSelectMany: true,
    showCollapseAll: true,
  });

  // up / down dots: checked while the Hosts panel is visible, and on Refresh
  const health = new HealthController(store);
  tree.health = alias => health.get(alias);
  // the dot is drawn onto the host's icon, handed to VS Code as an inline image
  const statusIcons = new Map<string, vscode.Uri>();
  tree.statusIcon = (icon, color, state) => {
    const animate = vscode.workspace.getConfiguration('sshManager').get<boolean>('health.animation') !== false;
    const one = (theme: Theme) => {
      const name = statusIconName(icon, color, state, animate, theme);
      let uri = statusIcons.get(name);
      if (!uri) {
        const svg = statusIconSvg(icon, color, state, animate, theme);
        uri = vscode.Uri.parse('data:image/svg+xml;base64,' + Buffer.from(svg, 'utf8').toString('base64'));
        statusIcons.set(name, uri);
      }
      return uri;
    };
    return { light: one('light'), dark: one('dark') };
  };
  health.setVisible(view.visible);
  context.subscriptions.push(
    health,
    health.onDidChange(() => tree.redraw()),
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('sshManager.health.animation') && tree.redraw()),
  );

  const search = new SearchViewProvider(store, tree);
  const sync = new SyncController(store, context.globalState);

  // Scripts and the Market. Nothing is read here: the scripts file and the catalog are loaded when
  // a list or a page first shows them, and no server is logged in to before the user runs something on it.
  const catalog = new CatalogService(context, log);
  // The extension itself has just brought a terminal to the front, with the cursor in it: for a connect, or for a script
  // the user ran or typed. Never what the user or another extension does with a terminal. See "the default place" below.
  const terminalShown = new vscode.EventEmitter<void>();
  context.subscriptions.push(terminalShown);
  const scripts = new ScriptsController(context, store, catalog, {
    log,
    pickHost: node => pickHost(node),
    noteConnected: h => home.noteConnected(h),
    terminalShown: () => terminalShown.fire(),
  });

  const panels = new Panels(context, store, sync, scripts, catalog);
  context.subscriptions.push(sync, panels);

  // what is selected, for the keyboard shortcuts that only make sense on a host or on a folder
  const selectionKind = () => {
    const n = view.selection[0];
    return !n ? '' : n.type === 'container' ? 'folder' : n.type === 'host' ? (n.host.isPattern ? 'pattern' : 'host') : 'other';
  };
  const setSelection = () => vscode.commands.executeCommand('setContext', 'sshManager.selection', selectionKind());
  context.subscriptions.push(view.onDidChangeSelection(setSelection));
  setSelection();

  const refreshChrome = () => {
    view.description = tree.filtered ? `filter: ${describeFilter(tree.currentFilter)}` : undefined;
    const p = store.problem;
    view.message = p ? `${p.title}. ${p.why}${p.retrying ? ' Trying again by itself…' : ''} Details: ⋯ → Show Log.` : undefined;
  };
  // Tell once per problem, with a way to act. A file that is only briefly unavailable (a cloud
  // folder catching up) is read again by itself; say so only if it is still unreadable a moment later.
  let told = false;
  let tellTimer: ReturnType<typeof setTimeout> | undefined;
  const tellProblem = () => {
    if (!store.problem) {
      told = false;
      clearTimeout(tellTimer);
      tellTimer = undefined;
      return;
    }
    if (told || tellTimer) {
      return;
    }
    tellTimer = setTimeout(async () => {
      tellTimer = undefined;
      const p = store.problem;
      if (!p || told) {
        return;
      }
      told = true;
      const retry = 'Try Again';
      const details = 'Show Details';
      const pick = await vscode.window.showWarningMessage(`SSH Config Manager: ${p.title}. ${p.why}`, retry, details);
      if (pick === retry) {
        store.reload();
        if (store.problem) {
          told = false;
        } else {
          vscode.window.setStatusBarMessage('SSH config read again.', 4000);
        }
      } else if (pick === details) {
        output.show(true);
      }
    }, store.problem.retrying ? 6000 : 300);
  };
  context.subscriptions.push({ dispose: () => clearTimeout(tellTimer) });
  store.onDidChange(tellProblem);
  tellProblem();
  store.onDidChange(refreshChrome);
  tree.onDidChangeFilter(refreshChrome);
  refreshChrome();

  context.subscriptions.push(
    store,
    view,
    vscode.window.registerWebviewViewProvider(SearchViewProvider.id, search),
  );

  // ---- pickers used when a command is run from the palette instead of the tree

  const pickHost = async (node: Node | undefined, editable = false): Promise<Host | undefined> => {
    if (node?.type === 'host') {
      return node.host;
    }
    const items = hostItems(editable);
    if (!items.some(i => i.h)) {
      // an empty list with "Select a host" above it says nothing. The message is not waited for: the command that asked ends here.
      const add = 'New Host';
      const none = !store.doc.hosts.length && !store.included.some(d => d.hosts.length);
      void vscode.window
        .showInformationMessage(
          none ? 'There are no hosts yet. Add one first, then try again.'
            : editable ? 'There is no host here that can be changed. Hosts from Include files are read-only.'
              : 'There is no host to connect to: every entry is a pattern or is disabled.',
          add,
        )
        .then(pick => (pick === add ? vscode.commands.executeCommand('sshManager.addHost') : undefined))
        .then(undefined, e => log(`Could not open the form for a new host: ${e?.message ?? e}`));
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select a host',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    return picked?.h;
  };

  /** Hosts as quick-pick rows, with a real heading per group instead of fake separator hosts. */
  type HostItem = vscode.QuickPickItem & { h?: Host; spacer?: boolean };
  const hostItems = (editable: boolean, spaced = false): HostItem[] => {
    const { doc, included } = store;
    const out: HostItem[] = [];
    const usable = (h: Host) => (editable ? !h.readonly : !!connectName(h));
    // The quick pick has no real tree, so the hierarchy is drawn with header rows and indentation:
    //   PROJECT
    //       sub-folder
    //           host
    const indent = (depth: number) => '  '.repeat(depth);
    const safe = (icon: string, fallback: string) => (/^[a-z0-9-]+$/.test(icon) ? icon : fallback);
    // A quick pick cannot color an icon or badge it, but it shows the glyphs of a color font: the
    // extension's own icon font has every host icon in every color, with the status dot in its corner
    // (scripts/build-icon-font.py). `$(sshm-server-blue-up)` is the blue server icon with a green dot.
    const statusOf = (h: Host) => (h.disabled ? undefined : health.get(connectName(h))?.status);
    const glyph = (icon: string, color?: string, status?: DotStatus) => {
      const c = color && COLORS[color] ? color : 'plain';
      const s = status && status !== 'unknown' ? status : 'none';
      return !ICONS.includes(icon) || (c === 'plain' && s === 'none') ? `$(${safe(icon, 'server')})` : `$(sshm-${icon}-${c}-${s})`;
    };
    const row = (h: Host, depth: number): HostItem => {
      const icon = h.attrs.icon || (doc.settings.autoicon === 'off' ? 'server' : autoIcon(h));
      const tags = hostTags(h).map(t => '#' + t).join(' ');
      return {
        label: `${indent(depth)}${glyph(icon, h.attrs.color, statusOf(h))} ${h.alias}`,
        description: [hostSummary(h), tags].filter(Boolean).join('  '),
        detail: h.attrs.note ? indent(depth) + h.attrs.note : undefined,
        h,
      };
    };
    const header = (title: string, icon: string, depth: number, hosts: Host[], color?: string): HostItem => {
      const down = hosts.filter(h => statusOf(h) === 'down').length;
      return {
        label: `${indent(depth)}${glyph(icon, color, folderStatus(hosts.map(statusOf)))} ${title}`,
        description: down ? `${hosts.length} · ${down} down` : String(hosts.length),
      };
    };
    const gap = () => {
      if (out.length) {
        if (spaced) {
          out.push({ label: ' ', spacer: true }); // empty row = breathing room between projects
        }
        out.push({ label: '', kind: vscode.QuickPickItemKind.Separator });
      }
    };
    const block = (
      title: string,
      icon: string,
      direct: Host[],
      sections: { title: string; icon: string; color?: string; hosts: Host[] }[],
      color?: string,
    ) => {
      const own = direct.filter(usable);
      const subs = sections.map(s => ({ ...s, hosts: s.hosts.filter(usable) })).filter(s => s.hosts.length);
      const total = own.length + subs.reduce((n, s) => n + s.hosts.length, 0);
      if (!total) {
        return;
      }
      gap();
      out.push(header(title, icon, 0, [...own, ...subs.flatMap(s => s.hosts)], color), ...own.map(h => row(h, 1)));
      for (const s of subs) {
        out.push(header(s.title, s.icon, 1, s.hosts, s.color), ...s.hosts.map(h => row(h, 2)));
      }
    };

    if (doc.settings.favorites !== 'off') {
      block('Favorites', 'star-full', doc.hosts.filter(isFav), [], 'yellow');
    }
    const loose = doc.rootHosts.filter(usable);
    if (loose.length) {
      gap();
      out.push(...loose.map(h => row(h, 0)));
    }
    for (const g of doc.groups) {
      const only = skipsSectionLevel(g); // one hand-written sub-folder holding everything: skip that level
      block(
        g.title,
        safe(g.attrs.icon || 'folder-library', 'folder-library'),
        only ? g.sections[0].hosts : g.hosts,
        only ? [] : g.sections.map(x => ({ title: x.title, icon: safe(x.attrs.icon || 'folder', 'folder'), color: x.attrs.color, hosts: x.hosts })),
        g.attrs.color,
      );
    }
    if (!editable) {
      for (const d of included) {
        block(`included: ${d.file.split('/').slice(-2).join('/')}`, 'references', d.hosts, []);
      }
    }
    return out;
  };

  const pickContainer = async (placeHolder: string, current?: Container): Promise<string | undefined> => {
    const items = [
      { label: '$(circle-slash) (not in a folder)', id: '' },
      ...allContainers(store.doc).map(c => ({
        label: `$(folder) ${containerPath(c)}`,
        id: c.id,
        description: c === current ? 'current' : undefined,
      })),
    ];
    return (await vscode.window.showQuickPick(items, { placeHolder }))?.id;
  };

  const askName = (prompt: string, value = '') =>
    vscode.window.showInputBox({
      prompt,
      value,
      validateInput: v => (v.trim() ? undefined : 'A name is required'),
    });

  // ---- connecting

  const sshCommand = (h: Host): string | undefined => {
    const name = connectName(h);
    if (!name) {
      return undefined;
    }
    const q = (s: string) => (/^[\w.@:%+,/-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
    const config = store.sshConfigFile;
    return `ssh ${config ? `-F ${q(config)} ` : ''}${q(name)}`;
  };

  /** Runs a command in a terminal on THIS computer, where the config and keys are. Gives back the terminal it used. */
  const runLocal = async (name: string, cmd: string): Promise<vscode.Terminal | undefined> => {
    if (vscode.env.remoteName) {
      // In a window that is itself connected to a remote, a normal terminal would open ON that
      // remote. The config and keys live on this computer, so ask for a local terminal instead.
      const before = new Set(vscode.window.terminals);
      await vscode.commands.executeCommand('workbench.action.terminal.newLocal');
      const fresh = vscode.window.terminals.find(t => !before.has(t));
      if (fresh) {
        // the other terminals of this window are shells on the remote: this one is not
        scripts.noteLocalTerminal(fresh);
      }
      const local = fresh ?? vscode.window.activeTerminal;
      local?.show();
      local?.sendText(cmd);
      if (local) {
        terminalShown.fire();
      }
      return local;
    }
    const term = vscode.window.createTerminal({ name, iconPath: new vscode.ThemeIcon('remote') });
    term.show();
    term.sendText(cmd);
    terminalShown.fire();
    return term;
  };

  const doctor = new DoctorPanels(context, store, async (name, cmd) => {
    await runLocal(name, cmd);
  });
  context.subscriptions.push(doctor);

  const connectTerminal = async (h: Host) => {
    const name = connectName(h);
    const cmd = sshCommand(h);
    if (!cmd || !name) {
      vscode.window.showInformationMessage(
        h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`,
      );
      return;
    }
    home.noteConnected(h);
    // start in the host's remote folder when it has one
    const term = await runLocal(h.alias, sshInFolder(cmd, h.attrs.folder ?? '', !!option(h, 'RemoteCommand')));
    if (term) {
      // the Scripts list goes by this: a script clicked there is meant for the host of the active terminal
      scripts.noteTerminal(term, name);
    }
  };

  const connectRemote = async (h: Host, reuseWindow: boolean) => {
    const name = connectName(h);
    if (!name) {
      return;
    }
    // Microsoft's Remote - SSH in VS Code, Cursor's own in Cursor, Open Remote - SSH in VSCodium and others
    if (!findRemoteProvider(vscode.extensions.all)) {
      const wanted = suggestedProvider(vscode.env.appName);
      const install = `Find "${wanted.name}"`;
      const pick = await vscode.window.showWarningMessage(
        `Opening a remote window needs an extension that connects over SSH. In ${vscode.env.appName} that is "${wanted.name}".`,
        install, 'Connect in Terminal',
      );
      if (pick === install) {
        await vscode.commands.executeCommand('workbench.extensions.search', wanted.id);
      } else if (pick) {
        connectTerminal(h);
      }
      return;
    }
    home.noteConnected(h);
    const folder = (h.attrs.folder ?? '').trim();
    if (folder && !folderProblem(folder)) {
      // straight into the host's folder instead of an empty remote window
      const uri = vscode.Uri.from({ scheme: 'vscode-remote', authority: `ssh-remote+${name}`, path: folder });
      await vscode.commands.executeCommand('vscode.openFolder', uri, { forceNewWindow: !reuseWindow });
      return;
    }
    await vscode.commands.executeCommand('vscode.newWindow', { remoteAuthority: `ssh-remote+${name}`, reuseWindow });
  };

  // ---- home page: every host one click away, opened when a window starts

  const home = new StartPage(context, store, {
    terminal: h => connectTerminal(h),
    window: h => connectRemote(h, true),
    newWindow: h => connectRemote(h, false),
    edit: h => openHostEditor(store, h.id),
    toggleFavorite: h => store.mutate(d => setHostAttrs(d, h.id, { fav: h.attrs.fav && h.attrs.fav !== '0' ? undefined : '1' })),
    scripts: h => scripts.showHostMenu([h]),
    system: h => {
      // only what is known already: the page never makes anything log in
      const o = scripts.osOf(h);
      return o ? osLabel(o) : undefined;
    },
    status: name => health.get(name)?.status,
    recheck: () => health.check(),
  });
  // status checks run while either the Hosts panel or the home page is on screen
  const watching = () => health.setVisible(view.visible || home.visible);
  context.subscriptions.push(
    home,
    home.onDidChangeVisibility(watching),
    view.onDidChangeVisibility(watching),
    health.onDidChange(() => home.refresh()),
    vscode.commands.registerCommand('sshManager.home', () => home.show()),
    vscode.commands.registerCommand('sshManager.clearRecentHosts', () => home.clearRecent()),
  );

  // ---- commands

  // Run from a menu, a command gets the row it was opened on. Run from a keyboard shortcut (or the
  // Command Palette) it gets nothing, and acts on what is selected in the Hosts list.
  const reg = (id: string, fn: (node?: Node, selected?: Node[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, (node?: Node, selected?: Node[]) =>
        node === undefined && view.selection.length ? fn(view.selection[0], [...view.selection]) : fn(node, selected)),
    );
  const regPlain = (id: string, fn: (...args: any[]) => unknown) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  regPlain('sshManager.showLog', () => output.show(true));
  // Feedback: a new issue in the extension's GitHub repository, opened in the browser. Only the versions and the kind of
  // system are filled in, so nothing about the user's hosts leaves the computer unless they write it there themselves.
  regPlain('sshManager.feedback', async () => {
    const issues = 'https://github.com/VRXT/ssh-config-manager/issues';
    const about = `SSH Config Manager ${context.extension.packageJSON.version} · ${vscode.env.appName} ${vscode.version} · ${systemName(process.platform)}`;
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(bug) Report a Problem', detail: 'Something does not work as it should', url: feedbackUrl(issues, 'bug', about) },
        { label: '$(lightbulb) Suggest an Idea', detail: 'A feature, an app or a prompt you would like to see', url: feedbackUrl(issues, 'idea', about) },
        { label: '$(github) See What Others Reported', detail: 'The list of open issues', url: issues },
      ],
      { title: 'Send Feedback', placeHolder: 'It opens GitHub in your browser. You need a GitHub account to write there.' },
    );
    if (picked) {
      await vscode.env.openExternal(vscode.Uri.parse(picked.url, true));
    }
  });
  reg('sshManager.refresh', () => {
    store.reload();
    void health.check();
  });

  // ---- server status: the up / down dot next to each host

  const METHOD_NAMES: Record<HealthMethod, string> = { off: 'Off', ssh: 'SSH port', ping: 'Ping', http: 'Web address (HTTP)' };

  reg('sshManager.checkHealth', async (node, selected) => {
    const picked = (selected?.length ? selected : node ? [node] : []).filter(n => n.type === 'host').map(n => connectName((n as { host: Host }).host));
    const only = picked.filter((a): a is string => !!a);
    if (health.method === 'off' && !store.doc.hosts.some(h => normalizeCheck(h.attrs.check) && normalizeCheck(h.attrs.check) !== 'off')) {
      const on = await vscode.window.showInformationMessage('Server status checks are off.', 'Turn On', 'Settings');
      if (on === 'Turn On') {
        await vscode.workspace.getConfiguration('sshManager').update('health.check', 'ssh', vscode.ConfigurationTarget.Global);
      } else if (on === 'Settings') {
        panels.showSettings('status');
      }
      return;
    }
    await vscode.window.withProgress({ location: { viewId: 'sshManager.hosts' } }, () => health.check(only.length ? only : undefined));
  });

  reg('sshManager.setHealthCheck', async (node, selected) => {
    const nodes = (selected?.length ? selected : node ? [node] : []).filter(n => n.type === 'host' && !n.host.readonly && !n.host.isPattern);
    const hosts = nodes.length ? nodes.map(n => (n as { host: Host }).host) : [await pickHost(undefined, true)].filter((h): h is Host => !!h && !h.readonly);
    if (!hosts.length) {
      return;
    }
    const current = hosts.length === 1 ? normalizeCheck(hosts[0].attrs.check) : '';
    const mark = (v: string) => (hosts.length === 1 && (v === 'url' ? /^http/i.test(current) && current !== 'http' : current === v) ? '  $(check)' : '');
    type Item = vscode.QuickPickItem & { v: string };
    const items: Item[] = [
      { v: '', label: 'Same as the other hosts' + mark(''), description: `now: ${METHOD_NAMES[health.method]}` },
      { v: 'ssh', label: '$(plug) SSH port' + mark('ssh'), description: 'Up when something answers on the host’s SSH port. No login.' },
      { v: 'ping', label: '$(broadcast) Ping' + mark('ping'), description: 'Up when the host answers a ping. Many cloud servers block ping.' },
      { v: 'url', label: '$(globe) Web address…' + mark('url'), description: 'Up when a web page or health URL answers.' },
      { v: 'off', label: '$(circle-slash) Do not check' + mark('off'), description: 'No dot for this host.' },
    ];
    const pick = await vscode.window.showQuickPick(items, {
      title: hosts.length === 1 ? `Status check for ${hosts[0].alias}` : `Status check for ${hosts.length} hosts`,
      placeHolder: 'How to tell whether the server is up',
    });
    if (!pick) {
      return;
    }
    let value: string | undefined = pick.v || undefined;
    if (pick.v === 'url') {
      const first = hosts[0];
      const typed = await vscode.window.showInputBox({
        title: 'Web address to check',
        prompt: 'The server counts as up when this address answers (any answer except a 5xx error).',
        value: /^https?:/i.test(current) ? current : `https://${option(first, 'HostName') || first.alias}/`,
        validateInput: v => urlProblem(v),
      });
      if (typed === undefined) {
        return;
      }
      value = typed.trim();
    }
    await store.mutate(doc => {
      let text = doc.lines.join(doc.eol) + doc.eol;
      let d = doc;
      for (const h of hosts) {
        text = setHostAttrs(d, h.id, { check: value });
        d = parse(text, doc.file);
      }
      return text;
    });
    void health.check(hosts.map(h => connectName(h)).filter((a): a is string => !!a));
  });

  reg('sshManager.filter', () => search.focus());

  reg('sshManager.clearFilter', () => {
    tree.setFilter(emptyFilter());
  });

  reg('sshManager.openConfig', async () => {
    await vscode.window.showTextDocument(vscode.Uri.file(store.configPath));
  });

  // ---- settings page, setup wizard, guide

  regPlain('sshManager.settingsPage', (section?: string) => panels.showSettings(typeof section === 'string' ? section : undefined));
  regPlain('sshManager.settings', () => panels.showSettings());
  regPlain('sshManager.shortcuts', () => panels.showSettings('shortcuts'));
  regPlain('sshManager.wizard', () => panels.showWizard(true));
  regPlain('sshManager.whatsNew', () => panels.showWizard(true, 'update'));
  regPlain('sshManager.walkthrough', () =>
    vscode.commands.executeCommand('workbench.action.openWalkthrough', `${context.extension.id}#sshManager.gettingStarted`, false));

  // ---- Remote-SSH list formatting (headings and gaps in VS Code's own host list)

  regPlain('sshManager.remoteSpacing', async () => {
    // what the file has now (not the default that the next save would apply)
    const on = store.doc.settings['remote-picker'] === 'on' || store.doc.spacers.length > 0;
    const pick = await vscode.window.showQuickPick(
      [
        { label: '$(check) Format the Remote-SSH host list', detail: 'A heading for every folder and subfolder, a blank row between folders, favorites on top', on: true },
        { label: '$(close) Leave it as one plain list', detail: 'Removes those rows from the config file again', on: false },
      ],
      { title: 'Remote-SSH host list', placeHolder: on ? 'Formatting is on now' : 'Formatting is off now' },
    );
    if (pick && pick.on !== on) {
      await store.mutate(d => setPickerFormatting(d, pick.on));
    }
  });

  // the one time it is switched on by default, say so and offer the way back
  context.subscriptions.push(
    store.onDidAutoFormat(async () => {
      const pick = await vscode.window.showInformationMessage(
        'Your folders now also show in VS Code’s Remote-SSH host list, as headings with a gap between folders.',
        'Keep', 'Turn Off', 'Settings',
      );
      if (pick === 'Turn Off') {
        await store.mutate(d => setPickerFormatting(d, false));
      } else if (pick === 'Settings') {
        panels.showSettings('picker');
      }
    }),
  );

  // ---- backups: a folder next to the config file

  regPlain('sshManager.backupNow', () => {
    try {
      const file = store.backupNow();
      vscode.window.showInformationMessage(
        !store.exists ? 'There is no config file to back up yet.' : file ? `Backup saved: ${collapseHome(file)}` : 'Nothing changed since the last backup.',
      );
    } catch (e: any) {
      vscode.window.showErrorMessage(`SSH Config Manager: could not save a backup: ${e?.message ?? e}`);
    }
    store.reload();
  });

  regPlain('sshManager.openBackups', async () => {
    fs.mkdirSync(store.backupDir, { recursive: true, mode: 0o700 });
    await vscode.env.openExternal(vscode.Uri.file(store.backupDir));
  });

  regPlain('sshManager.compareBackup', async (file?: string) => {
    const backup = store.backups().find(b => b.file === file);
    if (backup) {
      await vscode.commands.executeCommand('vscode.diff', vscode.Uri.file(backup.file), vscode.Uri.file(store.configPath), `Backup from ${ago(backup.date)} ↔ Now`);
    }
  });

  regPlain('sshManager.restoreBackup', async (file?: string) => {
    const backups = store.backups();
    if (!backups.length) {
      vscode.window.showInformationMessage('No backups yet. One is saved automatically before every change.');
      return;
    }
    let backup = typeof file === 'string' ? backups.find(b => b.file === file) : undefined;
    if (!backup) {
      const picked = await vscode.window.showQuickPick(
        backups.map(b => ({
          label: `$(history) ${ago(b.date)}`,
          description: `${b.hosts} host${b.hosts === 1 ? '' : 's'}`,
          detail: b.date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' }),
          b,
        })),
        { title: 'Restore the SSH config from a backup', placeHolder: 'Pick the version to go back to', matchOnDetail: true },
      );
      backup = picked?.b;
    }
    if (!backup) {
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      `Restore the config from ${ago(backup.date)}?`,
      { modal: true, detail: `${backup.hosts} host${backup.hosts === 1 ? '' : 's'}, saved ${backup.date.toLocaleString()}.\nThe config as it is now is backed up first, so you can undo this.` },
      'Restore', 'Compare First',
    );
    if (ok === 'Compare First') {
      await vscode.commands.executeCommand('sshManager.compareBackup', backup.file);
      return;
    }
    if (ok !== 'Restore') {
      return;
    }
    try {
      store.replace(fs.readFileSync(backup.file, 'utf8'));
      vscode.window.showInformationMessage(`Config restored from ${ago(backup.date)}.`);
    } catch (e: any) {
      vscode.window.showErrorMessage(`SSH Config Manager: could not restore: ${e?.message ?? e}`);
    }
  });

  // ---- sync between computers, and the keys that sync never carries

  regPlain('sshManager.syncSetup', () => sync.setup());
  regPlain('sshManager.syncNow', () => sync.syncNow(true));
  regPlain('sshManager.syncOff', async () => {
    if (sync.mode === 'off') {
      vscode.window.showInformationMessage('Sync is already off.');
      return;
    }
    const ok = await vscode.window.showWarningMessage(
      'Turn sync off on this computer?',
      { modal: true, detail: 'This computer keeps its own complete copy of the config. The shared file is not deleted, and your other computers are not affected.' },
      'Turn Off',
    );
    if (ok) {
      await sync.turnOff();
    }
  });

  regPlain('sshManager.checkKeys', async () => {
    const missing = missingKeys(store.doc, os.homedir());
    const withKeys = store.doc.hosts.filter(h => !h.disabled && h.options.some(o => o.key.toLowerCase() === 'identityfile')).length;
    if (!missing.length) {
      vscode.window.showInformationMessage(
        withKeys ? `All good: the keys for ${withKeys} host${withKeys === 1 ? '' : 's'} are on this computer.` : 'No host in your config names a key file, so there is nothing to check.',
      );
      return;
    }
    const byHost = new Map<string, { alias: string; keys: string[] }>();
    for (const m of missing) {
      const e = byHost.get(m.hostId) ?? { alias: m.alias, keys: [] };
      e.keys.push(m.key);
      byHost.set(m.hostId, e);
    }
    const picked = await vscode.window.showQuickPick(
      [...byHost].map(([id, e]) => ({ label: `$(warning) ${e.alias}`, description: 'key not on this computer', detail: e.keys.join('   '), id })),
      {
        title: `${byHost.size} host${byHost.size === 1 ? ' uses' : 's use'} an SSH key that is not on this computer`,
        placeHolder: 'Copy the key files here yourself, or pick a host to set up a new key for it',
        matchOnDetail: true,
      },
    );
    const host = picked && store.doc.hosts.find(h => h.id === picked.id);
    if (host) {
      await vscode.commands.executeCommand('sshManager.setupKey', { type: 'host', host });
    }
  });

  reg('sshManager.addHost', node => {
    openHostEditor(store, undefined, node?.type === 'container' ? node.c.id : '');
  });

  reg('sshManager.editHost', async node => {
    const h = await pickHost(node, true);
    if (h && !h.readonly) {
      openHostEditor(store, h.id);
    }
  });

  reg('sshManager.duplicateHost', async node => {
    const h = await pickHost(node, true);
    if (h && !h.readonly) {
      const form = hostToForm(store.doc, h);
      form.alias = `${h.alias}-copy`;
      openHostEditor(store, undefined, form.container, form);
    }
  });

  reg('sshManager.deleteHost', async (node, selected) => {
    const nodes = selected?.length ? selected : node ? [node] : [];
    let hosts = nodes.filter(n => n.type === 'host').map(n => (n as { host: Host }).host).filter(h => !h.readonly);
    if (!hosts.length) {
      const h = await pickHost(undefined, true);
      hosts = h ? [h] : [];
    }
    if (!hosts.length) {
      return;
    }
    const what = hosts.length === 1 ? `"${hosts[0].alias}"` : `${hosts.length} hosts`;
    const ok = await vscode.window.showWarningMessage(
      `Delete ${what} from the SSH config?`,
      { modal: true, detail: 'A backup of the file is kept in the extension storage.' },
      'Delete',
    );
    if (ok) {
      const aliases = hosts.map(h => h.id);
      await store.mutate(doc => {
        let text = doc.lines.join(doc.eol) + doc.eol;
        // delete bottom-up so earlier line numbers stay valid
        for (const h of doc.hosts.filter(x => aliases.includes(x.id)).sort((a, b) => b.start - a.start)) {
          text = deleteHost({ ...doc, lines: text.split(/\r?\n/).slice(0, -1) }, h.id);
        }
        return text;
      });
    }
  });

  reg('sshManager.moveHost', async node => {
    const h = await pickHost(node, true);
    if (!h || h.readonly) {
      return;
    }
    const target = await pickContainer(`Move "${h.alias}" to…`, h.container);
    if (target !== undefined) {
      await store.mutate(d => moveHost(d, h.id, target));
    }
  });

  // Move Up / Move Down: one step among its siblings (hosts in a folder, sub-folders in a
  // project, projects in the file). Also on Alt+Up / Alt+Down while the Hosts view has focus.
  const step = async (node: Node | undefined, dir: -1 | 1) => {
    node ??= view.selection[0];
    if (!node || (node.type !== 'host' && node.type !== 'container')) {
      return;
    }
    if (node.type === 'host' && (node.host.readonly || node.fav)) {
      return;
    }
    if (node.type === 'host' && store.doc.settings.sort === 'name') {
      vscode.window.showInformationMessage('Hosts are sorted by name. Switch "Sort hosts" to "As written in the file" to arrange them by hand.');
      return;
    }
    /** id of the sibling to land in front of; undefined = go last; null = cannot move */
    const target = <T extends { id: string }>(list: T[], id: string): string | undefined | null => {
      const i = list.findIndex(x => x.id === id);
      const j = i + dir;
      if (i < 0 || j < 0 || j >= list.length) {
        return null;
      }
      return dir < 0 ? list[j].id : list[j + 1]?.id;
    };
    await store.mutate(doc => {
      const same = doc.lines.join(doc.eol) + doc.eol;
      if (node.type === 'host') {
        const h = findHost(doc, node.host.id);
        if (!h) {
          return same;
        }
        const before = target(h.container?.hosts ?? doc.rootHosts, h.id);
        return before === null ? same : moveHost(doc, h.id, h.container?.id ?? '', before);
      }
      const c = findContainer(doc, node.c.id);
      if (!c) {
        return same;
      }
      const before = target(c.parent ? c.parent.sections : doc.groups, c.id);
      if (before === null) {
        return same;
      }
      return c.parent ? moveSection(doc, c.id, c.parent.id, before) : moveGroup(doc, c.id, before);
    });
  };
  reg('sshManager.moveUp', node => step(node, -1));
  reg('sshManager.moveDown', node => step(node, 1));

  reg('sshManager.moveSection', async node => {
    if (node?.type !== 'container' || node.c.kind !== 'section') {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      store.doc.groups.map(g => ({ label: `$(folder) ${g.title}`, description: g === node.c.parent ? 'current' : undefined, id: g.id })),
      { placeHolder: `Move subfolder "${node.c.title}" to folder…` },
    );
    if (picked) {
      await store.mutate(d => moveSection(d, node.c.id, picked.id));
    }
  });

  reg('sshManager.toggleFavorite', async node => {
    const h = await pickHost(node, true);
    if (h && !h.readonly) {
      const starred = !!h.attrs.fav && h.attrs.fav !== '0';
      await store.mutate(d => setHostAttrs(d, h.id, { fav: starred ? undefined : '1' }));
    }
  });

  reg('sshManager.toggleEnabled', async (node, selected) => {
    const nodes = selected?.length && selected.includes(node!) ? selected : node ? [node] : [];
    const targets = nodes.filter(n => (n.type === 'host' && !n.host.readonly) || n.type === 'container');
    if (!targets.length) {
      const h = await pickHost(undefined, true);
      if (h) {
        await store.mutate(d => setHostEnabled(d, h.id, h.disabled));
      }
      return;
    }
    // one direction for the whole selection, decided by the item that was clicked
    const first = targets[0];
    const enable = first.type === 'host' ? first.host.disabled : first.type === 'container' && isDisabled(first.c);
    await store.mutate(doc => {
      let text = doc.lines.join(doc.eol) + doc.eol;
      for (const n of targets) {
        const d = parse(text, doc.file);
        text = n.type === 'host' ? setHostEnabled(d, n.host.id, enable) : n.type === 'container' ? setContainerEnabled(d, n.c.id, enable) : text;
      }
      return text;
    });
  });

  const setLook = async (node: Node | undefined, key: 'icon' | 'color') => {
    if (!node || (node.type !== 'host' && node.type !== 'container')) {
      return;
    }
    const items =
      key === 'icon'
        ? [{ label: '$(discard) Default', value: '' }, ...ICONS.map(i => ({ label: `$(${i}) ${i}`, value: i }))]
        : [{ label: '$(discard) None', value: '' }, ...Object.keys(COLORS).map(c => ({ label: `$(circle-filled) ${c}`, value: c }))];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: `Choose ${key}` });
    if (!picked) {
      return;
    }
    const patch = { [key]: picked.value || undefined };
    await store.mutate(d =>
      node.type === 'host' ? setHostAttrs(d, node.host.id, patch) : setContainerAttrs(d, node.c.id, patch),
    );
  };
  reg('sshManager.setProvider', async (node, selected) => {
    const nodes = selected?.length && node && selected.includes(node) ? selected : node ? [node] : [];
    let hosts = nodes.filter(n => n.type === 'host' && !n.host.readonly).map(n => (n as { host: Host }).host);
    if (!hosts.length) {
      const h = await pickHost(undefined, true);
      hosts = h ? [h] : [];
    }
    if (!hosts.length) {
      return;
    }
    const icon = (kind: string) => (kind === 'lan' ? 'home' : kind === 'vpn' ? 'link' : 'cloud');
    const picked = await vscode.window.showQuickPick(
      [
        { label: '$(wand) Automatic', description: 'detect from the address and folder name', value: '' },
        ...PROVIDERS.map(p => ({ label: `$(${icon(p.kind)}) ${p.label}`, description: undefined, value: p.id })),
        { label: '$(edit) Other…', description: 'type a name', value: '?' },
      ],
      { placeHolder: hosts.length === 1 ? `Provider for ${hosts[0].alias}` : `Provider for ${hosts.length} hosts` },
    );
    if (!picked) {
      return;
    }
    let value: string | undefined = picked.value;
    if (value === '?') {
      value = (await vscode.window.showInputBox({ prompt: 'Provider name' }))?.trim();
      if (!value) {
        return;
      }
    }
    const ids = hosts.map(h => h.id);
    await store.mutate(doc => {
      let text = doc.lines.join(doc.eol) + doc.eol;
      for (const id of ids) {
        text = setHostAttrs(parse(text, doc.file), id, { provider: value || undefined });
      }
      return text;
    });
  });

  reg('sshManager.setIcon', node => setLook(node, 'icon'));
  reg('sshManager.setColor', node => setLook(node, 'color'));

  reg('sshManager.connect', async node => {
    const h = await pickHost(node);
    if (!h) {
      return;
    }
    switch (store.doc.settings.click) {
      case 'window':
        return connectRemote(h, true);
      case 'newWindow':
        return connectRemote(h, false);
      case 'edit':
        return h.readonly ? undefined : openHostEditor(store, h.id);
      default:
        return connectTerminal(h);
    }
  });
  reg('sshManager.quickConnect', () => {
    const actions = [
      { iconPath: new vscode.ThemeIcon('terminal'), tooltip: 'Connect in Terminal', run: (h: Host) => connectTerminal(h) },
      { iconPath: new vscode.ThemeIcon('remote'), tooltip: 'Open in This Window', run: (h: Host) => connectRemote(h, true) },
      { iconPath: new vscode.ThemeIcon('empty-window'), tooltip: 'Open in New Window', run: (h: Host) => connectRemote(h, false) },
      // not a way to connect, so never what Enter does: the host's list of scripts, apps and ready-made commands
      { iconPath: new vscode.ThemeIcon('zap'), tooltip: 'Run Script…', run: (h: Host) => scripts.showHostMenu([h]) },
    ];
    const click = store.doc.settings.click;
    const primary = click === 'terminal' ? actions[0] : click === 'window' ? actions[1] : actions[2];
    const qp = vscode.window.createQuickPick<HostItem>();
    qp.placeholder = `Select an SSH host — Enter: ${primary.tooltip.toLowerCase()}`;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.items = hostItems(false, true).map(i => (i.h ? { ...i, buttons: actions } : i));
    qp.onDidTriggerItemButton(e => {
      qp.hide();
      actions.find(a => a.tooltip === e.button.tooltip)?.run(e.item.h!);
    });
    qp.onDidAccept(() => {
      const h = qp.selectedItems[0]?.h;
      if (h) {
        qp.hide();
        primary.run(h);
      }
    });
    // arrow keys step over the empty rows and the project / sub-folder header rows
    let last = 0;
    qp.onDidChangeActive(active => {
      const items = qp.items;
      let idx = active[0] ? items.indexOf(active[0]) : -1;
      if (idx < 0) {
        return;
      }
      if (!active[0].h) {
        const dir = idx >= last ? 1 : -1;
        let j = idx;
        while (items[j] && !items[j].h) {
          j += dir;
        }
        if (!items[j]) {
          j = idx;
          while (items[j] && !items[j].h) {
            j -= dir;
          }
        }
        if (items[j]) {
          idx = j;
          qp.activeItems = [items[j]];
        }
      }
      last = idx;
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  });

  reg('sshManager.connectTerminal', async node => {
    const h = await pickHost(node);
    if (h) {
      connectTerminal(h);
    }
  });
  reg('sshManager.connectWindow', async node => {
    const h = await pickHost(node);
    if (h) {
      await connectRemote(h, true);
    }
  });
  reg('sshManager.connectNewWindow', async node => {
    const h = await pickHost(node);
    if (h) {
      await connectRemote(h, false);
    }
  });

  // ---- SSH keys: make a new key or pick one, put it on the server, and use it for the host

  reg('sshManager.setFolder', async node => {
    const h = await pickHost(node, true);
    if (!h || h.readonly) {
      return;
    }
    const value = await vscode.window.showInputBox({
      title: `Remote folder for ${h.alias}`,
      prompt: 'Opened directly when you connect (window or terminal). Leave empty for none.',
      value: h.attrs.folder ?? '',
      placeHolder: '/var/www/html',
      validateInput: v => folderProblem(v),
    });
    if (value === undefined) {
      return;
    }
    await store.mutate(doc => setHostAttrs(doc, h.id, { folder: value.trim() || undefined }));
  });

  // ---- connection test: why does this host not connect, and what fixes it

  reg('sshManager.testConnection', async node => {
    const h = await pickHost(node);
    const alias = h && connectName(h);
    if (!h || !alias) {
      if (h) {
        vscode.window.showInformationMessage(
          h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`,
        );
      }
      return;
    }
    doctor.test(alias);
  });

  reg('sshManager.setupKey', async node => {
    const h = await pickHost(node);
    const alias = h && connectName(h);
    if (!h || !alias) {
      if (h) {
        vscode.window.showInformationMessage(
          h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`,
        );
      }
      return;
    }
    const sshDir = path.join(os.homedir(), '.ssh');
    const inUse = new Set(optionAll(h, 'IdentityFile').map(p => path.resolve(expandHome(p))));
    type KeyItem = vscode.QuickPickItem & { key?: PublicKey; generate?: boolean };
    const items: KeyItem[] = [
      {
        label: '$(add) Generate a new key',
        detail: `A new ed25519 key in ~/.ssh, copied to ${alias} and added to this host`,
        generate: true,
      },
    ];
    const keys = listPublicKeys(sshDir);
    if (keys.length) {
      items.push({ label: 'Use an existing key', kind: vscode.QuickPickItemKind.Separator });
      for (const key of keys) {
        items.push({
          label: `$(key) ${path.basename(key.priv)}`,
          description: [key.type.replace(/^ssh-/, ''), key.comment, inUse.has(key.priv) ? '· used by this host' : ''].filter(Boolean).join('  '),
          key,
        });
      }
    }
    const picked = await vscode.window.showQuickPick(items, {
      title: `Set Up SSH Key for ${alias}`,
      placeHolder: 'Generate a new key, or pick one you already have',
    });
    if (!picked) {
      return;
    }

    let key = picked.key;
    if (picked.generate) {
      const name = await vscode.window.showInputBox({
        title: `New SSH key for ${alias} (1/2)`,
        prompt: 'File name in ~/.ssh',
        value: keyFileName(alias),
        validateInput: v => {
          if (!/^[A-Za-z0-9._-]+$/.test(v) || v.startsWith('.')) {
            return 'Use letters, digits, dot, dash or underscore';
          }
          return fs.existsSync(path.join(sshDir, v)) || fs.existsSync(path.join(sshDir, v + '.pub'))
            ? 'A key with this name already exists — pick it from the list instead, or choose another name'
            : undefined;
        },
      });
      if (!name) {
        return;
      }
      const passphrase = await vscode.window.showInputBox({
        title: `New SSH key for ${alias} (2/2)`,
        prompt: 'Passphrase to protect the key (optional). Press Enter to leave it empty.',
        password: true,
        placeHolder: 'Leave empty for no passphrase',
      });
      if (passphrase === undefined) {
        return;
      }
      if (passphrase) {
        const again = await vscode.window.showInputBox({ title: `New SSH key for ${alias}`, prompt: 'Type the passphrase again', password: true });
        if (again !== passphrase) {
          vscode.window.showErrorMessage(again === undefined ? 'Cancelled.' : 'The passphrases do not match. Nothing was created.');
          return;
        }
      }
      const file = path.join(sshDir, name);
      try {
        fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
        await new Promise<void>((resolve, reject) =>
          cp.execFile('ssh-keygen', keygenArgs(file, passphrase, `${alias} (SSH Config Manager)`), err => (err ? reject(err) : resolve())),
        );
      } catch (e: any) {
        vscode.window.showErrorMessage(
          e?.code === 'ENOENT'
            ? 'ssh-keygen was not found. Install the OpenSSH client and try again.'
            : `Could not create the key: ${e?.message ?? e}`,
        );
        return;
      }
      key = listPublicKeys(sshDir).find(k => k.priv === file);
      if (!key) {
        vscode.window.showErrorMessage(`The key was not found at ${file} after ssh-keygen ran.`);
        return;
      }
    }
    if (!key) {
      return;
    }

    // use the key for this host from now on (hosts from Include files are read-only)
    if (!h.readonly && !inUse.has(key.priv)) {
      const hostId = h.id;
      const keyPath = collapseHome(key.priv);
      if (!(await store.mutate(doc => addIdentityFile(doc, hostId, keyPath)))) {
        return;
      }
    }

    await runLocal(
      `${alias}: install key`,
      installKeyCommand({
        platform: process.platform,
        alias,
        pub: key.pub,
        configFile: store.sshConfigFile,
      }),
    );
    // a background lookup of the server's system that was refused before may work with the key: it is tried again when next needed
    void scripts.noteKeySetUp(h);
    vscode.window.showInformationMessage(
      `Type the password for ${alias} in the terminal to copy ${path.basename(key.pub)} to the server. After that, ${alias} logs in with the key.`,
    );
  });

  reg('sshManager.copySsh', async node => {
    const h = await pickHost(node);
    const cmd = h && sshCommand(h);
    if (cmd) {
      await vscode.env.clipboard.writeText(cmd);
      vscode.window.setStatusBarMessage(`Copied: ${cmd}`, 2500);
    }
  });

  reg('sshManager.copyHostName', async node => {
    const h = await pickHost(node);
    if (h) {
      const value = option(h, 'HostName') || h.alias;
      await vscode.env.clipboard.writeText(value);
      vscode.window.setStatusBarMessage(`Copied: ${value}`, 2500);
    }
  });

  reg('sshManager.reveal', async node => {
    let file = store.configPath;
    let line = 0;
    if (node?.type === 'host') {
      file = node.host.file || file;
      line = node.host.hostLine;
    } else if (node?.type === 'container') {
      line = node.c.start;
    }
    const editor = await vscode.window.showTextDocument(vscode.Uri.file(file));
    const pos = new vscode.Position(line, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.AtTop);
  });

  reg('sshManager.addGroup', async () => {
    const name = await askName('New folder name');
    if (!name) {
      return;
    }
    if (store.doc.groups.some(g => g.title.trim().toLowerCase() === name.trim().toLowerCase())) {
      vscode.window.showWarningMessage(`A folder named "${name.trim()}" already exists.`);
      return;
    }
    await store.mutate(d => addGroup(d, name));
  });

  reg('sshManager.addSection', async node => {
    if (node?.type !== 'container') {
      return;
    }
    const group = node.c.parent ?? node.c;
    const name = await askName(`New subfolder in "${group.title}"`);
    if (!name) {
      return;
    }
    if (group.sections.some(s => s.title.trim().toLowerCase() === name.trim().toLowerCase())) {
      vscode.window.showWarningMessage(`"${group.title}" already has a subfolder named "${name.trim()}".`);
      return;
    }
    await store.mutate(d => addSection(d, group.id, name));
  });

  reg('sshManager.renameGroup', async node => {
    if (node?.type !== 'container') {
      return;
    }
    const name = await askName('Rename', node.c.title);
    if (name && name.trim() !== node.c.title) {
      await store.mutate(d => renameContainer(d, node.c.id, name));
    }
  });

  reg('sshManager.deleteGroup', async node => {
    if (node?.type !== 'container') {
      return;
    }
    const c = findContainer(store.doc, node.c.id);
    if (!c) {
      return;
    }
    if (c.total > 0 || c.hosts.length > 0) {
      vscode.window.showInformationMessage(`The folder "${c.title}" still has hosts. Move or delete them first (drag them to another folder).`);
      return;
    }
    await store.mutate(d => deleteContainer(d, c.id));
  });

  // ---- scripts and the market: saved commands run on a host, the list that sits beside the terminal, the catalog of apps

  // (the catalog and the controller are made at the top, next to the settings page that shows their settings)
  const scriptPanels = new ScriptPanels(context, scripts, catalog, store);
  const scriptsView = createScriptsView(context, scripts);
  context.subscriptions.push(
    scriptsView,
    scriptPanels,
    scripts,
    catalog,
    scripts.onDidRequestEdit(e => scriptPanels.showScripts(e)),
    scripts.onDidRequestMarket(e => scriptPanels.showMarket(e)),
    // the host's tooltip names its system, and so does its tile on the home page
    scripts.onDidChangeSystems(() => {
      tree.redraw();
      home.refresh();
    }),
  );

  const isHostNode = (n: unknown): n is HostNode => !!n && (n as HostNode).type === 'host' && !!(n as HostNode).host;
  /**
   * The hosts a command is for: the row it was run on, or the whole selection when that row is part
   * of it. With neither (the Command Palette, the terminal's own menu, which hands over a terminal):
   * the host of the active terminal, when that terminal was opened to one from here or is a shell
   * of a Remote-SSH window that is connected to one. A host that is only a guess (the window was
   * opened to an address, see `ScriptsController.target`) is not taken: the user picks then.
   */
  const hostsFor = (node: unknown, selected: unknown): Host[] => {
    const rows: unknown[] = Array.isArray(selected) && selected.length ? selected : [node];
    // a favorite is listed twice (under Favorites and in its folder): each host once
    const hosts = [...new Set(rows.filter(isHostNode).map(n => n.host))];
    if (hosts.length) {
      return hosts;
    }
    const active = scripts.target();
    return active && !active.guessed ? [active.host] : [];
  };
  const hostsOrPick = async (node: unknown, selected: unknown): Promise<Host[]> => {
    const hosts = hostsFor(node, selected);
    if (hosts.length) {
      return hosts;
    }
    const h = await pickHost(undefined);
    return h ? [h] : [];
  };

  // Run Script…: the host's list (favorites, recent, all scripts, apps, ready-made commands). Several selected hosts: it runs on each.
  // It opens at the top of the window, so it is for the places that have no row to open a menu on: the Command Palette, a
  // keyboard shortcut, the terminal's menu. A host's row in the Hosts panel has the menu and the rows below instead.
  reg('sshManager.runScript', (node, selected) => scripts.showHostMenu(hostsFor(node, selected)));

  // ---- a host's row in the Hosts panel: the bolt's menu, and its scripts as rows under it ("Show Scripts Here")

  tree.scriptRows = (h, everyRow) => {
    const system = scripts.osOf(h);
    return { ...scripts.hostList(h, system, { everyRow }), system };
  };
  tree.scriptTooltip = (s, h, system) => scriptsView.tree.tooltip(s, system, appliesTo(s, system), esc(connectName(h) ?? h.alias));
  const redrawRows = () => {
    if (tree.openCount) {
      tree.redraw();
    }
  };
  context.subscriptions.push(
    // the rows follow the scripts, what ran last, and the ready-made commands among those once the catalog is known
    scripts.onDidChange(redrawRows),
    scripts.onDidChangeRecent(redrawRows),
    catalog.onDidChange(redrawRows),
    vscode.workspace.onDidChangeConfiguration(e => e.affectsConfiguration('sshManager.scripts.recent') && redrawRows()),
  );

  const revealRow = async (node: HostNode, options: { expand?: boolean; focus: boolean }) => {
    try {
      // (never selected: a selection is what the keyboard shortcuts and the other commands act on)
      await view.reveal(node, { ...options, select: false });
    } catch (e: any) {
      log(`Hosts: the row of ${node.host.alias} could not be shown: ${e?.message ?? e}`);
    }
  };
  // The menu of the bolt hands over the row alone, without a second argument, while that row has not been drawn a second
  // time; the editor then leaves the menu open until the focus goes somewhere else. A command that opens a page moves the
  // focus by itself. One that does not puts it on the row. That is also why these are registered plainly: the count shows.
  const closeRowMenu = (node: HostNode, args: unknown[]) => (args.length === 1 ? revealRow(node, { focus: true }) : Promise.resolve());
  const notConnectable = (h: Host) =>
    vscode.window.showInformationMessage(h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`);

  // rows that are being opened: showing a row can report it as collapsed on the way
  const opening = new Set<string>();
  let closing: ReturnType<typeof setTimeout> | undefined;
  context.subscriptions.push({ dispose: () => clearTimeout(closing) });

  regPlain('sshManager.hostScriptsShow', async (...args: unknown[]) => {
    const node = args[0];
    if (!isHostNode(node)) {
      return;
    }
    // the same moment as opening the host's Run Script… list: its system is looked up now when the setting says so
    if (node.host.isPattern || !(await scripts.openHostRows(node.host))) {
      await closeRowMenu(node, args);
      return;
    }
    const id = tree.rowId(node);
    opening.add(id);
    // A host whose system is not known lists every favorite and recent script. Should the system be found while the rows are
    // there, they all stay where they are, as in the Run Script… list: one that does not fit then says so.
    tree.setOpen(node, true, { everyRow: !scripts.osOf(node.host) });
    tree.redraw();
    try {
      // A row the editor has drawn before keeps the state it had, whatever the row says now: it has to be told to expand.
      // The focus stays where it is, or the row would jump to the middle of the panel.
      await revealRow(node, { expand: true, focus: args.length === 1 });
    } finally {
      opening.delete(id);
    }
  });
  regPlain('sshManager.hostScriptsHide', async (...args: unknown[]) => {
    const node = args[0];
    if (!isHostNode(node)) {
      return;
    }
    tree.setOpen(node, false);
    tree.redraw();
    await closeRowMenu(node, args);
  });
  // what an open host's row runs at a click when the host has no click action: nothing. It only keeps the row from closing (see the tree)
  regPlain(HOST_ROW_CLICK, () => undefined);
  // collapsing the row is the other way to hide them: the row has no twistie again
  context.subscriptions.push(view.onDidCollapseElement(e => {
    const node = e.element;
    if (isHostNode(node) && tree.isOpen(node) && !opening.has(tree.rowId(node))) {
      tree.setOpen(node, false);
      // "Collapse All" reports one host after the other: drawing at the first would lose the others
      clearTimeout(closing);
      closing = setTimeout(() => tree.redraw(), 100);
    }
  }));

  // The Market page for the host of a row (from the Command Palette: for the selected host, or the active terminal's).
  const hostMarket = async (args: unknown[], tab?: 'apps' | 'commands') => {
    const picked: unknown = args.length ? args[0] : view.selection[0];
    // a script under a host that is selected stands for that host
    const node = !isHostNode(picked) && (picked as RowNode | undefined)?.type === 'row' ? (picked as RowNode).row : picked;
    if (isHostNode(node) && !connectName(node.host)) {
      notConnectable(node.host);
      await closeRowMenu(node, args);
      return;
    }
    const h = isHostNode(node) ? node.host : scripts.target()?.host;
    const host = h && connectName(h);
    scriptPanels.showMarket({ ...(host ? { host } : {}), ...(tab ? { tab } : {}) });
  };
  regPlain('sshManager.hostMarket', (...args: unknown[]) => hostMarket(args, 'apps'));
  regPlain('sshManager.hostCommands', (...args: unknown[]) => hostMarket(args, 'commands'));
  regPlain('sshManager.hostBrowseMarket', (...args: unknown[]) => hostMarket(args));

  // a script under a host: a click runs it on that host, the same way as picking it in the host's Run Script… list
  type RowScript = RowNode & { item: { kind: 'script' } };
  const isRowScript = (n: unknown): n is RowScript => !!n && (n as RowNode).type === 'row' && (n as RowNode).item?.kind === 'script' && isHostNode((n as RowNode).row);
  // The second half of a double click is dropped whatever row it lands on (the first half moves the rows), and so is a
  // click on a script that is still on its way to that host (it may be waiting for the host's system): see clickGate.
  const rowClick = clickGate();
  regPlain('sshManager.hostScriptRun', async (node?: unknown) => {
    if (!isRowScript(node)) {
      return;
    }
    const { host } = node.row;
    await rowClick(`${host.file}|${host.id}|${node.item.script.id}`, () => scripts.runOnHosts({ id: node.item.script.id }, [host]));
  });
  regPlain('sshManager.hostScriptCopy', async (node?: unknown) => {
    if (isRowScript(node)) {
      await scripts.run({ id: node.item.script.id }, { hosts: [node.row.host], how: 'copy' });
    }
  });
  regPlain('sshManager.hostScriptEdit', (node?: unknown) => {
    if (isRowScript(node) && node.item.own) {
      scriptPanels.showScripts({ id: node.item.script.id });
    }
  });

  reg('sshManager.detectSystem', async (node, selected) => {
    const hosts = await hostsOrPick(node, selected);
    if (!hosts.length) {
      return;
    }
    const usable = hosts.filter(h => connectName(h));
    if (usable.length <= 1 || scripts.detectMode() === 'off') {
      // one host: it says itself what it found, or why it could not look
      await scripts.detectSystem(usable[0] ?? hosts[0], { force: true });
      return;
    }
    // several hosts: one summary instead of a message for each. It also names the hosts whose system was set by hand and left as it is
    await vscode.window.withProgress({ location: { viewId: 'sshManager.hosts' } }, () => scripts.detectSeveral(usable));
  });

  reg('sshManager.setSystem', async node => {
    const h = isHostNode(node) ? node.host : (await hostsOrPick(undefined, undefined))[0];
    if (!h) {
      return;
    }
    if (!connectName(h)) {
      vscode.window.showInformationMessage(
        h.disabled ? `"${h.alias}" is disabled. Enable it first.` : `"${h.alias}" is a pattern, not a host you can connect to.`,
      );
      return;
    }
    await scripts.setSystem(h);
  });

  // the pages. A button in a view's title hands over the row that has the focus there: only a folder of the Scripts list is of use
  regPlain('sshManager.scriptsPage', () => scriptPanels.showScripts());
  regPlain('sshManager.newScript', (node?: unknown) => {
    const folder = !!node && (node as ScriptNode).type === 'folder' ? String((node as { path?: unknown }).path ?? '') : '';
    scriptPanels.showScripts({ create: folder ? { folder } : {} });
  });
  regPlain('sshManager.market', () => {
    // aimed at the host of the active terminal, when there is one
    const active = scripts.target();
    const host = active && connectName(active.host);
    scriptPanels.showMarket(host ? { host } : undefined);
  });
  regPlain('sshManager.scriptsSettings', () => panels.showSettings('scripts'));
  regPlain('sshManager.importScripts', () => scripts.importFile());
  regPlain('sshManager.exportScripts', () => scripts.exportFile());

  regPlain('sshManager.updateCatalog', async () => {
    const check = () => vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Checking for Market updates…' }, () => catalog.refresh(true));
    let result = await check();
    if (result === 'off') {
      const on = 'Turn On';
      const pick = await vscode.window.showInformationMessage('Market updates are switched off in the settings. The Market shows the catalog that came with the extension.', on);
      if (pick !== on) {
        return;
      }
      await vscode.workspace.getConfiguration('sshManager').update('market.updates', true, vscode.ConfigurationTarget.Global);
      result = await check();
    }
    if (result === 'failed' || result === 'off') {
      const details = 'Show Details';
      const pick = await vscode.window.showWarningMessage('The Market catalog could not be updated. The one you have keeps working.', details);
      if (pick === details) {
        output.show(true);
      }
      return;
    }
    const versions = (await catalog.get()).sources.filter(s => s.official && typeof s.version === 'number').map(s => s.version as number);
    const version = versions.length ? ` (version ${Math.max(...versions)})` : '';
    vscode.window.showInformationMessage(result === 'updated' ? `The Market catalog was updated${version}.` : `The Market catalog is up to date${version}.`);
  });

  // Where the Scripts list sits. A place the user chooses is applied at once: the editor then opens that place
  // and puts the cursor there. The default place, next to the terminal, is reached by one move the extension
  // makes by itself, once per profile, at a moment when that opens nothing new: see `placeByItself` below.
  // What "Move Scripts Panel…" offers. Next to the terminal the editor draws the terminal as one of two views, each under
  // a small header of its own. The terminal's buttons (new terminal, split, Kill) are in that header then, and the editor
  // shows the buttons of such a header only while the pointer is over the view or the cursor is in it.
  const MOVE_CHOICES: { where: ScriptLocation; label: string; detail: string }[] = [
    // (a detail is one line, cut where the list ends: this one fits its 600 pixels, with what matters most first)
    { where: 'terminal', label: '$(terminal) Next to the terminal', detail: 'The terminal’s + and split buttons show only while the pointer or the cursor is in it' },
    { where: 'panel', label: '$(layout-panel) In a tab of its own', detail: 'A tab named SCM Scripts in the bottom panel, next to Terminal and Problems' },
    { where: 'sidebar', label: '$(layout-sidebar-left) In the SSH side bar', detail: 'With the Hosts list' },
  ];
  // an internal command of the editor, so not every build has it; the tab of its own keeps working without
  const MOVE_COMMAND = 'vscode.moveViews';
  const focusScripts = async () => {
    try {
      await vscode.commands.executeCommand(`${SCRIPTS_VIEW_ID}.focus`);
    } catch (e: any) {
      log(`Scripts: the list could not be shown: ${e?.message ?? e}`);
    }
  };
  /** Moves the list; throws in an editor that cannot. The editor ends the move by opening the place and putting the cursor there. */
  const moveList = async (where: ScriptLocation) => {
    if (where === 'panel') {
      await vscode.commands.executeCommand(`${SCRIPTS_VIEW_ID}.resetViewLocation`);
    } else {
      await vscode.commands.executeCommand(MOVE_COMMAND, {
        viewIds: [SCRIPTS_VIEW_ID],
        destinationId: where === 'terminal' ? 'terminal' : 'workbench.view.extension.sshManager',
      });
    }
  };
  const applyLocation = async (where: ScriptLocation) => {
    try {
      await moveList(where);
      await context.globalState.update(LOCATION_KEY, where);
    } catch (e: any) {
      log(`Scripts: the list could not be moved (${where}): ${e?.message ?? e}`);
      // not waited for: the list is shown where it is meanwhile
      void vscode.window.showInformationMessage(`${vscode.env.appName} cannot move the Scripts list by itself. Drag the “SCM Scripts” tab to where you want it.`);
      // The place counts as tried. "Show Scripts Panel" then just shows the list instead of failing, and saying so, every
      // time; choosing a place again (Move Scripts Panel…, or the setting) still tries once more.
      await context.globalState.update(LOCATION_KEY, where);
    }
    await focusScripts();
  };
  // true while "Move Scripts Panel…" writes the setting: it moves the list itself, so the listener below leaves that change alone
  let moving = false;
  const setLocation = async (where: ScriptLocation) => {
    // the user chose a place: from now on the list is never put anywhere by itself
    await context.globalState.update(AUTO_PLACE_KEY, 'chosen');
    const cfg = vscode.workspace.getConfiguration('sshManager');
    // written also when it is the default: the setting then names what was chosen
    if (cfg.inspect<unknown>('scripts.location')?.globalValue !== where) {
      moving = true;
      try {
        await cfg.update('scripts.location', where, vscode.ConfigurationTarget.Global);
      } catch (e: any) {
        vscode.window.showErrorMessage(`SSH Config Manager: could not save the setting: ${e?.message ?? e}`);
      } finally {
        moving = false;
      }
    }
    await applyLocation(where);
  };
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration(e => {
      // only in the window the user is in: every window hears of the change, and one move is enough
      if (e.affectsConfiguration('sshManager.scripts.location') && !moving && vscode.window.state.focused) {
        if ((SCRIPT_LOCATIONS as readonly unknown[]).includes(scripts.placeFacts().setting)) {
          // written into the settings by hand: a choice like any other
          void context.globalState.update(AUTO_PLACE_KEY, 'chosen');
        }
        void applyLocation(scripts.location());
      }
      if (e.affectsConfiguration('sshManager.scripts.rowButton')) {
        // the buttons of a row are worked out when it is drawn
        tree.redraw();
      }
    }),
  );

  // ---- the default place: next to the terminal, by one move the extension makes itself
  //
  // The editor ends every move of a view by opening the place it went to and putting the cursor there. Done at
  // start-up that would open the bottom panel, start a terminal and take the keyboard away from whatever the user
  // is typing into. So the move waits for a moment at which the editor has nothing new to show: the extension has
  // just shown a terminal itself (a connect, a script), or the user shows the list. `autoPlace` (scriptsPlace.ts)
  // holds the rule and is asked a moment after start-up, never inside activate(); what it decides is recorded for
  // the whole profile (globalState `scripts.autoPlace`), so it happens once, in one window.
  //
  // What a terminal reports about itself is no such moment: "it was interacted with" is also true when another
  // extension sends it text, or when a program in it answers a query, while the user types into a file.
  //
  // One thing cannot be told: whether the user dragged the list somewhere before that first moment. A list that comes
  // on screen may have been dropped there just now, and it is then moved once all the same; the message says where it
  // went and offers the other places.
  let canMove: boolean | undefined;
  // A terminal can sit in the editor area as a tab: one that is shown there says nothing about the panel. New
  // terminals go there by a setting of the editor, and their tab is not there yet at the moment they are shown.
  const terminalInEditor = () => vscode.workspace.getConfiguration('terminal.integrated').get<string>('defaultLocation') === 'editor'
    || vscode.window.tabGroups.all.some(g => g.tabs.some(t => t.input instanceof vscode.TabInputTerminal));
  let waiting: vscode.Disposable[] = [];
  const stopWaiting = () => {
    waiting.forEach(d => d.dispose());
    waiting = [];
  };
  const tellPlaced = async () => {
    const move = 'Move It…';
    const pick = await vscode.window.showInformationMessage(
      'The Scripts list now sits next to the terminal. There, the terminal’s + and split buttons show only while the pointer or the cursor is in the terminal.',
      move, 'OK');
    if (pick === move) {
      await vscode.commands.executeCommand('sshManager.scriptsLocation');
    }
  };
  /** Asks the rule and does what it says. Resolves to true when the list was moved just now. */
  const placeByItself = placer({
    facts: () => scripts.placeFacts(),
    remember: async (key, value) => {
      await context.globalState.update(key, value);
      // an open settings page or wizard shows where the list sits, and whether it is still to be put there
      panels.refresh();
    },
    canMove: async () => {
      if (!canMove) {
        try {
          canMove = (await vscode.commands.getCommands(true)).includes(MOVE_COMMAND);
        } catch {
          canMove = false;
        }
      }
      return canMove;
    },
    focused: () => vscode.window.state.focused,
    move: () => moveList('terminal'),
    showList: focusScripts,
    tell: () => void tellPlaced(),
    log,
    settled: stopWaiting,
  });
  const placeTimer = setTimeout(async () => {
    // settles what needs no move: a place that is set, a profile of an earlier build, an editor that cannot move a view
    await placeByItself('start');
    if (!placePending(scripts.placeFacts())) {
      return;
    }
    waiting.push(
      // the extension showed a terminal of the panel itself: the Terminal tab is on screen and the cursor is in it already
      terminalShown.event(() => {
        if (!terminalInEditor()) {
          void placeByItself('terminal');
        }
      }),
      // the user opened the list in its own tab
      scriptsView.view.onDidChangeVisibility(e => {
        if (e.visible) {
          void placeByItself('list');
        }
      }),
    );
  }, 1500);
  context.subscriptions.push({
    dispose: () => {
      clearTimeout(placeTimer);
      stopWaiting();
    },
  });

  regPlain('sshManager.scriptsPanel', async () => {
    // asked for before the list was put in its default place: this is the moment
    if (await placeByItself('asked')) {
      return;
    }
    const where = scripts.location();
    // the setting names a place the list was never put on this computer (it was changed in the settings file): put it there now
    if (where !== (context.globalState.get<string>(LOCATION_KEY) ?? 'panel')) {
      await applyLocation(where);
    } else {
      await focusScripts();
    }
  });

  // A place handed over (by the settings page, where it was already chosen) is used as it is. A
  // button in the view's title hands over the focused row instead, which is not a place: ask then.
  regPlain('sshManager.scriptsLocation', async (where?: unknown) => {
    if (typeof where === 'string' && (SCRIPT_LOCATIONS as readonly string[]).includes(where)) {
      await setLocation(where as ScriptLocation);
      return;
    }
    const now = scripts.location();
    // no place was chosen and the list was not put next to the terminal yet: it is still where the editor first showed it
    const pending = placePending(scripts.placeFacts());
    type Item = vscode.QuickPickItem & { where: ScriptLocation };
    const items: Item[] = MOVE_CHOICES.map(i => ({ ...i, description: i.where === now && !pending ? 'current' : undefined }));
    // a list of its own, so that the highlight can start on the place the list is in now
    const chosen = await new Promise<ScriptLocation | undefined>(resolve => {
      const qp = vscode.window.createQuickPick<Item>();
      let picked: ScriptLocation | undefined;
      qp.title = 'Move Scripts Panel';
      qp.placeholder = 'Where do you want the Scripts list?';
      qp.matchOnDetail = true;
      qp.items = items;
      qp.activeItems = items.filter(i => i.where === now);
      qp.onDidAccept(() => {
        picked = (qp.selectedItems[0] ?? qp.activeItems[0])?.where;
        qp.hide();
      });
      qp.onDidHide(() => {
        qp.dispose();
        resolve(picked);
      });
      qp.show();
    });
    if (chosen) {
      await setLocation(chosen);
    }
  });

  // the rows of the Scripts list
  type ScriptRow = Extract<ScriptNode, { type: 'script' }>;
  const isScriptRow = (n: unknown): n is ScriptRow => !!n && (n as ScriptRow).type === 'script' && !!(n as ScriptRow).script;
  /** The script a command is for: the row it was run on, else the row selected in the Scripts list, else a pick. Always as the file holds it now. */
  const pickScript = async (node: unknown): Promise<Script | undefined> => {
    const row = [node, scriptsView.view.selection[0]].find(isScriptRow);
    if (row) {
      const s = scripts.get(row.script.id);
      if (!s) {
        vscode.window.showWarningMessage('That script is no longer there.');
      }
      return s;
    }
    const all = [...scripts.scripts()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }));
    if (!all.length) {
      vscode.window.showInformationMessage('There are no scripts yet.');
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      all.map(s => ({ label: s.name, description: s.folder, detail: firstLine(s), s })),
      { placeHolder: 'Select a script', matchOnDescription: true, matchOnDetail: true },
    );
    return picked?.s;
  };
  const onScript = (id: string, fn: (s: Script) => unknown) =>
    regPlain(id, async (node?: unknown) => {
      const s = await pickScript(node);
      if (s) {
        await fn(s);
      }
    });

  // Run goes to the host of the active terminal (in a terminal of its own), or asks for a host; Run on Host… always asks
  onScript('sshManager.scriptRun', s => scripts.run({ id: s.id }));
  onScript('sshManager.scriptRunOn', s => scripts.run({ id: s.id }, { ask: true }));
  onScript('sshManager.scriptPaste', s => scripts.run({ id: s.id }, { how: 'paste' }));
  onScript('sshManager.scriptCopy', s => scripts.run({ id: s.id }, { how: 'copy' }));
  onScript('sshManager.scriptEdit', s => scriptPanels.showScripts({ id: s.id }));
  onScript('sshManager.scriptDuplicate', async s => {
    const copy = await scripts.duplicate(s.id);
    if (copy) {
      // straight into the editor, to give the copy a name of its own
      scriptPanels.showScripts({ id: copy.id });
    }
  });
  onScript('sshManager.scriptFavorite', s => scripts.setFavorite(s.id, !s.fav));
  onScript('sshManager.scriptDelete', s => scripts.remove(s.id));

  // the folders of the Scripts list
  type FolderRow = Extract<ScriptNode, { type: 'folder' }>;
  const isFolderRow = (n: unknown): n is FolderRow => !!n && (n as FolderRow).type === 'folder' && typeof (n as FolderRow).path === 'string';
  /** The folder a command is for: the row it was run on, else the row selected in the Scripts list, else a pick. */
  const pickFolder = async (node: unknown): Promise<string | undefined> => {
    const row = [node, scriptsView.view.selection[0]].find(isFolderRow);
    if (row) {
      return row.path;
    }
    const all = scripts.folders();
    if (!all.length) {
      vscode.window.showInformationMessage('There are no folders yet.');
      return undefined;
    }
    return vscode.window.showQuickPick(all, { placeHolder: 'Select a folder' });
  };
  const onFolder = (id: string, fn: (path: string) => unknown) =>
    regPlain(id, async (node?: unknown) => {
      const path = await pickFolder(node);
      if (path) {
        await fn(path);
      }
    });
  // the button above the list makes a folder at the top, whatever row has the focus: "New Subfolder…" is on a folder's own menu
  regPlain('sshManager.newScriptFolder', () => newFolder(scripts));
  onFolder('sshManager.scriptFolderNewSub', path => newFolder(scripts, path));
  onFolder('sshManager.scriptFolderRename', path => renameFolder(scripts, path));
  onFolder('sshManager.scriptFolderColor', path => colorFolder(scripts, path));
  onFolder('sshManager.scriptFolderDelete', path => deleteFolder(scripts, path));

  // the home page, when this window is one it should open in (see `sshManager.startPage.open`)
  const firstRun = !context.globalState.get<boolean>('wizard.shown');
  // files that are open in this window (not the Welcome page, settings or other panels)
  const files = vscode.window.tabGroups.all
    .flatMap(g => g.tabs)
    .filter(t => t.input instanceof vscode.TabInputText || t.input instanceof vscode.TabInputTextDiff
      || t.input instanceof vscode.TabInputNotebook || t.input instanceof vscode.TabInputCustom).length;
  if (opensOnStartup(home.mode, { folders: vscode.workspace.workspaceFolders?.length ?? 0, files, remote: !!vscode.env.remoteName, firstRun })) {
    // quiet when files are open ("every window" mode), so it never takes the keyboard away from one
    home.show(files > 0);
  }

  // first run on this computer: the setup wizard, once (it can be reopened from the ⋯ menu)
  if (!context.globalState.get<boolean>('wizard.shown')) {
    void context.globalState.update('wizard.shown', true);
    // the setup shows everything this version has: there is nothing new to tell afterwards
    void context.globalState.update(NEWS_KEY, NEWS_VERSION);
    // When several windows start for the first time at the same moment, only the one the user is looking at opens the
    // setup. A window that is not looked at waits until it is, and opens it only if no window has by then.
    const open = () => {
      if (!context.globalState.get<boolean>(WIZARD_OPENED_KEY)) {
        void context.globalState.update(WIZARD_OPENED_KEY, true);
        panels.showWizard();
      }
    };
    setTimeout(() => {
      if (vscode.window.state.focused) {
        open();
        return;
      }
      const sub = vscode.window.onDidChangeWindowState(state => {
        if (state.focused) {
          sub.dispose();
          open();
        }
      });
      context.subscriptions.push(sub);
    }, 800);
  } else if (newsToShow(context.globalState.get<unknown>(NEWS_KEY))) {
    // The first start after an update that brought new features: the tour of them, once (it is "SSH Manager: What's New"
    // afterwards). When several windows come back at the same moment, only the one the user is looking at shows it: the
    // others leave it alone, and it is noted as shown only where it was, so a window that is closed at once does not use it up.
    setTimeout(() => {
      if (vscode.window.state.focused && newsToShow(context.globalState.get<unknown>(NEWS_KEY))) {
        void context.globalState.update(NEWS_KEY, NEWS_VERSION);
        panels.showWizard(true, 'update');
      }
    }, 800);
  }

  // how long starting up took, for the tests that keep it small
  return { activationMs: Date.now() - started };
}

export function deactivate(): void {
  // nothing: everything is registered in context.subscriptions
}
