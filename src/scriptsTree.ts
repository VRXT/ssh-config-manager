/**
 * The Scripts list: the user's scripts as a tree, in a view that can sit in its own tab of the
 * bottom panel, next to the terminal or in the SSH side bar.
 *
 * "Favorites" comes first, then the folders, then the scripts that are in no folder. A row shows
 * the script's name and the first line of its command; the line above the list says which host a
 * click goes to (the host of the active terminal). Everything a row can do is a command that the
 * wiring registers; this file only draws the rows and keeps the view's own texts up to date.
 *
 * The scripts file is read when the list is first shown, never earlier, and is looked at again
 * every few seconds only while the list is on screen.
 */
import * as vscode from 'vscode';
import { osLabel } from './osProbe';
import { VARIANT_KEYS, VARIANT_LABELS, appliesTo, effectiveRunMode, previewLines } from './scriptEngine';
import { ScriptsController } from './scriptsController';
import { firstLine, groupScripts } from './scriptsModel';
import { OsInfo, Script, ScriptClick } from './scriptTypes';
import { connectName } from './sshConfig';
import { collapseHome } from './store';
import { esc } from './tree';

export const SCRIPTS_VIEW_ID = 'sshManager.scripts';

export type ScriptNode =
  | { type: 'favorites' }
  | { type: 'folder'; name: string }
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

interface DragPayload {
  ids: string[];
  /** dragged from under "Favorites" */
  fav?: boolean;
}

const sameFolder = (a: string | undefined, b: string | undefined) => (a ?? '').trim().toLowerCase() === (b ?? '').trim().toLowerCase();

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
    const groups = groupScripts(this.scripts.scripts());
    const now = this.targetSystem();
    this.system = now.system;
    this.drawnFor = now.sig;
    if (!node) {
      return [
        ...(groups.favorites.length ? [{ type: 'favorites' } as ScriptNode] : []),
        ...groups.folders.map((f): ScriptNode => ({ type: 'folder', name: f.name })),
        ...groups.loose.map((script): ScriptNode => ({ type: 'script', script })),
      ];
    }
    if (node.type === 'favorites') {
      return groups.favorites.map(script => ({ type: 'script', script, fav: true }));
    }
    if (node.type === 'folder') {
      const folder = groups.folders.find(f => sameFolder(f.name, node.name));
      return (folder?.scripts ?? []).map(script => ({ type: 'script', script }));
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
      const count = this.scripts.scripts().filter(s => sameFolder(s.folder, node.name)).length;
      const item = new vscode.TreeItem(node.name, vscode.TreeItemCollapsibleState.Expanded);
      item.id = `f|${node.name.toLowerCase()}`;
      item.description = String(count);
      item.iconPath = new vscode.ThemeIcon('folder');
      item.contextValue = 'scriptFolder';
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
      rows.push(['Folder', s.folder.trim()]);
    }
    if (s.tags?.length) {
      rows.push(['Tags', s.tags.join(', ')]);
    }
    md.appendMarkdown('| | |\n|---|---|\n' + rows.map(([k, v]) => `| ${esc(k)} | ${esc(v)} |`).join('\n'));
    return md;
  }

  // ---- drag & drop: onto a folder (or a script in it) = move there, onto "Favorites" = make it one, onto empty space = out of its folder

  handleDrag(source: readonly ScriptNode[], data: vscode.DataTransfer): void {
    const rows = source.filter((n): n is Extract<ScriptNode, { type: 'script' }> => n.type === 'script');
    if (rows.length) {
      const payload: DragPayload = { ids: rows.map(n => n.script.id), fav: rows.some(n => n.fav) };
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
    const ids = Array.isArray(payload?.ids) ? payload.ids.filter(id => typeof id === 'string') : [];
    const toFavorites = target?.type === 'favorites' || (target?.type === 'script' && !!target.fav);
    if (!target && payload.fav) {
      // a row of "Favorites" let go over empty space: nothing sensible to do with it
      return;
    }
    const folder = target?.type === 'folder' ? target.name : target?.type === 'script' ? (target.script.folder ?? '').trim() : '';
    for (const id of ids) {
      const s = this.scripts.get(id);
      if (!s) {
        continue;
      }
      if (toFavorites) {
        if (!s.fav) {
          await this.scripts.setFavorite(id, true);
        }
        continue;
      }
      if (sameFolder(s.folder, folder)) {
        continue;
      }
      const error = await this.scripts.save({ ...s, folder: folder || undefined });
      if (error) {
        void vscode.window.showWarningMessage(error);
        return;
      }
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
 * goes (or what is wrong with the scripts file) and the file is watched for changes made on
 * another computer. It asks nothing: where it sits is the setting `scripts.location`, and the
 * wiring puts it next to the terminal once when no place was chosen (see scriptsPlace.ts).
 */
export function createScriptsView(_context: vscode.ExtensionContext, scripts: ScriptsController): ScriptsView {
  const tree = new ScriptsTree(scripts);
  const view = vscode.window.createTreeView(SCRIPTS_VIEW_ID, { treeDataProvider: tree, dragAndDropController: tree, showCollapseAll: true });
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
    } else if (!scripts.scripts().length) {
      // the empty list has its own words and buttons
      view.message = undefined;
    } else if (target && alias) {
      view.message = `Runs in: ${[alias, scripts.systemLabel(target.host)].filter(Boolean).join(' · ')}`;
    } else {
      view.message = 'Open a terminal to a host, or pick one when you run a script';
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
