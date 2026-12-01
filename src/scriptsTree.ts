/**
 * The Scripts list: the user's scripts as a tree, in a view that can sit in its own tab of the
 * bottom panel, next to the terminal or in the SSH side bar.
 *
 * "Favorites" comes first, then the folders (a folder can be in a folder, and can have a color),
 * then the scripts that are in no folder. A row shows the script's name and the first line of its
 * command; while a terminal to a host is in front, the line above the list says which host a click
 * goes to. Everything a row can do is a command that the wiring registers; this file only draws
 * the rows, moves what is dragged, and keeps the view's own texts up to date.
 *
 * The scripts file is read when the list is first shown, never earlier, and is looked at again
 * every few seconds only while the list is on screen.
 */
import * as vscode from 'vscode';
import { osLabel } from './osProbe';
import { VARIANT_KEYS, VARIANT_LABELS, appliesTo, effectiveRunMode, previewLines } from './scriptEngine';
import { ScriptsController } from './scriptsController';
import { FolderNode, cleanFolderPath, firstLine, folderName, moveFolder, moveScripts, parentFolder } from './scriptsModel';
import { FolderColor, OsInfo, Script, ScriptClick } from './scriptTypes';
import { connectName } from './sshConfig';
import { collapseHome } from './store';
import { esc } from './tree';

export const SCRIPTS_VIEW_ID = 'sshManager.scripts';

export type ScriptNode =
  | { type: 'favorites' }
  /** `path`: the whole path of the folder, `Network/DNS`; `name`: its own name, `DNS` */
  | { type: 'folder'; path: string; name: string }
  /** `fav`: the row under "Favorites"; the same script is listed in its folder as well */
  | { type: 'script'; script: Script; fav?: boolean };

// not the `application/vnd.code.tree.<viewId>` type: VS Code fills that one with its own data
const MIME = 'application/vnd.ssh-config-manager.scripts';
const OFF_COLOR = new vscode.ThemeColor('disabledForeground');
const TOOLTIP_LINES = 24;

/** the command a click on a row runs, by the setting `scripts.click` */
const CLICK_COMMANDS: Record<ScriptClick, { command: string; title: string } | undefined> = {
  paste: { command: 'sshManager.scriptPaste', title: 'Type into Terminal' },
  run: { command: 'sshManager.scriptRun', title: 'Run' },
  edit: { command: 'sshManager.scriptEdit', title: 'Edit Script' },
  none: undefined,
};

/** the color of a folder's icon, by the name the scripts file has for it */
export const FOLDER_THEME_COLORS: Record<FolderColor, string> = {
  red: 'charts.red',
  orange: 'charts.orange',
  yellow: 'charts.yellow',
  green: 'charts.green',
  blue: 'charts.blue',
  purple: 'charts.purple',
  pink: 'terminal.ansiBrightMagenta',
  gray: 'terminal.ansiBrightBlack',
};

interface DragPayload {
  /** the scripts that were taken hold of in their folder (or at the top) */
  ids: string[];
  /** the ones that were taken hold of under "Favorites" */
  favIds?: string[];
  /** the folders that are dragged, by their path */
  folders?: string[];
}

const sameFolder = (a: string | undefined, b: string | undefined) => cleanFolderPath(a).toLowerCase() === cleanFolderPath(b).toLowerCase();
/** True for a folder that is `outer` itself or is somewhere in it. */
const isInFolder = (path: string | undefined, outer: string) => sameFolder(path, outer) || cleanFolderPath(path).toLowerCase().startsWith(cleanFolderPath(outer).toLowerCase() + '/');

export class ScriptsTree implements vscode.TreeDataProvider<ScriptNode>, vscode.TreeDragAndDropController<ScriptNode>, vscode.Disposable {
  readonly dragMimeTypes = [MIME];
  readonly dropMimeTypes = [MIME];

  private readonly changed = new vscode.EventEmitter<ScriptNode | undefined | void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly subs: vscode.Disposable[] = [];

  /** the system of the active terminal's host, as of the last time rows were asked for */
  private system: OsInfo | undefined;
  /** what the rows were last drawn for: the list is only drawn again when this changes */
  private drawnFor = '';

