/**
 * What can be done with a folder of the Scripts list: make one, rename it, give it a color,
 * delete it. Each asks what it needs to know and then makes one change to the scripts file.
 *
 * A folder is named by its whole path (`Network/DNS`). No script is ever deleted here: the
 * scripts of a folder that is deleted move to the folder it was in.
 */
import * as vscode from 'vscode';
import { ScriptsController } from './scriptsController';
import { FOLDER_DEPTH, FOLDER_TOO_DEEP, FolderNode, addFolder, folderNameProblem, folderTree, moveFolder, parentFolder, removeFolder, setFolderColor } from './scriptsModel';
import { FOLDER_COLORS, FolderColor } from './scriptTypes';
import { FOLDER_THEME_COLORS } from './scriptsTree';

const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`;
const sameFolder = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
/** A path as a sentence shows it. */
const shown = (path: string) => path.split('/').join(' › ');

const say = (problem: string | undefined) => {
  if (problem) {
    void vscode.window.showWarningMessage(problem);
  }
};

/** The folder as the file has it now, or a word to the user that it is gone. */
function find(scripts: ScriptsController, path: string): FolderNode | undefined {
  const folder = scripts.folderTree().all.find(f => sameFolder(f.path, path));
  if (!folder) {
    void vscode.window.showWarningMessage('That folder is no longer there.');
  }
  return folder;
}

/** "New Folder…": asks for a name and makes an empty folder, in `parent` or (without one) in no folder. */
export async function newFolder(scripts: ScriptsController, parent = ''): Promise<void> {
  const inside = parent ? find(scripts, parent) : undefined;
  if (parent && !inside) {
    return;
  }
  const where = inside?.path ?? '';
  if (inside && inside.depth >= FOLDER_DEPTH) {
    say(FOLDER_TOO_DEEP); // said before a name is asked for: no name would do
    return;
  }
  const name = await vscode.window.showInputBox({
    title: inside ? `New Folder in ${shown(inside.path)}` : 'New Folder',
    prompt: 'Name of the folder',
    validateInput: value => folderNameProblem(scripts.folderTree(), where, value),
  });
  if (name === undefined) {
    return;
  }
  let problem: string | undefined;
  const error = await scripts.editFolders((file, now) => {
    problem = folderNameProblem(folderTree(file), where, name);
    return problem ? file : addFolder(file, where ? `${where}/${name}` : name, now);
  });
  say(problem ?? error);
}

/** "Rename Folder…": the folder keeps its place, its folders and its scripts. */
export async function renameFolder(scripts: ScriptsController, path: string): Promise<void> {
  const folder = find(scripts, path);
  if (!folder) {
    return;
  }
  const parent = parentFolder(folder.path);
  const name = await vscode.window.showInputBox({
    title: `Rename Folder ${shown(folder.path)}`,
    prompt: 'New name of the folder',
    value: folder.name,
    validateInput: value => folderNameProblem(scripts.folderTree(), parent, value, folder.path),
  });
  if (name === undefined || name.trim() === folder.name) {
    return;
  }
  let problem: string | undefined;
  const error = await scripts.editFolders((file, now) => {
    problem = folderNameProblem(folderTree(file), parent, name, folder.path);
    if (problem) {
      return file;
    }
    const moved = moveFolder(file, folder.path, parent ? `${parent}/${name}` : name, now);
    problem = moved.error;
    return moved.file;
  });
  say(problem ?? error);
}

/** "Set Folder Color…": one of the colors, or none. */
export async function colorFolder(scripts: ScriptsController, path: string): Promise<void> {
  const folder = find(scripts, path);
  if (!folder) {
    return;
  }
  type Item = vscode.QuickPickItem & { color?: FolderColor };
  const items: Item[] = [
    ...FOLDER_COLORS.map((color): Item => ({
      label: color[0].toUpperCase() + color.slice(1),
      description: folder.color === color ? 'current' : undefined,
      iconPath: new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(FOLDER_THEME_COLORS[color])),
      color,
    })),
    { label: 'No Color', description: folder.color ? undefined : 'current', iconPath: new vscode.ThemeIcon('circle-slash') },
  ];
  const picked = await vscode.window.showQuickPick(items, { title: `Color of the Folder ${shown(folder.path)}`, placeHolder: 'Select a color' });
  if (picked) {
    say(await scripts.editFolders((file, now) => setFolderColor(file, folder.path, picked.color, now)));
  }
}

/**
 * "Delete Folder…". An empty folder is deleted at once. One that holds scripts or folders asks
 * first, and says where the scripts go: they are moved out, never deleted.
 */
export async function deleteFolder(scripts: ScriptsController, path: string): Promise<void> {
  const folder = find(scripts, path);
  if (!folder) {
    return;
  }
  const inner = scripts.folderTree().all.filter(f => f.path.toLowerCase().startsWith(folder.path.toLowerCase() + '/')).length;
  if (folder.count || inner) {
    const parent = parentFolder(folder.path);
    const go = folder.count ? 'Move Scripts Out and Delete Folder' : 'Delete Folder';
    const detail = [
      folder.count
        ? `It holds ${plural(folder.count, 'script')}. ${folder.count === 1 ? 'It is not deleted: it moves' : 'They are not deleted: they move'} ${parent ? `to the folder “${shown(parent)}”` : 'out of the folder, to the top of the list'}.`
        : '',
      inner ? `The ${inner === 1 ? 'folder' : `${inner} folders`} in it ${inner === 1 ? 'is' : 'are'} deleted with it.` : '',
    ].filter(Boolean).join(' ');
    const pick = await vscode.window.showWarningMessage(`Delete the folder “${folder.name}”?`, { modal: true, detail }, go);
    if (pick !== go) {
      return;
    }
  }
  say(await scripts.editFolders((file, now) => removeFolder(file, folder.path, now)));
}
