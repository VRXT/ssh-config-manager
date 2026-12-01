<p align="center">
  <img src="images/hero.jpg" alt="A terminal, a folder of servers, a cloud and a key" width="100%">
</p>

<h1 align="center">SSH Config Manager</h1>

<p align="center">
  Your SSH hosts in one tidy panel inside VS Code: folders, search, one-click connect, backups and sync —<br>
  all stored as comments <b>inside your normal SSH config file</b>.
</p>

<p align="center">
  <a href="https://vrxt.github.io/ssh-config-manager/"><b>Website</b></a> ·
  <a href="https://marketplace.visualstudio.com/items?itemName=vrxt.ssh-config-manager">VS Code Marketplace</a> ·
  <a href="https://open-vsx.org/extension/vrxt/ssh-config-manager">Open VSX</a>
</p>

<p align="center">
  <a href="https://marketplace.visualstudio.com/items?itemName=vrxt.ssh-config-manager"><img src="https://vsmarketplacebadges.dev/version-short/vrxt.ssh-config-manager.svg?label=Marketplace&color=1f6feb" alt="Marketplace version"></a>
  <a href="https://marketplace.visualstudio.com/items?itemName=vrxt.ssh-config-manager"><img src="https://vsmarketplacebadges.dev/installs-short/vrxt.ssh-config-manager.svg?label=installs&color=1f6feb" alt="Marketplace installs"></a>
  <a href="https://open-vsx.org/extension/vrxt/ssh-config-manager"><img src="https://img.shields.io/open-vsx/v/vrxt/ssh-config-manager?label=Open%20VSX&color=a60ee5" alt="Open VSX version"></a>
  <a href="https://open-vsx.org/extension/vrxt/ssh-config-manager"><img src="https://img.shields.io/open-vsx/dt/vrxt/ssh-config-manager?label=downloads&color=a60ee5" alt="Open VSX downloads"></a>
  <a href="https://github.com/VRXT/ssh-config-manager/actions/workflows/ci.yml"><img src="https://github.com/VRXT/ssh-config-manager/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license"></a>
</p>

![The Hosts panel next to the config file it writes](images/overview.png)

The file stays the single source of truth. Everything the panel adds is a `#@…` comment line that
OpenSSH ignores, so `ssh`, Remote-SSH and every other tool keep working exactly as before.

## What you get

- **A home page** that opens when you start the editor: every host one click away, favorites and recent ones first
- **Folders and subfolders** for your hosts, with icons, colors, tags, notes and favorites
- **Search** as you type, plus one-click filters by tag, provider and folder
- **Connect** in a terminal or through Remote-SSH, straight into a folder on the server if you like
- **A tidy Remote-SSH list**: VS Code's own "Connect to Host" list gets the same folders, with headings and gaps
- **Backups** next to the config file before every change, with one-click restore
- **Sync** between your computers through a file in Dropbox, iCloud Drive or OneDrive
- **SSH key help**: see which hosts need a key that is not on this computer, and set one up in one step
- **Server status**: a small green or red dot on every host's icon shows whether the server is up right now
- **Test Connection**: when a host will not connect, a checklist shows which step fails and how to fix it
- **Scripts and a Market**: save the commands you run on your servers and run them on a host with one
  click, or pick from 80 apps to install and over 100 ready-made commands, each in the form the server's
  system needs. Keep your scripts in folders inside folders, each with a color
- **AI Prompts**: 58 ready-made tasks for Claude Code or Codex on a server (health check, slow
  network, security review, what fills the disk). They look and report, and change nothing by themselves
- **Keyboard shortcuts** for almost everything, shown in the menus
- **A setup wizard** on first run, a short **What's New** tour after an update that brought features,
  and a **settings page** you can open any time

## Get started in a minute