  constructor(private readonly scripts: ScriptsController) {
    const redraw = () => this.changed.fire();
    // a row says "not for Alpine" when the active terminal's host cannot run it: only another system changes the rows
    const retarget = () => {
      const { sig } = this.targetSystem();
      if (sig !== this.drawnFor) {
        this.drawnFor = sig;
        redraw();
      }
    };
    this.subs.push(
      scripts.onDidChange(redraw),
      scripts.onDidChangeTarget(retarget),
      scripts.onDidChangeSystems(retarget),
      vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('sshManager.scripts.click') || e.affectsConfiguration('sshManager.scripts.run')) {
          redraw();
        }
      }),
    );
  }

  private targetSystem(): { system: OsInfo | undefined; sig: string } {
    const target = this.scripts.target();
    const system = target ? this.scripts.osOf(target.host) : undefined;
    return { system, sig: system ? JSON.stringify(system) : '' };
  }

  // ---- data

  getChildren(node?: ScriptNode): ScriptNode[] {
    const groups = this.scripts.folderTree();
    const now = this.targetSystem();
    this.system = now.system;
    this.drawnFor = now.sig;
    // in a folder as at the top: the folders first, then the scripts
    const rows = (folders: FolderNode[], scripts: Script[]): ScriptNode[] => [
      ...folders.map((f): ScriptNode => ({ type: 'folder', path: f.path, name: f.name })),
      ...scripts.map((script): ScriptNode => ({ type: 'script', script })),
    ];
    if (!node) {
      return [...(groups.favorites.length ? [{ type: 'favorites' } as ScriptNode] : []), ...rows(groups.folders, groups.loose)];
    }
    if (node.type === 'favorites') {
      return groups.favorites.map(script => ({ type: 'script', script, fav: true }));
    }
    if (node.type === 'folder') {
      const folder = groups.all.find(f => sameFolder(f.path, node.path));
      return folder ? rows(folder.folders, folder.scripts) : [];
    }
    return [];
  }

  getTreeItem(node: ScriptNode): vscode.TreeItem {
    if (node.type === 'favorites') {
      const item = new vscode.TreeItem('Favorites', vscode.TreeItemCollapsibleState.Expanded);
      item.id = 'favorites';
      item.iconPath = new vscode.ThemeIcon('star-full', new vscode.ThemeColor('charts.yellow'));
      item.contextValue = 'scriptFavorites';
      return item;
    }

    if (node.type === 'folder') {
      const folder = this.scripts.folderTree().all.find(f => sameFolder(f.path, node.path));
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `f|${node.path.toLowerCase()}`;
      // the scripts in it, with the ones in its folders
      item.description = folder?.count ? String(folder.count) : 'empty';
      item.iconPath = new vscode.ThemeIcon('folder', folder?.color ? new vscode.ThemeColor(FOLDER_THEME_COLORS[folder.color]) : undefined);
      item.contextValue = 'scriptFolder';
      if (folder && folder.depth > 1) {
        item.tooltip = folder.path.split('/').join(' › ');
      }
      return item;
    }

    const s = node.script;
    const system = this.system;
    const fits = appliesTo(s, system);
    const item = new vscode.TreeItem(s.name, vscode.TreeItemCollapsibleState.None);
    item.id = `${node.fav ? 'fav' : 's'}|${s.id}`;
    const star = s.fav && !node.fav ? '★ ' : '';
    item.description = system && !fits ? `${star}not for ${osLabel(system)}` : star + firstLine(s, 80);
    // a red bolt for a script that can delete data or restart the server, a grey one when the active terminal's host cannot run it
    item.iconPath = new vscode.ThemeIcon('zap', !fits ? OFF_COLOR : s.danger === 'destructive' ? new vscode.ThemeColor('charts.red') : undefined);
    item.contextValue = s.fav ? 'scriptFav' : 'script';
    item.tooltip = this.tooltip(s, system, fits);
    const click = CLICK_COMMANDS[this.scripts.clickAction()];
    if (click) {
      item.command = { ...click, arguments: [node] };
    }
    return item;
  }

  /**
   * The whole of a script on hover: its text (for the active terminal's host when its system is known), the systems it has
   * text for, and how it ends. A row under a host in the Hosts panel shows the same, for that host: `whose` names it.
   */
  tooltip(s: Script, system: OsInfo | undefined, fits: boolean, whose = 'the host of the active terminal'): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${esc(s.name)}**\n\n`);
    if (s.description) {
      md.appendMarkdown(`${esc(s.description)}\n\n`);
    }
    const variants = Object.entries(s.variants ?? {}).filter(([, text]) => text.trim());
    // the text this host would get; with no host to go by, the script's own text or its first variant
    const forHost = system && fits ? this.scripts.describe(s, system) : undefined;
    const key = forHost?.key ?? (s.body.trim() ? 'default' : (variants[0]?.[0] ?? 'default'));
    const text = forHost?.text ?? (s.body.trim() ? s.body : (variants[0]?.[1] ?? ''));
    if (system && !fits) {
      md.appendMarkdown(`_Not available for ${esc(osLabel(system))}, which is what ${whose} runs._\n\n`);
    } else if (variants.length && key !== 'default') {
      md.appendMarkdown(`${esc(VARIANT_LABELS[key] ?? key)}:\n`);
    }
    if (text.trim()) {
      const shown = previewLines(text, TOOLTIP_LINES);
      // a fence longer than any run of backticks in the text, so the text cannot end the block
      const fence = '`'.repeat(Math.max(3, ...(shown.match(/`+/g) ?? []).map(run => run.length + 1)));
      md.appendMarkdown(`\n${fence}${['winget', 'choco', 'scoop', 'windows'].includes(key) ? 'powershell' : 'shellscript'}\n${shown}\n${fence}\n\n`);
    }
    const rows: [string, string][] = [];
    if (variants.length) {
      const keys = variants.map(([k]) => k).sort((a, b) => VARIANT_KEYS.indexOf(a) - VARIANT_KEYS.indexOf(b));
      rows.push(['Systems', [...keys.filter(k => k !== 'default').map(k => VARIANT_LABELS[k] ?? k), ...(s.body.trim() || keys.includes('default') ? ['any other system'] : [])].join(', ')]);
    } else if (s.os?.length) {
      rows.push(['Systems', s.os.map(f => VARIANT_LABELS[f] ?? f).join(', ')]);
    }
    rows.push(['Afterwards', effectiveRunMode(s, this.scripts.runSetting()) === 'stay' ? 'you stay connected' : 'the result is shown and the session ends']);
    if (s.runAs) {
      rows.push(['Runs as', `${s.runAs} (through sudo)`]);
    } else if (s.root) {
      rows.push(['Runs as', 'root (through sudo, unless you log in as root)']);
    }
    if (s.danger === 'safe') {
      rows.push(['Changes', 'nothing: it only reads']);
    } else if (s.danger === 'destructive') {
      rows.push(['⚠ Changes', 'destructive: it can delete data, stop services or restart the server']);
    }
    if (s.requires?.length) {
      rows.push(['Needs', s.requires.join(', ')]);
    }
    if (s.folder?.trim()) {
      rows.push(['Folder', s.folder.trim().split('/').join(' › ')]);
    }
    if (s.tags?.length) {
      rows.push(['Tags', s.tags.join(', ')]);
    }
    md.appendMarkdown('| | |\n|---|---|\n' + rows.map(([k, v]) => `| ${esc(k)} | ${esc(v)} |`).join('\n'));
    return md;
  }

  // ---- drag & drop. A script: onto a folder (or a script in it) = move there, onto "Favorites" = make it one, onto empty
  // space = out of its folder. A folder: onto a folder = into it, onto empty space = out of the folder it is in.

  handleDrag(source: readonly ScriptNode[], data: vscode.DataTransfer): void {
    const rows = source.filter((n): n is Extract<ScriptNode, { type: 'script' }> => n.type === 'script');
    const folders = source.filter((n): n is Extract<ScriptNode, { type: 'folder' }> => n.type === 'folder').map(n => n.path);
    if (rows.length || folders.length) {
      // a row under "Favorites" is the same script as its row in a folder: which of the two was taken hold of is kept apart
      const payload: DragPayload = {
        ids: rows.filter(n => !n.fav).map(n => n.script.id), favIds: rows.filter(n => !!n.fav).map(n => n.script.id), ...(folders.length ? { folders } : {}),
      };
      data.set(MIME, new vscode.DataTransferItem(JSON.stringify(payload)));
    }
  }

  async handleDrop(target: ScriptNode | undefined, data: vscode.DataTransfer): Promise<void> {
    let payload: DragPayload;
    try {
      payload = JSON.parse((await data.get(MIME)?.asString()) ?? '');
    } catch {
      return;
    }
    const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    const plain = strings(payload?.ids);
    const fromFavorites = strings(payload?.favIds);
    const ids = [...new Set([...plain, ...fromFavorites])];
    const dragged = strings(payload?.folders);
    if (target?.type === 'favorites' || (target?.type === 'script' && !!target.fav)) {
      // a folder cannot be a favorite: only the scripts are taken
      await this.scripts.setFavorites(ids, true);
      return;
    }
    const to = target?.type === 'folder' ? target.path : target?.type === 'script' ? cleanFolderPath(target.script.folder) : '';
    // a folder that is dragged together with the folder it is in goes where that one goes; let go over itself, or where it is, it stays
    const folders = dragged.filter(f => !dragged.some(other => !sameFolder(other, f) && isInFolder(f, other)) && !sameFolder(f, to) && !sameFolder(parentFolder(f), to));
    // a row of "Favorites" let go over empty space: nothing sensible to do with it. A script in a folder that is dragged stays in it.
    // Only those rows are left where they are: an ordinary row that was dragged along with them still moves.
    const moving = (target ? ids : plain).filter(id => !dragged.some(f => isInFolder(this.scripts.get(id)?.folder, f)));
    if (!folders.length && !moving.length) {
      return;
    }
    let refused: string | undefined;
    const error = await this.scripts.editFolders((file, now) => {
      let next = file;
      for (const from of folders) {
        const moved = moveFolder(next, from, to ? `${to}/${folderName(from)}` : folderName(from), now);
        if (moved.error) {
          refused = moved.error;
          return file;
        }
        next = moved.file;
      }
      return moveScripts(next, moving, to, now);
    });
    const problem = refused ?? error;
    if (problem) {
      void vscode.window.showWarningMessage(problem);
    }
  }

  dispose(): void {
    this.subs.forEach(s => s.dispose());
    this.changed.dispose();
  }
}

