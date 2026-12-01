/**
 * The shapes shared by Scripts and the Market: a saved script, the system it runs on, and a
 * catalog of apps and ready-made commands. Types and small constant lists only, free of the
 * vscode API, so every module of the feature (and its plain-node tests) can import from here.
 */

// ---------------------------------------------------------------- the server a script runs on

export const OS_FAMILIES = ['linux', 'macos', 'freebsd', 'openbsd', 'netbsd', 'windows', 'unknown'] as const;
export type OsFamily = (typeof OS_FAMILIES)[number];

export const PACKAGE_MANAGERS = [
  'apt', 'dnf', 'yum', 'zypper', 'pacman', 'apk', 'xbps', 'opkg', 'brew', 'pkg', 'pkg_add', 'pkgin', 'winget', 'choco', 'scoop', 'nix', 'unknown',
] as const;
export type PackageManager = (typeof PACKAGE_MANAGERS)[number];

/**
 * What is known about a server's system: enough to pick the right variant of a command.
 * Decoded from the host's `os=` value (`ubuntu:24.04:apt:x64:systemd:bash`), see osProbe.ts.
 */
export interface OsInfo {
  family: OsFamily;
  /** os-release ID in lower case (`ubuntu`, `rocky`, `alpine`), or `macos` / `windows` / `freebsd` … */
  distro: string;
  version: string;
  pm: PackageManager;
  /** false on systems where packages are not installed the usual way (NixOS, read-only images, NAS appliances) */
  pmSupported: boolean;
  /** `x64`, `arm64`, `arm`, `x86`, or '' when unknown */
  arch: string;
  /** `systemd`, `openrc`, `launchd`, `rc`, `windows`, … or '' when unknown */
  init: string;
  /** the login shell: `bash`, `zsh`, `fish`, `cmd`, `powershell`, `pwsh`, … or '' when unknown */
  shell: string;
  /** `proxmox`, `raspberrypi`, `wsl`, `container`, `synology`, … or '' */
  platform: string;
}

// ---------------------------------------------------------------- a script

export const RUN_MODES = ['stay', 'close'] as const;
/** `stay`: run it and leave the session open. `close`: run it, show the result, end the session. */
export type RunMode = (typeof RUN_MODES)[number];

export const DANGERS = ['safe', 'changes', 'destructive'] as const;
/** `safe` only reads, `changes` modifies the system, `destructive` deletes data, kills or reboots. */
export type Danger = (typeof DANGERS)[number];

/** A `{{name}}` in a script that is asked for when it runs. */
export interface Placeholder {
  name: string;
  /** the question shown to the user; the name itself when missing */
  label?: string;
  default?: string;
  /** a regular expression (source) the answer must match; catalog commands always have one */
  pattern?: string;
}

/**
 * Keys a script's `variants` may use, tried in this order for a server: its package manager
 * (`apt`, `dnf`, …), its init system (`systemd`, `openrc`), its family (`linux`, `macos`,
 * `freebsd`, `windows`, …) and last `default`. A script's `body` is its `default`.
 */
export const INIT_KEYS = ['systemd', 'openrc'] as const;

export interface Script {
  /** stable id: `s_` + random for the user's own, `<catalog>:<id>` for one shown straight from a catalog */
  id: string;
  name: string;
  description?: string;
  /** the folder it is in, as a path with `/` between the levels (`Network/DNS`); '' or missing = not in a folder */
  folder?: string;
  tags?: string[];
  fav?: boolean;
  /** the command or commands, run by `sh` on the server (PowerShell on Windows) */
  body: string;
  /** other text for other systems, by variant key; an empty `body` plus variants = only those systems */
  variants?: Record<string, string>;
  /** label, default and check for the `{{name}}` marks; marks that are not listed here are still asked for */
  placeholders?: Placeholder[];
  /** how it ends; missing = the user's default (setting `sshManager.scripts.run`) */
  run?: RunMode;
  /** needs root: wrapped in sudo (or doas) when the login is not root */
  root?: boolean;
  /** run as this other user (`postgres`) through sudo */
  runAs?: string;
  /** missing on a user's own script = `changes` */
  danger?: Danger;
  /** follows a log or opens a shell: it never ends by itself */
  interactive?: boolean;
  /** the systems it is meant for; missing or empty = any */
  os?: OsFamily[];
  /** what must exist on the server: `systemd`, `docker`, `git`, … (shown, not enforced) */
  requires?: string[];
  /** set on a copy saved from a catalog: where it came from */
  source?: { catalog: string; id: string };
  /**
   * Set on a prompt for an AI assistant that is shown straight from a catalog: its words. Typing such an entry puts
   * the words (or the assistant's command with them) into the terminal as plain text. Not kept in the scripts file.
   */
  prompt?: string;
  /** when it was last changed, ms since 1970: the newer copy wins when two computers edited the same file */
  updated: number;
}