Install **SSH Config Manager** from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=vrxt.ssh-config-manager)
(or `ext install vrxt.ssh-config-manager`). In Cursor, VSCodium, Windsurf and other VS Code builds, install it from
[Open VSX](https://open-vsx.org/extension/vrxt/ssh-config-manager): search for it in the editor's Extensions view.
The setup wizard opens the first time and walks through everything, one screen at a time. Every step
is optional, and you can run it again whenever you like: **⋯ → Setup Wizard** in the Hosts panel.

![The setup wizard: numbered steps on the left, one topic per screen](images/wizard.png)

Your existing `~/.ssh/config` is listed right away. Nothing is converted, and nothing is written until
you change something. Prefer VS Code's own checklist? The main steps are on the **Get Started** page
(**SSH Manager: Open the Get Started Guide**).

**After an update** that brought new features, a short tour opens by itself, once: only the steps that
are new, each with a button to try it. It is **SSH Manager: What's New** afterwards, also under
**⋯ → What's New** in the Hosts panel and in **Settings → Setup & help**.

**Something wrong, or an idea?** **SSH Manager: Send Feedback…** (also **⋯ → Send Feedback…** and
**Settings → Setup & help**) opens a new issue on GitHub in your browser. Only the versions of the
extension and the editor and the name of your system (macOS, Windows, Linux) are filled in; nothing
about your hosts.

## Folders

A folder holds hosts and subfolders, like in Finder or Explorer: a folder per project or customer,
subfolders such as *Production* and *Staging* inside.

<img src="images/tree.png" width="420" align="right" alt="Host tree with a tooltip showing note, folder, tags, provider and ProxyJump">

- **New Folder** / **New Subfolder** from the toolbar or the right-click menu
- **Drag a host** onto a folder to move it, or onto another host to place it next to it
- **Rename, move, color, icon** on any folder; **Enable / Disable** hides a whole folder from `ssh` without deleting it
- **Hover a host** for its note, folder, tags, provider and jump host
- **Provider detection**: LAN, Tailscale, AWS, Hetzner, DigitalOcean, Azure, Google Cloud, OVH, …
- Hosts from `Include`d files are listed read-only

<br clear="right">

### Search and filter

<img src="images/search.png" width="420" align="right" alt="Search panel with the Home Lab folder and #backup tag selected">

The **Search** panel sits above the host list:

- Type to filter instantly. Every word must match somewhere: name, HostName, User, Port,
  IdentityFile, ProxyJump or any other option, tags, note, folder or provider.
- Click tags, providers and folders to narrow the list. Several picks in one row mean *any of them*;
  picks in different rows must *all* match.
- Folders open automatically while a search is on, and go back to how you left them when you clear it.

<br clear="right">

### Edit hosts in a form

HostName, User, Port, several IdentityFiles, ProxyJump, a remote folder, and any raw extra options.
Only that host's lines are rewritten; every other line of the file is kept byte for byte.

![Host editor form](images/edit-host.png)

## SCM Home: your hosts when the editor opens

A home page with every host one click away. It opens by itself when you start the editor in a window
with no folder and no file open, which is the moment you are about to go somewhere.

![SCM Home: favorites and recent hosts first, then every folder, with a status dot on each host](images/home.png)

- **Favorites** and the hosts you **connected to last** come first, then every folder with its subfolders
- Each host shows its address, provider, tags and its **up / down dot**
- The **search box has the focus**: type a name, address, tag, folder or provider and press **Enter**
- **One click connects.** The other ways (terminal, this window, new window) show when you point at a
  host, next to a **bolt** for its [scripts](#scripts-and-the-market), a **star** to make it a favorite
  and a **pencil** to edit it
- What the server runs (Ubuntu 24.04, Alpine 3.20, …) is shown on the host once it is known
- Click **up** or **down** in the banner to see only those hosts; click a folder's name to fold it away
  (the page remembers which ones)
- A checkbox under the numbers, **Open this page when a window has no folder or connection open**:
  ticked, the page opens by itself in an empty window; not ticked, only when you ask for it
- A **quote of the day** under the banner: one line from Developer Excuses or Programming Excuses,
  new every day. Your editor never contacts the two sites: the extension's repository on GitHub
  collects one line from each twice a day, and the page reads that one small file from GitHub, at
  most once a day. Until it was read for the first time, or on a day without a connection, the page
  shows one of a few lines of the extension's own

| Key | |
|---|---|
| Type anywhere | Search |
| `Enter` | After a search: connect to the first result. On a host: connect to it |
| `Ctrl+Enter` / `Cmd+Enter` | Connect in a terminal instead |
| `Shift+Enter` | The host's scripts, apps and ready-made commands |
| Arrow keys | Move between hosts |
| `/` | Back to the search box |
| `Esc` | Clear the search and the up / down filter |

**Make it yours** in **Settings → Home page**: when it opens (no folder open, every window, or never),
what a click does, a compact size with one line per host, the banner on or off, how many recent
hosts to show, and the quote of the day (one of the two sites, a random one of them, or off: then
nothing is asked for). It never opens by itself in a window that is already connected to a server.

Open it any time with **SSH Manager: Home** in the Command Palette, or **⋯ → Home** in the Hosts panel.

SCM is short for SSH Config Manager. Every page of the extension has it in the name of its tab: SCM
Home, SCM Scripts, SCM Market, SCM Setup and SCM Settings, and **SCM: name** for the form that edits
a host. The commands that open them are still found under **SSH Manager:** in the Command Palette.

## Connect your way

Connect in a terminal, or open the host in this / a new window through Remote-SSH: from the buttons on
the row, the right-click menu, `Enter`, or the quick picker (`Cmd+Alt+S` on macOS, `Ctrl+Alt+S`
elsewhere, or the **SSH** button in the status bar).

![Quick connect picker grouped by folder](images/quick-connect.png)

The list keeps your folders and each icon's color, and shows the same small status dot as the Hosts
panel: green for up, red for down, yellow on a folder with a mix.

**Not only in Microsoft's VS Code.** Opening a host in a window uses whichever SSH extension your
editor has: *Remote - SSH* in VS Code, Cursor's own in Cursor, *Open Remote - SSH* in VSCodium and
other builds. If none is installed, you are told which one to get. Connecting in a terminal needs
nothing extra.

**Open a folder directly.** Give a host a *remote folder* such as `/var/www/html` (in the edit form, or
right-click → **Set Remote Folder…**). **Open in Window** then opens that folder on the server instead
of an empty window, and **Connect in Terminal** starts the shell there.

## A tidy Remote-SSH list

VS Code's own **Remote-SSH: Connect to Host** list shows every host in one long row and cannot be
themed. SSH Config Manager gives it the same structure as the panel: a heading for every folder and
subfolder, a blank row between folders, and your favorites on top.

![Settings page for the Remote-SSH list, with a live preview](images/remote-list.png)

It is **on by default** as soon as you have folders, and you are told the first time it is applied.
The rows are harmless extra `Host` lines in the config file; one switch in **Settings → Remote-SSH list**
(or **SSH Manager: Format Remote-SSH Host List…**) removes them again.

## Backups and restore

Before every change, a copy of the config is saved in a folder right next to it:

```
~/.ssh/config
~/.ssh/ssh-config-backups/config-2026-11-18_21-05-33.bak
```

- **Restore from Backup…** lists them newest first, lets you compare with the current file, and backs
  up the current file before restoring, so a restore can be undone too
- **Back Up Now** takes one on demand
- The newest 30 are kept (change it in **Settings → Backups**, or `sshManager.backup.keep`)

They are plain copies of the config, so you can also restore one by hand.

![Backups in the settings page](images/backups.png)

## Sync between computers

Use the same hosts on every computer through a file in a folder that Dropbox, iCloud Drive or OneDrive
keeps in sync. Run **SSH Manager: Set Up Sync Between Computers…** (or **Settings → Sync**), pick a
way, pick the file, and do the same on your other computers with the same file.

![Sync settings: off, copy both ways, link, include](images/sync.png)

| Way | What happens | Good to know |
|---|---|---|
| **Copy both ways** (recommended) | Your config stays a normal local file. Every change is copied to the shared file, and changes from your other computers are copied back, with a backup first. | Works on macOS, Windows and Linux, and offline. If both sides changed, you choose which to keep; the other is saved as a backup. |
| **Link to the shared file** | Your config becomes a symbolic link to the shared file. One real file. | Windows needs Developer Mode or administrator rights for links. |
| **Include the shared file** | `~/.ssh/config` keeps one `Include "<shared file>"` line and the extension edits the shared file. | Anything else you put in `~/.ssh/config` stays on that computer only. |

Turning sync off always leaves the computer with a complete, normal config of its own.

> **Your SSH keys are never synced.** Only the config file is shared. For safety, private keys stay on
> each computer: copy them to your other computers yourself (to the same path the config uses, for
> example `~/.ssh`), or make a new key there with **Set Up SSH Key…**.

## SSH keys

**Check SSH Keys on This Computer** lists the hosts whose key file is not here (a host with several
`IdentityFile` lines is fine as long as one of them exists). Those hosts also carry a ⚠ in the panel.

Right-click a host → **Set Up SSH Key…** to fix it in one step:

![Set Up SSH Key picker: generate a new key or use an existing one](images/ssh-key.png)

1. **Generate a new key** (ed25519, saved in `~/.ssh`, optional passphrase) or **pick an existing one**.
2. The key is added to the host as `IdentityFile`.
3. A terminal opens and copies the public key to the server's `~/.ssh/authorized_keys`. Type the
   server password there once; after that the host logs in with the key.

It goes through `ssh <host>`, so `User`, `Port`, `ProxyJump` and the rest of the config apply, and it
always runs on your computer, also from a window that is connected to a remote.

## Server status: up or down

<img src="images/status.png" width="320" align="right" alt="Host and folder icons with a small status dot: green for up, red for down, yellow for a folder with both">

A small dot on every host's icon shows whether the server answers right now: green = up,
red = down, a grey ring = not checked. The green dot pulses softly and the red one blinks (switch
the animation off in the settings if you prefer a still dot). A folder gets a dot too: green when
all its hosts are up, red when all are down, **yellow when some are up and some are down**. It also shows how many of its hosts are down, and the tooltip of a host tells how
it was checked, how long the answer took and when.

Choose how to check in **Settings → Server status**:

| Check | A server is up when… | Good to know |
|---|---|---|
| **SSH port** (default) | something answers on the host's SSH port | No login is made. Works for almost every server. |
| **Ping** | the host answers a ping | Many cloud servers block ping and would show as down. |
| **Web address** | `https://<HostName>/` answers | Any answer except a 5xx error counts as up. |
| **Off** | | No dots, nothing is checked. |

- **One host, another way**: right-click a host → **Set Status Check…** to give it its own check,
  for example a health URL such as `https://example.com/health`, or no check at all
- **Refresh** in the Hosts panel checks everything again; right-click a host → **Check Server Status
  Now** checks just that one
- Checks repeat every 5 minutes (1 min, 15 min, or only on Refresh), and only while the Hosts panel
  is visible
- Hosts behind a jump host (`ProxyJump`) cannot be reached from your computer directly, so they stay
  grey unless you give them a web address

A red dot says *that* a server is down. For *why*, use **Test Connection…** below.

<br clear="right">

## When a host will not connect

Right-click a host → **Test Connection…**. A checklist runs the steps `ssh` takes, in order, and
stops guessing for you:

| Step | What it checks |
|---|---|
| **Read the ssh config** | What `ssh` will really use for this host: address, user, port, keys |
| **Find the server** | The name resolves to an address |
| **Reach the SSH port** | Something answers on the port (firewall, VPN, wrong port) |
| **Check the key file** | The key exists, is private (not readable by others), and whether it has a passphrase |
| **Check the SSH agent** | Which keys the agent holds |
| **Check the server's identity** | The server is known, or its stored key has changed |
| **Log in with a key** | One real login attempt, without asking for a password |

Each problem is explained in plain words with the fix next to it: **Make the Key Private**,
**Set Up SSH Key…**, **Add Key to Agent**, **Use Only This Host’s Key** (for "too many authentication
failures"), **Forget the Old Host Key…** (after a warning about what a changed server key can mean), or
**Edit Host**. After a fix the test runs again by itself.

**Copy Report** puts the result on the clipboard as text, handy for a colleague or a support ticket.
It contains host names and file paths, never keys or passwords.

The test uses your own `ssh` program, makes one connection attempt, never asks for or stores a
password, and changes nothing unless you press a fix button.

## Scripts and the Market

**Scripts** are the commands you keep typing on your servers, saved once: restart the web server, see
what fills the disk, deploy the app. Pick a host, pick a script, and a terminal opens to that host and
runs it. The **Market** is a catalog that comes with the extension: 80 apps to install (Docker, nginx,
PostgreSQL, Node.js, Tailscale, …) and over 100 ready-made commands (disk, services, logs, Docker,
Git, certificates, …), each with the right commands for the system the server runs. A third tab,
**AI Prompts**, holds 58 ready-made prompts for an AI assistant (health check, network, performance,
security, logs, Docker, web servers, databases, backups, code): **Run on…** starts Claude Code on the
server, or Codex when Claude Code is not there, and gives it the prompt. Both assistants can be
installed from the Market. Every prompt ends with the same rules (only read and report, change
nothing, print no secrets, ask before any fix), and the assistant asks before it runs a command that
is more than reading. What it reads on the server is sent to Anthropic or OpenAI.

**Run a script on a host**: press the **bolt** on a host's row in the Hosts panel. A menu opens right
there:

- **Show Scripts Here** lists the host's scripts as rows under it: your **favorite** scripts that fit
  its system, the ones you **ran last**, then **All Scripts** by folder. A click on a script runs it on
  that host. Each script has buttons to run and to edit it, and **Copy Command** in its right-click
  menu. **Hide Scripts**, or collapsing the host, puts the rows away again
- **Install an App…** and **Ready-Made Commands…** open the Market for that host, with only what fits
  its system
- **Browse the Market** and **New Script…**

**Show Scripts Here**, **Install an App…** and **Ready-Made Commands…** are also in the host's
right-click menu.

**SSH Manager: Run Script…** in the Command Palette, or `Shift+Enter` on a selected host, offers the
same as a list at the top of the window. There each row also has buttons to edit the script, to type
it into the terminal without running it, and to copy it. Select several hosts first and the script
runs on each of them, in a terminal of its own: above five hosts you are asked first, an answer you
give is used for all of them, and Esc at any question calls the whole run off. The same list is on
every host of the home page and in the quick picker.

### Your scripts

**SSH Manager: Open Scripts Page** opens a page to write and organize them: name, folder, tags, the
command (one line or a whole script, with `#!/bin/bash` or `#!/usr/bin/env python3` on top if you
want another interpreter), and:

- **Different text per system**: one text for Debian / Ubuntu (apt), another for Fedora / RHEL (dnf),
  Alpine, macOS, Windows, … The script then runs the one that fits the host, and does not run on a
  system it has no text for
- **Needs root**: the whole script runs in one root shell through `sudo` (or `doas`). If `sudo` asks
  for a password, it asks you, in the terminal, as always. The extension never sees it
- **Questions**: write `{{name}}` or `{{name:default}}` in the command and you are asked for the value
  when it runs; your last answer is offered the next time. `{{sudo}}`, `{{ssh_port}}` and
  `{{login_user}}` are filled in for you. An answer under a name that holds `password`, `secret` or
  `token`, or that ends with `key` (`api_key`; not `pubkey` or `key_name`), is typed as dots, never
  remembered, and shown as dots in the dialog. Nothing is filled in for it, not its default either,
  so only what you typed yourself is ever hidden. Leave the box empty to use the default: the box
  says so, and the default is then shown in the open (but see
  [below](#what-runs-and-when-you-are-asked) before you use one)
- **Read-only, changes the system, or destructive**: decides when you are asked first (see below)

| After a script ran | |
|---|---|
| **Stay connected** | You are left logged in, in a normal shell on the server |
| **Run and close** | The result stays on screen with its exit code until you press Enter, then the session ends |

Each script says which one it wants; **Settings → Scripts & Market** can decide it for all of them.

Your scripts live in one file, `ssh-config-scripts.json`, next to your SSH config (next to the shared
file when sync copies it), so with [sync](#sync-between-computers) set up they are on your other
computers too. **Export Scripts…** and **Import Scripts…** move them by hand; both work with files on
this computer, also in a window that is connected to a remote.

- A change made in another window or on another computer is picked up by itself: the file is looked at
  again whenever a list of scripts opens and before a script runs
- A file that cannot be read (a sync app that is still downloading it, for example) is said so above
  the Scripts list, never written over, and read again as soon as it can be
- When the file's place changes (sync was set up, or another config file was chosen), the scripts of
  the old place come along. When the new place has scripts of its own, you are asked first; on
  **Merge Them** the two files are merged. You are also asked when the window did not see the place
  change (the setting was changed while it was closed, or by another window): **Bring Them Over** or
  **Leave Them There**. An answer goes for every window, and when another window or your sync app
  brought the scripts over while the question was open, there is nothing left to ask. If it cannot
  be done at that moment, you are told where your scripts still are, and it is tried again by itself

### Folders for your scripts

A folder can be inside another folder, up to four levels: write `Network/DNS` in a script's **Folder**
box, or make the folders in the Scripts list.

- **New Folder** is the button at the top of the Scripts list. A right-click on a folder has **New
  Subfolder…**, **Rename Folder…**, **Set Folder Color…** and **Delete Folder…**
- A folder can have one of eight **colors**: it shows on the folder's icon in the list and as a dot
  on the Scripts page. A folder can also be empty
- **Drag** scripts, several at once, onto a folder to move them, or onto the empty part of the list
  to take them out; drag a folder onto another folder to put it inside
- Renaming or moving a folder takes its folders and scripts along. **Deleting a folder never deletes
  a script**: it asks first, and the scripts move to the folder it was in
- The number next to a folder counts the scripts in its subfolders too
- Folders and their colors are kept in the scripts file and sync like scripts do

### The Scripts list, beside your terminal

A list of your scripts that stays in view while you work. The line above it names the host of the
terminal you are in ("Runs in: store-web-1 · Ubuntu 24.04 · apt"), and a click on a script types it
into that terminal without pressing Enter, so you can read it first. A script of a few plain commands,
one a line, is typed as one line with `;` between them (`cd /srv/store; git pull --ff-only`). A script
that cannot be typed as plain text (a block over several lines, it needs root, or it holds characters
the server's shell would read differently) is packed into one line of base64; its text is shown to you
in a dialog first, unless you chose never to be asked about your own scripts.

**Why base64?** The line is typed into a shell the extension knows little about: bash, zsh, fish or
another one, on your computer or on a server. They disagree about characters such as `$`, `!` and
`*`, and a line break typed into a terminal is Enter. Base64 is only letters, digits, `+`, `/` and
`=`, which every shell hands on unchanged. It is exactly the text of your script: nothing is added,
nothing is hidden, and nothing runs until you press Enter. To read a packed line yourself, copy the
letters and run `echo THE-LETTERS | base64 -d`. The first time a packed line is typed in a session,
a message says so and offers **Show Its Text**. With no terminal open, the click offers to
run the script on a host instead; it never runs it by itself. A terminal whose session has ended (you
typed `exit`, or the connection was lost) is a shell on your own computer again, so nothing is typed
into it without asking, and the same goes for a terminal that was not opened to a host from here.

In a Remote-SSH window the shells you open in the window are shells on the host the window is
connected to: the list names that host and types into them at once, with the commands for its system.
A terminal that runs something else (a task, a debug session, a program an extension draws) is still
asked about, and so is a terminal you opened on your own computer in that window. The host has to be
in your SSH config, and the window has to tell where it is connected: it does once a folder or a file
of the server is open in it. A window with neither is asked about as before, also when you opened it
from here. A window that was opened to an address and not to a name from your config is taken for the
host that points at that address; running a script from it asks you for the host first.

Typing never presses Enter: at a shell prompt nothing runs until you press it yourself. So every
question that stands before the typing has a **Don't Ask Again** button. It types the script and
switches the questions off: from then on a click puts the script into the active terminal at once,
whatever the script is and whatever the terminal is connected to, also a terminal whose session has
ended. If a program that reads every key is open in that terminal (an editor, a pager, a yes/no
question), the typed characters are its commands: look at the terminal before you click.
**Settings → Scripts & Market → Ask before typing** (or `sshManager.scripts.askBeforeTyping`)
switches them back on. A script with `{{questions}}` still asks for its answers, and running a
script is not changed by this: that follows **Show the command and ask first**.

Each row has buttons to run it in a new
terminal, type it, or edit it. Put the list where you like, with **Move Scripts Panel…** or in the
settings:

| Where | |
|---|---|
| **Next to the terminal** (default) | Inside the Terminal tab, beside the terminal |
| **In a tab of its own** | A tab named SCM Scripts in the bottom panel, next to Terminal |
| **In the SSH side bar** | Together with the Hosts list |

The list gets next to the terminal by itself, once: the first time you open the list, connect to a
host in a terminal, or run a script. Nothing is opened or moved while the editor starts. A message
says that it happened, with a **Move It…** button for another place. If you chose a place before, the
list stays there.

Next to the terminal, the editor draws the terminal as one of two parts of that tab, each under a
small header of its own. The terminal's own buttons, **+** (new terminal), split and Kill, are in its
"Terminal" header there, and they show only while the pointer or the cursor is in the terminal. The
**Terminal** menu and the keyboard shortcuts always work, and so does a right-click in the terminal.
If you want those buttons in view all the time, move the list to a tab of its own or to the side bar.

Moving the list uses a command of VS Code itself that is not part of its public interface. Other
editors built on VS Code (Cursor, VSCodium, Windsurf, …) and older versions of VS Code may not have it,
or may not have a place next to the terminal. There the list stays in a tab of its own in the bottom
panel, which works everywhere, and nothing is moved by itself. When you choose a place, such an editor
says once that it cannot move the list: drag the SCM Scripts tab to where you want it.

### It knows what the server runs

`apt install`, `dnf install` or `apk add`? To choose the right text, the extension looks up what a
server runs: the system and its version, its package manager, and its shell.

- **When**: only when it is needed, which is when you open a host's script list, run a script or
  install an app, and the system is not known yet. Never when the editor starts, and never for all
  your hosts at once
- **How**: one login in the background with your own `ssh` program and your config, running one short
  command that only reads (`/etc/os-release`, `uname`, which package managers are there)
- **Never a password**: the login does not ask for anything, not in a window and not on a terminal. A
  host that needs a password, or whose key is not known yet, is simply left alone, and how host keys
  are trusted is never changed. It is looked at again after you have connected to it in a terminal
  from here, or set up a key for it
- **Where it is kept**: with the host in your config file, as `os=ubuntu:24.04:apt:x64:systemd:bash`.
  You see it in the host's tooltip, on its tile on the home page and above the Scripts list. For a
  host from an `Include` file, or when the config file cannot be written, it is kept on this computer
  instead
- **When the host moves**: if you point a host at another server (its address, user, port or jump host
  changes), the system that was looked up before is not used for it any more. It is looked up again,
  or, when you limited or switched off the lookup, you are told and can use **Detect System** or
  **Set System…**. A system you set by hand stays as it is

Right-click a host → **Detect System** looks it up now, and **Set System…** lets you choose it yourself
(for a host that asks for a password, for example). A script with texts for several systems still
works while the system is not known: it then finds the package manager on the server as it runs.
**Settings → Scripts & Market** can limit the lookup to **Detect System**, or switch it off.

### The Market

**SSH Manager: Market** opens the catalog: **Apps**, **Commands** and **AI Prompts**, a search box, and a **For**
selector that aims it at one of your hosts (or at a system by name). An app shows every way to install
it on that system (the system's own package, the vendor's repository, a container, …) with the exact
commands, and buttons to **Install on…**, **Check if Installed**, **Uninstall…**, **Copy**, or **Add
to My Scripts** to keep an editable copy. **Check if Installed** only looks and changes nothing on the
server: its dialog shows the one command it asks with (`git --version`, say), and the answer appears
in a terminal.

Every built-in app has a picture. 39 of the 80 built-in apps show a logo: 35 come from the free
[Simple Icons](https://simpleicons.org) set (for Prometheus node_exporter it is the logo of the
Prometheus project), and 4 are the project's own logo, taken from a repository of the project or of
its maker under the open licence there. The other 41 show an outline icon that says what the tool
does: the tool has no logo of its own, or its logo was left out because the rules of its owner ask
for permission, no licence is named for the file, the rules could not be read, or the logo cannot be
read at this size. Every ready-made command has an icon of its own. The pictures are part of the
extension and nothing is downloaded for them. A catalog of your own cannot bring pictures: a command
in it may name one of the built-in icons with `"icon"` (the built-in catalog shows the names; the
three that look like a seal of approval are kept for the built-in catalog). An app in it never shows
a logo, whatever its `id` is: it gets an outline icon when its `id` is one the extension has an icon
for, and otherwise shows the first letter of its name.

**How the catalog is updated.** It ships with the extension, so the Market works offline. To get new
apps and fixes between releases, the extension downloads one file,
[`catalog/catalog.json`](https://github.com/VRXT/ssh-config-manager/blob/main/catalog/catalog.json),
from its own GitHub repository: when you open the Market or a host's list of apps (**Install an
App…**), at most once a day, and only if the file changed. Showing a host's scripts (**Show Scripts
Here**, or its **Run Script…** list) never fetches a catalog, and running a script never asks the
repository. The file is checked before
it is used and replaces the built-in catalog only while it is newer. Nothing about you or your servers is sent. **Settings →
Scripts & Market → Catalog updates** (or `sshManager.market.updates`) turns it off; the Market then
keeps the catalog you have.

**Uninstall…** runs the system's own removal. On Debian and Ubuntu that is `apt-get remove
--auto-remove`, which also takes away packages that were only there for that app; apt lists them and
asks before it does.

**A catalog of your own.** Add a file or an `https://` address under **Settings → Scripts & Market →
Catalogs of your own** (or `sshManager.market.catalogs`), for example the tools and commands your team
uses. A catalog is one JSON file:

```json
{
  "schema": 1,
  "version": 1,
  "name": "Team tools",
  "categories": [{ "id": "team", "title": "Team" }],
  "packs": [{ "id": "team", "title": "Team" }],
  "apps": [
    {
      "id": "htop",
      "name": "htop",
      "description": "See what is using the processor and the memory.",
      "category": "team",
      "check": "htop --version",
      "pkg": { "apt": "htop", "dnf": "htop", "apk": "htop", "brew": "htop" }
    }
  ],
  "commands": [
    {
      "id": "app-log",
      "pack": "team",
      "title": "Last lines of the app log",
      "description": "Shows the end of the log of one service.",
      "os": ["linux"],
      "requires": ["systemd"],
      "cmd": "journalctl -u {{service}} -n {{lines}} --no-pager",
      "placeholders": [
        { "name": "service", "label": "Service", "default": "store-app", "pattern": "^[A-Za-z0-9_.@-]+$" },
        { "name": "lines", "label": "How many lines", "default": "100", "pattern": "^[1-9][0-9]{0,4}$" }
      ],
      "needsRoot": false,
      "danger": "safe",
      "interactive": false
    }
  ]
}
```

An app names its package per package manager in `pkg`; a command has one `cmd`, or `variants` with a
text per system, and every `{{question}}` needs a `pattern` its answer must match. The built-in
[catalog](https://github.com/VRXT/ssh-config-manager/blob/main/catalog/catalog.json) has an example of
everything else. A file that does not pass the check is not used, and the settings page says why. Two
rules that are easy to trip over:

- A `pattern` must be quick to check, whatever is typed. Start it with `^`, give a long part a limit
  such as `{1,64}`, and do not repeat a group that itself holds a repeat or a choice: `^(a+)+$` is
  refused. A group whose rounds start or end with a character of their own is fine: `^\d+(\.\d+)*$`
- A `{{question}}` whose answer is typed as dots (see the names above) cannot have a `default`
- Names, titles and descriptions are plain text: an icon mark like `$(name)` is not allowed in them

A catalog file is a path on this computer (the file dialog browses this computer, also in a window
that is connected to a remote). A catalog at an address is read when you open the Market, one of its
lists (**Install an App…**, **Ready-Made Commands…**) or this part of the settings, not when you show
a host's scripts (**Show Scripts Here**, or its **Run Script…** list).

### AI Prompts

The third tab of the Market: 58 ready-made prompts for an AI assistant that runs on the server, in ten
groups: health check, network, performance and tuning, security review, logs and errors, Docker and
containers, web servers, databases, disk and backups, code and deploys. "Find out why the server is
slow", "Review the firewall rules", "What fills the disk", "Why does a container keep restarting".

- **Typed into a terminal, a prompt is plain text you can read**, never packed. By default it is the
  prompt itself, for an assistant that is already open in that terminal. **Settings → Scripts &
  Market → AI prompts are typed as** makes it `claude '…'` or `codex '…'` instead: one line that
  starts that assistant with the prompt
- **Run on…** starts the assistant named in that setting on the server and gives it the prompt; with
  plain text it starts **Claude Code**, or **Codex** when Claude Code is not there. The assistant has
  to be installed on the server: both are in the Market under **Apps → AI**. **Add to My Scripts**
  keeps an editable copy, **Copy Prompt** puts the words on the clipboard
- **Every prompt ends with the same rules**, added by the extension, so a catalog cannot leave them
  out: only read and report; do not change, install, update, restart, stop or delete anything; do
  not print passwords, keys or tokens; explain a fix and ask before doing it
- A prompt never runs as root and has no command of its own: a catalog can only give the words
- The assistant itself asks you before it runs a command that is more than reading
- **What it reads on the server is sent to the company that runs it** (Anthropic or OpenAI), and
  its use is billed to your account with them. The card of every prompt says so, and shows the
  prompt and the exact command that starts the assistant

### What runs, and when you are asked

- **You see the command first.** Before a script runs, a dialog shows the host, its system and the
  exact text. For a text too long for the dialog, **Show Full Script** opens all of it in the editor
  and asks again there; nothing runs until you choose, and the tab closes when you have. By default
  that is the first time a script
  runs on a host after the editor started, unless it is a script of your own that only reads; every
  time for installing or removing an app; and every time for a destructive script. **Settings →
  Scripts & Market** can make it every time, or never for your own scripts. "Never" leaves the
  Market as it is: a ready-made command is still shown the first time it runs on a host, an install or
  removal every time
- **Warnings in plain words** on Market entries that download and run a script, add a software
  source, change the firewall or could lock you out of SSH
- **Catalogs you added are marked "not checked"**, their entries can never take the place of built-in
  ones, and their commands are shown to you before every run, whatever the setting. A copy you saved
  with **Add to My Scripts** is shown before it is added, and again the first time it runs on a host,
  also when it is marked as read-only
- **Answers are part of the command.** What you answer to a `{{question}}` is put into the text that
  is sent, and that text can be seen in the list of running programs, on the server and on this
  computer, for as long as the session lasts. So do not use a question for a password you would not
  type on a command line: let the program on the server ask for it in the terminal instead
- **No password is ever collected, stored or passed on.** And nothing is run on a server when the
  editor starts or on a timer: only when you open a host's list, run something, or press Detect System
- A script runs through your own `ssh` program in a terminal you can see, on your computer, also from
  a window that is connected to a remote
- **A folder you open cannot change this.** When you are asked first (before a run, and before typing), what a click on a script does,
  the lookup of a server's system, catalog updates and the catalogs of your own are read from your own
  user settings only. The settings of a workspace or of a remote machine do not count for them

## Settings

Every option on one page: **⋯ → Settings** in the Hosts panel, or **SSH Manager: Open Settings**.

![The settings page](images/settings.png)

Most choices are saved inside the config file itself (the `#@ssh-manager` line), so they follow the
file to your other computers. A few belong to the computer and live in VS Code's settings:

| Setting | Default | |
|---|---|---|
| `sshManager.local.configFile` | `~/.ssh/config` | The SSH config file to manage |
| `sshManager.backup.keep` | `30` | How many backups to keep |
| `sshManager.local.syncMode` | `off` | `off`, `copy`, `link` or `include` (set it with the sync setup, not by hand) |
| `sshManager.local.syncFile` | | The shared file in your synced folder |
| `sshManager.startPage.open` | `emptyWindow` | When the home page opens by itself: `emptyWindow`, `always` or `never` |
| `sshManager.startPage.click` | `panel` | What a click on the home page does: `panel` (same as the Hosts panel), `newWindow`, `window` or `terminal` |
| `sshManager.startPage.density` | `comfortable` | `comfortable` or `compact` (one line per host) |
| `sshManager.startPage.quote` | `random` | The quote of the day on the home page: `off`, `random`, `developerExcuses` or `programmingExcuses`. Read once a day from the extension's repository on GitHub; the editor never contacts the two sites |
| `sshManager.startPage.banner` | `true` | The picture and totals at the top of the home page |
| `sshManager.startPage.recent` | `8` | How many recent hosts the home page shows: `0`, `4`, `8` or `12` |
| `sshManager.scripts.location` | `terminal` | Where the Scripts list sits: `terminal` (next to the terminal), `panel` (a tab of its own) or `sidebar` |
| `sshManager.scripts.run` | `script` | After a script ran: `script` (each script decides), `stay` (always stay connected) or `close` (always show the result and end) |
| `sshManager.scripts.click` | `paste` | A click on a script in the Scripts list: `paste` (type it into the terminal), `run`, `edit` or `none` |
| `sshManager.scripts.askBeforeTyping` | `true` | Ask before a script is typed into a terminal that was not opened to a host from here or whose session has ended, or typed packed into one line. Typing never presses Enter. `false`: typed at once, also into such a terminal |
| `sshManager.scripts.confirm` | `changes` | When the command is shown and you are asked before it runs: `changes`, `always` or `never` |
| `sshManager.scripts.rowButton` | `scripts` | Buttons on a host in the Hosts panel: `scripts` (the bolt and its menu), `both` (also Install an App…), `market` or `none` |
| `sshManager.scripts.recent` | `3` | How many recently run scripts a host shows first, under it and in its Run Script… list: `0`, `3`, `5` or `10` |
| `sshManager.scripts.detectSystem` | `auto` | Looking up what a server runs: `auto` (when needed), `ask` (only from Detect System) or `off` |
| `sshManager.market.assistant` | `text` | What an AI prompt is typed into a terminal as: `text` (the prompt itself), `claude` or `codex` (that assistant's command with the prompt). Run on… starts the assistant named here |
| `sshManager.market.updates` | `true` | Download updates of the Market catalog from the extension's GitHub repository |
| `sshManager.market.catalogs` | `[]` | Catalogs of your own: file paths or `https://` addresses |

`scripts.click`, `scripts.askBeforeTyping`, `scripts.confirm`, `scripts.detectSystem`, `market.updates`
and `market.catalogs` only count in your user settings: a workspace cannot set them. `scripts.location` and `market.catalogs` are
left out of Settings Sync, because they belong to this computer.

`sshManager.local.configFile`, `sshManager.local.syncMode` and `sshManager.local.syncFile` belong to this
computer. They count in every window, also one connected to a server (Remote-SSH, WSL, a container, a
tunnel), cannot be set by a workspace or a remote machine, and are left out of Settings Sync.

- They are one set for all profiles. To try the extension with another config file, start VS Code
  with a user-data folder of its own (`code --user-data-dir <folder>`); a second profile would change
  the file for your other windows too
- The older names `sshManager.configFile`, `sshManager.sync.mode` and `sshManager.sync.file` were kept
  per profile. The first profile you open after the update gives its values to the new names. A
  profile that had other values (or none, which is `~/.ssh/config` without sync) is not moved by
  itself: its windows go on with what they had and ask you, **Keep Using It** (for every profile
  from then on) or **Use What the Settings Say**. Until you answer, such a window moves, merges and
  syncs nothing by itself. After that the old names are not read in that profile any more; a change
  to them does nothing
- If you had set the old names from a window connected to a server, 0.8.3 stored them on that
  server. They are not used from there any more. A window connected to that server tells you once
  and offers **Use Them on This Computer**. (VS Code 1.97 or newer; an older VS Code cannot tell the
  server's values from this computer's, so there a connected window uses what it finds and leaves
  the copy to a window that is not connected)
- With Settings Sync on and the extension installed only in a profile of your own, install it in the
  default profile too, or add the three names to `settingsSync.ignoredSettings`, before you open the
  updated extension. Otherwise VS Code does not know that they are to be left out, and the paths
  travel to your other computers
- Going back to 0.8.3: that version reads the old names, which still hold what they held on the day
  of the update, and it does not know the new names, so Settings Sync would upload them. Check the
  old settings, and pause Settings Sync or remove the three new lines first
- A window connected to a server that suddenly does not find these settings keeps the config file it
  was using and asks you what to do. Until you answer, it moves, merges and syncs nothing by itself.
  **Use What the Settings Say** goes for every window of this computer; scripts are not brought to
  the other place without a question after that. A window that starts after one of the three lines
  was taken out of `settings.json` while VS Code was closed does the same, connected or not: it
  cannot tell that from a setting VS Code has not passed on to it. (It first has VS Code read the
  settings again, by taking the name `sshManager.local.readAgain` out of them. That name never has
  a value, so nothing changes in the file)
- These questions, and the one about scripts in another place, are messages that VS Code takes off
  the screen after a few seconds; they are under the bell then. While one has no answer, the status
  bar shows **SCM: needs an answer**. A click on it, or **SSH Manager: Show Open Questions**, shows
  the question again. The sign goes when the question is answered or there is nothing left to ask

**Copy both ways** remembers what the config file and the shared file both held after the last sync,
for that pair of files. When another config file is chosen while sync is on, the two files are
compared afresh: if they differ you are asked which one to keep, and nothing is copied before.
Whenever the shared file is written over, what it held is saved as a backup first.

## Keyboard shortcuts

The same shortcuts work on **Windows, Linux and macOS**: `Ctrl` on Windows and Linux, `⌘` on a Mac.
Click the Hosts list once, then:

| Windows / Linux | macOS | Action |
|---|---|---|
| `Ctrl+Alt+S` | `⌘⌥S` | Connect to a host **from anywhere** |
| `Enter` | `↩` | Connect to the selected host |
| `Ctrl+Enter` | `⌘↩` | Open in a new window (Remote-SSH) |
| `Alt+Enter` | `⌥↩` | Connect in a terminal |
| `Shift+Enter` | `⇧↩` | Run a script on the selected host |
| `Ctrl+C` | `⌘C` | Copy the ssh command |
| `Ctrl+N` | `⌘N` | New host |
| `Ctrl+Shift+N` | `⌘⇧N` | New folder |
| `F2` | `F2` | Edit the selected host / rename the selected folder |
| `Ctrl+Shift+D` | `⌘⇧D` | Duplicate the selected host |
| `Ctrl+D` | `⌘D` | Add to / remove from favorites |
| `Alt+↑` `Alt+↓` | `⌥↑` `⌥↓` | Move up / down |
| `Del` | `⌘⌫` | Delete the selected host or (empty) folder |
| `Ctrl+F` | `⌘F` | Search hosts |
| `Ctrl+,` | `⌘,` | Open settings |

They are also shown next to each action in the right-click menu, and listed in **Settings → Shortcuts**,
where **Customize in VS Code…** lets you change them.

The menus and the settings page show the keys for the system you are on. The two pictures below were
taken on a Mac; on Windows and Linux the same places show `Ctrl`, `Alt` and `Del`.

<p>
  <img src="images/context-menu.png" width="49%" alt="Right-click menu of a host, with the shortcuts">
  <img src="images/shortcuts.png" width="49%" alt="Shortcuts in the settings page">
</p>

## The comment format

```sshconfig
#@ssh-manager sort=name click=terminal

#@group "My Project" icon=cloud color=blue
#@section Hetzner

#@host icon=database color=green tags=prod,db fav=1 note="Main DB, internal 10.0.0.2"
Host HOST-db01
    HostName 203.0.113.10
    User root
```

| Line | Meaning |
|---|---|
| `#@ssh-manager k=v …` | Settings: `sort` (`file`/`name`), `click` (`none`/`terminal`/`window`/`newWindow`/`edit`), `favorites` (`on`/`off`), `autoicon` (`on`/`off`), `remote-picker` (`on`/`off`), `remote-subfolders` (`dashes`/`arrow`/`off`), `remote-favorites` (`on`/`off`) |
| `#@group NAME [icon= color=]` | Starts a folder; runs until the next folder. Quote names with spaces. |
| `#@section NAME [icon= color=]` | Starts a subfolder inside the current folder |
| `#@host k=v …` | Must sit directly above a `Host` line: `icon`, `color`, `tags`, `note`, `fav`, `provider`, `folder` (the remote folder), `os` and `ospin` (see below) |

`os=` is what the server runs, written by **Detect System** (or by the first script you run there):
`os=<system>:<version>:<package manager>`, optionally followed by `:<processor>:<service manager>:<shell>`,
for example `os=ubuntu:24.04:apt:x64:systemd:bash` or `os=alpine:3.20:apk`. `ospin=1` marks a value you
chose yourself with **Set System…**; it is then never replaced by a lookup without asking. Remove both
to have the system looked up again.

### Disabled hosts and folders

**Enable / Disable** on a host or a folder comments its lines out behind `#@off `, so neither `ssh`
nor the Remote-SSH list sees them, while the panel still lists them (greyed, "disabled"):

```sshconfig
#@off Host HOST-old
#@off     HostName 203.0.113.99
```

Enabling strips the prefix again and restores the lines exactly.

### What the Remote-SSH formatting writes

Remote-SSH lists `Host` names one per row, so the structure is written as extra `Host` lines whose
names start with an invisible character (the panel never shows them as hosts):

- a blank row above each folder (`Host <invisible name>`)
- a `-----------NAME-----------` heading for each folder made in the panel, and a `--- NAME ---`
  heading for each subfolder
- with favorites on top: a generated `#@favorites-begin … #@favorites-end` block holding
  `Host ★name` copies of your starred hosts. It is rebuilt after every change; do not edit it by hand.

When you open the config in the editor, VS Code's highlighting of invisible characters is switched off
for SSH config files so these rows are not boxed in yellow.

### Hand-written layouts are understood as they are

No conversion needed. These are read as folders / subfolders:

```sshconfig
# ======================================================================
# PROJECT 1 - APEX                     <- banner = folder
# ======================================================================
# --- HETZNER HOSTS ---                <- subfolder
Host -----------APEX-----------        <- separator host = folder name (hidden from the host list)
    HostName 0.0.0.0
```

A banner followed by a separator host is one folder, named after the separator. Giving such a folder
a color or icon adds one `#@group` line above it; nothing else is rewritten.

## Develop

```bash
npm install
npm test          # all tests; add a path to also check a real config: node test/parser.test.js ~/.ssh/config
npm run package   # builds the .vsix
```

Press `F5` in VS Code to run it in an Extension Development Host.

Issues and pull requests are welcome at
[github.com/VRXT/ssh-config-manager](https://github.com/VRXT/ssh-config-manager/issues).

## License

[MIT](LICENSE) © Mushari Alshqar (VRXT)

The host icons with a status dot and the icons of the Market's commands and apps are drawn from the
shapes of [Codicons](https://github.com/microsoft/vscode-codicons) © Microsoft Corporation, licensed
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

The app logos in the Market come from [Simple Icons](https://simpleicons.org) (CC0 1.0), and four of
them (btop, CrowdSec, jq, zoxide) from repositories of the projects or of their makers, under the
Apache 2.0, MIT and CC BY 3.0 licences. All files are unchanged. They are trademarks of their owners and are used only to
identify the software an entry installs. The full list, with the source and the licence of every
file, is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