/** The Scripts list as the wiring gets it: the rows, the view they are in, and one thing to dispose. */
export interface ScriptsView extends vscode.Disposable {
  tree: ScriptsTree;
  view: vscode.TreeView<ScriptNode>;
}

/**
 * Creates the Scripts list. While it is on screen the line above the rows says where a script
 * goes when a terminal to a host is in front (or what is wrong with the scripts file) and the file is watched for changes made on
 * another computer. It asks nothing: where it sits is the setting `scripts.location`, and the
 * wiring puts it next to the terminal once when no place was chosen (see scriptsPlace.ts).
 */
export function createScriptsView(_context: vscode.ExtensionContext, scripts: ScriptsController): ScriptsView {
  const tree = new ScriptsTree(scripts);
  const view = vscode.window.createTreeView(SCRIPTS_VIEW_ID, { treeDataProvider: tree, dragAndDropController: tree, showCollapseAll: true, canSelectMany: true });
  let watching: vscode.Disposable | undefined;
  let hadProblem: boolean | undefined;

  // everything here reads the scripts file, so it waits until the list is on screen
  const chrome = () => {
    if (!view.visible) {
      return;
    }
    const problem = scripts.problem();
    const target = scripts.target();
    const alias = target ? (connectName(target.host) ?? target.host.alias) : undefined;
    view.description = alias;
    if (problem) {
      view.message = `${problem} The file is ${collapseHome(scripts.filePath())}.`;
    } else if (scripts.scripts().length && target && alias) {
      view.message = `Runs in: ${[alias, scripts.systemLabel(target.host)].filter(Boolean).join(' · ')}`;
    } else {
      // The empty list has its own words and buttons. With no terminal to a host in front there is nothing to say: a script asks for its host when it runs.
      view.message = undefined;
    }
    if (hadProblem !== !!problem) {
      hadProblem = !!problem;
      // "No scripts yet." would be wrong above a file that could not be read
      void vscode.commands.executeCommand('setContext', 'sshManager.scriptsProblem', hadProblem);
    }
  };

  const subs: vscode.Disposable[] = [
    tree,
    view,
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        watching ??= scripts.watch();
        chrome();
      } else {
        watching?.dispose();
        watching = undefined;
      }
    }),
    scripts.onDidChange(chrome),
    scripts.onDidChangeTarget(chrome),
    scripts.onDidChangeSystems(chrome),
  ];
  return {
    tree,
    view,
    dispose: () => {
      watching?.dispose();
      watching = undefined;
      subs.forEach(s => s.dispose());
    },
  };
}