/** The colors a folder of scripts can have. */
export const FOLDER_COLORS = ['red', 'orange', 'yellow', 'green', 'blue', 'purple', 'pink', 'gray'] as const;
export type FolderColor = (typeof FOLDER_COLORS)[number];

/** What the file notes about a folder. A folder that only holds scripts and has no color needs no note. */
export interface ScriptFolder {
  color?: FolderColor;
  /** when it was last changed, ms since 1970: the newer copy wins, as with a script */
  updated: number;
}

/** The scripts file: `ssh-config-scripts.json`, kept next to the SSH config (or the shared file when sync is on). */
export interface ScriptsFile {
  version: 1;
  scripts: Script[];
  /** ids deleted here, with when: so a script deleted on one computer does not come back from another */
  deleted?: Record<string, number>;
  /** folders by their path (`Network/DNS`): the ones that have a color, and the ones that hold no script yet */
  folders?: Record<string, ScriptFolder>;
  /** paths of folders deleted or renamed here, in small letters, with when: so they do not come back from another computer */
  deletedFolders?: Record<string, number>;
  /**
   * Folders renamed or moved here, by their old path in small letters, with where they went and when. Another computer
   * that changes the folder under its old name (gives it a color) without knowing of the move then changes the folder
   * it became, and the old name does not come back empty.
   */
  movedFolders?: Record<string, { to: string; at: number }>;
}

// ---------------------------------------------------------------- the Market catalog

export const APP_PRIVILEGES = ['root', 'user', 'docker'] as const;
/** who runs a recipe: root (through sudo), the login user (never elevated), or `docker` (any host with Docker) */
export type AppPrivilege = (typeof APP_PRIVILEGES)[number];

/** A way to install an app that is not just "install the distro package". */
export interface AppVariant {
  id: string;
  label: string;
  /** package managers it applies to; `*` = any */
  pm: string[];
  /** when set, only these os-release IDs (`ubuntu`, `debian`, …) */
  os?: string[];
  as: AppPrivilege;
  install: string[];
  enable?: string[];
  post?: string[];
  check?: string;
  uninstall?: string[];
  /** `remote-script`, `third-party-repo`, `gpg-key`, `ssh-lockout-risk`, `firewall`, `service`, `interactive`, … */
  flags?: string[];
  /** the script a `remote-script` recipe downloads and runs */
  scriptUrl?: string;
  note?: string;
}

export interface CatalogApp {
  id: string;
  name: string;
  description: string;
  category: string;
  homepage?: string;
  docs?: string;
  /** a command that succeeds when the app is installed (`git --version`) */
  check?: string;
  /** distro packages by package manager: `{ apt: "git", dnf: "git", winget: "Git.Git" }` */
  pkg?: Record<string, string>;
  /** service to enable and start after a package install, by package manager */
  service?: Record<string, string>;
  /** on RHEL-like systems the package comes from EPEL, which is enabled first */
  epel?: boolean;
  variants?: AppVariant[];
  flags?: string[];
  notes?: string;
}

/** A ready-made command from a catalog pack. */
export interface CatalogCommand {
  id: string;
  pack: string;
  /** the picture on its tile: one of `COMMAND_ICONS` (catalog.ts). Left out, or a name this version does not know: the icon of its pack */
  icon?: string;
  title: string;
  description: string;
  os: OsFamily[];
  requires?: string[];
  /** the same text on every system it supports … */
  cmd?: string;
  /** … or a text per variant key */
  variants?: Record<string, string>;
  placeholders?: Placeholder[];
  needsRoot: boolean;
  runAs?: string;
  danger: Danger;
  interactive: boolean;
  note?: string;
  /**
   * Set on a prompt for an AI assistant: the words the assistant is given. Such an entry has no
   * command text of its own in the catalog: `cmd` is made from the prompt (`promptCommand`).
   */
  prompt?: string;
}

export interface CatalogGroup {
  id: string;
  title: string;
}

/** One catalog file: the built-in one, its online update, or a file or address the user added. */
export interface Catalog {
  /** schema version, 1 */
  schema: 1;
  /** rises with every published change: a downloaded catalog replaces the built-in one only when higher */
  version: number;
  name: string;
  /** app categories, in display order */
  categories: CatalogGroup[];
  /** command packs, in display order */
  packs: CatalogGroup[];
  apps: CatalogApp[];
  commands: CatalogCommand[];
}

/** Where a loaded catalog came from, for the label next to its entries. */
export interface CatalogSource {
  /** `builtin`, `online`, or `custom:<n>` */
  id: string;
  label: string;
  /** shipped with the extension or downloaded from its own repository; false for the user's own additions */
  official: boolean;
  /** file path or address */
  origin: string;
  version?: number;
  /** when it was last fetched, ms */
  fetched?: number;
  /** why it could not be loaded, in plain words */
  error?: string;
}

/** One concrete way to install (or remove) an app on one system: the steps to run, in order. */
export interface Recipe {
  appId: string;
  /** `package` for the distro package, else the variant's id */
  variantId: string;
  label: string;
  as: AppPrivilege;
  steps: string[];
  flags: string[];
  scriptUrl?: string;
  note?: string;
  check?: string;
}

// ---------------------------------------------------------------- settings

export const SCRIPT_LOCATIONS = ['panel', 'terminal', 'sidebar'] as const;
/** where the Scripts list sits: its own tab in the bottom panel, beside the terminal, or in the SSH side bar */
export type ScriptLocation = (typeof SCRIPT_LOCATIONS)[number];

export const SCRIPT_RUN_SETTINGS = ['script', 'stay', 'close'] as const;
/** `script`: each script decides. `stay` / `close`: always that. */
export type ScriptRunSetting = (typeof SCRIPT_RUN_SETTINGS)[number];

export const SCRIPT_CLICKS = ['paste', 'run', 'edit', 'none'] as const;
/** what a click on a script in the Scripts list does; `paste` types it into the terminal without pressing Enter */
export type ScriptClick = (typeof SCRIPT_CLICKS)[number];

export const SCRIPT_CONFIRMS = ['changes', 'always', 'never'] as const;
/** when to show the command and ask before running: for anything that is not read-only, always, or never */
export type ScriptConfirm = (typeof SCRIPT_CONFIRMS)[number];

export const ROW_BUTTONS = ['scripts', 'both', 'market', 'none'] as const;
/** which of the two new buttons a host row shows */
export type RowButtons = (typeof ROW_BUTTONS)[number];

export const SCRIPT_RECENTS = [0, 3, 5, 10] as const;
/** how many recently run scripts a host's list offers first (setting `scripts.recent`, 3 when not set) */
export type ScriptRecent = (typeof SCRIPT_RECENTS)[number];

export const OS_DETECT_MODES = ['auto', 'ask', 'off'] as const;
/** `auto`: look up the system when a script needs it. `ask`: only from "Detect System". `off`: never log in for it. */
export type OsDetectMode = (typeof OS_DETECT_MODES)[number];

export const PROMPT_ASSISTANTS = ['text', 'claude', 'codex'] as const;
/**
 * What a prompt of the Market is put into a terminal as (setting `market.assistant`): `text` is the words alone, for
 * an assistant that is already open there; `claude` and `codex` are that assistant's command with the words.
 */
export type PromptAssistant = (typeof PROMPT_ASSISTANTS)[number];

/** The repository the online catalog update is read from. */
export const CATALOG_URL = 'https://raw.githubusercontent.com/VRXT/ssh-config-manager/main/catalog/catalog.json';
