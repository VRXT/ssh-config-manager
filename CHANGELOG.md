# Changelog

## Unreleased

**Fixed**

- **An AI prompt saved with "Add to My Scripts" was still typed packed in base64**, whatever
  **AI prompts are typed as** said. A saved prompt is now typed like one from the Market: the
  prompt itself as plain text, or `claude '…'` or `codex '…'`. A saved prompt whose text you
  changed is your own script, and is typed like any other

## 0.9.3

**Changed**

- **An AI prompt is typed as plain text you can read**, never packed. By default it is the prompt
  itself, for an assistant that is already open in that terminal. **Settings → Scripts & Market →
  AI prompts are typed as** (`sshManager.market.assistant`) makes it `claude '…'` or `codex '…'`
  instead: one line that starts that assistant with the prompt. **Run on…** starts the assistant
  named there; with plain text it starts Claude Code, or Codex when Claude Code is not there
- **A script of a few plain commands, one a line, is typed as one line** with `;` between them
  (`cd /srv/store; git pull --ff-only`), not packed. `;` and not `&&`: each command runs whatever
  the one before it came to, as it does in the script. A script with a block over several lines, a
  here-document or a comment is still packed
- **What a packed line is, said plainly**: a script that cannot be typed as plain text goes into
  the terminal as one line of base64, which every shell hands on unchanged. A note says so where it
  matters: on the cards of the Market, in the question before typing, in the settings and in the
  setup, and once after such a line was typed, with **Show Its Text** one click away. It is the same
  text, nothing is added or hidden, and nothing runs until you press Enter

**Fixed**

- **Market**, after a check of every package name against the real repositories of Ubuntu, Debian,
  Fedora, Rocky Linux, Alpine and openSUSE, and a read of every entry:
  - Valkey on Debian and Ubuntu installs `valkey-server`, the package that is really there, so
    removing it removes it
  - Lynis is no longer offered on Alpine, which has no package for it
  - HTTPie on RHEL and its rebuilds switches on EPEL first, where its package is; whois no longer
    does, since its package is in the system's own list; Ansible there is the full `ansible`
  - **Open a shell in a container** is marked as something that can change things, so its command
    is shown first
  - **Check if Installed** for GNU Screen no longer says "Not installed" when it is installed
  - HAProxy on FreeBSD is not started without the configuration file it needs, and a note says
    what to do
  - MariaDB warns that it may open a port; tcpdump no longer says it changes the network setup
  - Notes that were missing: what **Reset web folder permissions** does to programs and keys,
    where the wheel group does not grant sudo, PostgreSQL's programs with Homebrew, what the Codex
    install script changes, and that the prompt **Look for exposed secrets** makes the assistant
    read the files it checks

## 0.9.2

**Fixed**

- **An AI prompt, or any script that starts Claude Code or Codex, ended at once on a Mac** with
  "EINVAL: invalid argument, kqueue", when it was run or typed packed into one line. Such a program
  now gets the terminal itself for its keyboard. The same goes for a program started later in the
  shell that stays open after a script

## 0.9.1

0.9.0 was never published: its release stopped at a test that failed on the build machine. This is
the first version with everything listed under 0.9.0 below.

**Fixed**

- **Server status by web address**: the certificate of an `https` address is checked again. A
  server whose certificate this computer does not trust (self-signed, expired, made out to another
  name) still counts as up, since it answered, and the host's tooltip says so
- Two tests ran a script that looked for systemd on the computer the tests run on, and on a
  computer that has it they reached the real one. They keep to their own folder now

## 0.9.0

**New**

- **Scripts**: save the commands you run on your servers and run them on a host with one click. Press
  the new bolt on a host's row and choose **Show Scripts Here**: your favorite scripts, the ones you
  ran last and all of them by folder appear as rows under the host, and a click runs one. The same
  menu opens the Market for that host. A terminal opens to the host and runs the script.
  **SSH Manager: Run Script…**, or Shift+Enter on a selected host, offers the same as a list; with
  several hosts selected the script runs on each
- A **Scripts page** to write and organize them (**SSH Manager: Open Scripts Page**): folders, tags
  and favorites, a different text per system, **Needs root** (through sudo or doas, which ask you
  for the password themselves), and `{{questions}}` that are asked when the script runs. Each script
  either **stays connected** afterwards or **shows its result and ends the session**
- A **Scripts list beside your terminal**: a click types a script into the terminal you are in,
  without pressing Enter (a script that has to be packed into one line shows its text first). The
  questions before typing have a **Don't Ask Again** button: it types the script and switches them
  off, so a click then puts the script into the active terminal at once and you press Enter
  yourself. **Settings → Scripts & Market → Ask before typing**
  (`sshManager.scripts.askBeforeTyping`) switches them back on; running a script asks as before. In
  a **Remote-SSH window** the shells you open there count as terminals of the host the window is
  connected to, once a folder or a file of that host is open in the window; a task, a debug session
  or a terminal on your own computer is asked about. It sits next to the terminal: it is put there
  once, the first time you open the list, connect to a host in a terminal, or run a script, and a
  message says so. It can also sit in a tab of its own in the bottom panel or in the SSH side bar
  (**Move Scripts Panel…**). Next to the terminal, the terminal's own buttons for a new terminal and
  for splitting show only while the pointer or the cursor is in the terminal; the Terminal menu and
  the keyboard shortcuts always work. Moving the list uses a command that other editors built on VS
  Code may not have: there the list stays in its own tab, and you can drag it
- A script with a text of its own for Linux, macOS or another system is typed into a terminal of
  this computer as plain text, the one for this computer: `ifconfig`, not a packed line. That is
  done when the terminal's own shell stands at its prompt (macOS, Linux and the BSDs). With
  something else in front (an ssh you typed yourself, tmux, a container) the terminal's system is
  not known, and the packed line that finds it out is typed as before; so it is for a script with a
  text for one package manager or for systemd
- **The right commands for each server**: the extension looks up what a server runs (Ubuntu, Alpine,
  macOS, Windows, …, and its package manager) the first time that matters, with one login in the
  background that only reads and never asks for a password. Right-click a host → **Detect System** or
  **Set System…** to do it yourself. The system is shown in the host's tooltip and on the home page.
  When you point a host at another server, the system that was looked up before is no longer used
- **Market**: 80 apps to install (Docker, nginx, PostgreSQL, Node.js, Tailscale, …) and over 100
  ready-made commands for disks, services, logs, Docker, Git and more, each in the form the server's
  system needs. **Install on…**, **Check if Installed**, **Uninstall…**, or **Add to My Scripts** to
  keep an editable copy. Among the apps are the AI assistants **Claude Code** and **Codex**
- **AI Prompts** in the Market, a tab of their own: 58 ready-made prompts for an AI assistant on the
  server, in ten groups (health check, network, performance and tuning, security review, logs,
  Docker, web servers, databases, disk and backups, code and deploys). **Run on…** starts Claude
  Code on the server, or Codex when Claude Code is not there, and gives it the prompt; **Add to My
  Scripts** and **Copy Prompt** are there too. Every prompt ends with the same rules, which a
  catalog cannot leave out: only read and report, change nothing, print no passwords or keys, and
  ask before any fix. The assistant itself asks before it runs a command that is more than
  reading. What it reads on the server is sent to Anthropic or OpenAI, and the card of every prompt
  says so
- **What's New**: the first time the editor starts after this update, a short tour opens by itself,
  once: only the steps that are new (Scripts, Market, AI Prompts, script folders), each with a
  button to try it. It is **SSH Manager: What's New** afterwards, also in the ⋯ menu of the Hosts
  panel and under Settings → Setup & help. Someone who installs the extension for the first time
  gets the setup wizard instead, which now has the steps **AI Prompts** and **Script folders** too
- **Home page**: a checkbox under the numbers, **Open this page when a window has no folder or
  connection open**. It is the setting "When it opens" in one click: ticked, the page opens by
  itself in an empty window; not ticked, only when you ask for it. A choice of "every window" made
  in the settings stays as it is
- **Home page**: a **quote of the day** under the banner, a line from Developer Excuses or
  Programming Excuses. **Settings → Home page → Quote of the day** (`sshManager.startPage.quote`)
  picks one of the two, a random one of them, or switches it off. Your editor never contacts the
  two sites: the extension's repository on GitHub collects one line from each twice a day, and the
  page reads that one small file from GitHub, over https, at most once a day. Switched off, nothing
  is asked for. Until that file was read for the first time, and on a day it cannot be read, the
  page shows one of a few lines of the extension's own
- **Send Feedback…** (Command Palette, the ⋯ menu of the Hosts panel, and Settings → Setup & help):
  opens a new issue on GitHub in your browser, to report a problem or suggest an idea. Only the
  versions of the extension and the editor and the kind of system are filled in
- **Folders for your scripts** can be inside other folders, up to four levels: write `Network/DNS`
  in a script's Folder box, or make the folders in the Scripts list. The list has a **New Folder**
  button, and a folder's right-click menu has **New Subfolder…**, **Rename Folder…**, **Set Folder
  Color…** and **Delete Folder…**. A folder can be empty, and can have one of eight colors: the
  color shows on its icon in the list and as a dot in the Scripts page. Drag scripts (several at
  once) onto a folder to move them, or onto the empty part of the list to take them out; drag a
  folder onto another folder to put it inside. Renaming or moving a folder takes its folders and
  scripts along. Deleting a folder never deletes a script: it asks first, and the scripts move to
  the folder it was in. The number next to a folder counts the scripts in its subfolders too.
  Folders and their colors are kept in the scripts file and sync like scripts do, and **Export
  Scripts…** and **Import Scripts…** carry them too. Deleting the last script of a folder leaves the
  folder. A folder name you already had with a `/` in it now reads as two levels
- The line "Open a terminal to a host, or pick one when you run a script" above the Scripts list
  is gone
- **Pictures in the Market**: every app has a picture. 39 of the 80 apps show a logo: 35 from the
  free Simple Icons set and 4 that are the project's own, taken from a repository of the project or
  of its maker under the open licence there. The other 41 show an outline icon that says what the
  tool does. An app of a catalog you added never shows a logo. Every ready-made command has an icon
  of its own. The Scripts page and the Market have their own illustration
- The command is **shown before it runs**: the first time on a host, every time for installing or
  removing an app, and every time for a destructive one. You can switch that off for your own
  scripts, not for the Market. Entries that download a script, add a software source, change the
  firewall or could lock you out of SSH say so in plain words
- The Market catalog **updates itself**: one small file from the extension's GitHub repository, at
  most once a day, when you open the Market or a host's list of apps. It can be switched off, and you
  can add **catalogs of your own** (a file or an https address); their entries are marked as not
  checked and are shown before every run, and a copy you save from one is shown again before its
  first run on a host. Showing a host's scripts (**Show Scripts Here**, or its **Run Script…** list)
  never fetches a catalog
- The **setup wizard** has four new steps. **Scripts** and **Market**: where the Scripts list sits
  (three pictures to choose from), which buttons a host shows, and whether the catalog updates
  itself. **AI Prompts**: what a prompt does, what it may not do, and where to install an
  assistant. **Script folders**: folders inside folders, colors, and drag and drop. Its last step
  has a **Send Feedback…** button
- **Settings → Scripts & Market** for all of it, also as `sshManager.scripts.*` and
  `sshManager.market.*` settings. The ones that decide when you are asked first, what a click does,
  whether a server's system is looked up, and where catalogs come from are read from your user
  settings only: a folder you open cannot change them
- Your scripts are kept in `ssh-config-scripts.json` next to the SSH config, so they follow the
  config to your other computers when sync is set up; a change made in another window or on another
  computer is picked up by itself. When the config moves to a place that has scripts of its own, you
  are asked before the two lists are merged, and you are asked before scripts are brought over when
  the window did not see the place change. **Export Scripts…** and **Import Scripts…** move them by
  hand
- The pages are now named **SCM …**: SCM Home, SCM Scripts, SCM Market, SCM Setup and SCM Settings,
  and the tab of a host's edit form starts with **SCM:**. The tab of the Scripts list in the bottom
  panel is SCM Scripts too. SCM is short for SSH Config Manager. Before, the tabs were named SSH
  Home, SSH Manager Setup, SSH Manager Settings and "SSH: name". The commands keep their names: they
  are still found under **SSH Manager:** in the Command Palette
- Home page and quick picker: a **Run Script…** button on every host. On the home page the small
  buttons of a host can now be reached with Tab, and Shift+Enter opens its scripts
- The Market starts with one band in the dark blue of its picture: the picture first, then the title
  and what the page is for. The band is there at every width of the page and looks the same in a
  dark and a light theme. On a narrow page **My Scripts** stands under the band
- Notes and warnings on every page (settings, setup, home page, Scripts page, Market and the
  connection test) are tinted in their color over the whole box, in place of the stripe on their
  left edge, as a colored host on the home page is. In a high-contrast theme the border of the box
  has that color. A long address in a note folds inside its box
- Light high-contrast theme: a piece of code inside a text, such as `~/.ssh` in the note about keys,
  was white on a light background and could not be read. It has the color of the text now

**Fixed**

- In a window connected to a server (Remote-SSH, WSL, a container, a tunnel) the extension now uses
  the same config file and sync setup as in every other window of this computer. Before, such a
  window could fall back to `~/.ssh/config`, also in the middle of a session
- The three settings that belong to the computer have new names: `sshManager.local.configFile`,
  `sshManager.local.syncMode` and `sshManager.local.syncFile`. Your values are copied by themselves;
  the old settings are left where they are and are not read after that
- They are one set for all profiles now (the old ones were kept per profile). The first profile you
  open after the update gives its values to the new names. A profile that had other values, or
  none, is not moved by itself: its windows go on with what they had and ask, **Keep Using It**
  (for every profile from then on) or **Use What the Settings Say**. Until you answer, such a
  window moves, merges and syncs nothing by itself
- VS Code does not always pass a setting that one window writes on to a window that starts in the
  same moment. Such a window does not take "not set" for an answer: it uses what the other window
  wrote, moves, merges and syncs nothing by itself meanwhile, and has VS Code read the settings
  again after a few seconds. If you took one of the three lines out of `settings.json` by hand
  while VS Code was closed, the next window therefore keeps the value and asks, **Keep Using It**
  or **Use What the Settings Say**. A line you take out while a window that is not connected to a
  server is open counts there at once. In such a window a line you change instead of taking it
  out (to another value, to `"off"`, to nothing) counts at once too, also when VS Code was closed
- **Settings Sync, when the extension is installed only in a profile of your own:** install it in
  the default profile too, or add the three new names to `settingsSync.ignoredSettings`, before you
  open the updated extension. Otherwise VS Code uploads the paths to your other computers
- If you chose the config file or set up sync from a connected window, that choice was stored on
  the server. It is not used from there any more: a window connected to that server tells you once
  and offers **Use Them on This Computer** (VS Code 1.97 or newer). Setting up **Include the shared
  file** again leaves the shared file as it is
- **Copy both ways** no longer copies over the shared file when another config file was chosen
  while sync is on: the two files are compared afresh, and you are asked when they differ. After
  the update this can be one question, if your config and the shared file differ at that moment.
  What the shared file held is saved as a backup whenever it is written over
- The backups that sync saves follow **How many backups to keep**. Two of them kept 30 whatever the
  setting said
- **Turn Off Sync** saves the settings first. When they cannot be saved, nothing on disk is changed
  and sync stays on; before, "Sync is off" was shown all the same, and a second try could put every
  host into `~/.ssh/config` twice
- Going back to 0.8.3: that version reads the old settings, which still hold what they held on the
  day of the update, and Settings Sync would upload the new ones, which it does not know. Check the
  old settings and pause Settings Sync first
- Changing these settings from a connected window now saves them on this computer. A file picked on
  the server is refused, with a message
- A connected window that suddenly does not find these settings keeps the config file it was using
  and asks. Until you answer, it moves, merges and syncs nothing by itself, and deletes no old backup
- While one of these questions, or the one about scripts in another place, has no answer, the status
  bar shows **SCM: needs an answer**: a click there (or **SSH Manager: Show Open Questions**) shows
  it again after VS Code took the message off the screen. The sign goes when the question is
  answered, in this window or another one, or when there is nothing left to ask
- Setting up sync saves its settings in one step, before the link or the Include line is made, and
  takes them back when that fails

## 0.8.3

For a config file in OneDrive, iCloud Drive, Dropbox or another synced folder:

- "Cannot read … EINTR: interrupted system call" no longer appears when the sync app is busy with
  the file for a moment: the read is tried again by itself
- If the file still cannot be read, your hosts stay on screen instead of the list going empty, and
  the extension keeps trying until the file is back
- The message now says in plain words what is wrong and what to do (the sync app is not running, the
  file is not downloaded, the editor has no permission, …), with **Try Again** and **Show Details**
- New: **SSH Manager: Show Log** (also under **⋯** in the Hosts panel) shows what went wrong, with the
  real location of a linked file and the system's own message, ready to copy into a bug report

## 0.8.2

- Home page: a host with a color of its own is now tinted in that color, in place of the stripe on its left edge

## 0.8.1

Fixes for the home page:

- Pressing Enter on the freshly opened page no longer connects to the first favorite. Enter in the
  search box connects only after you searched for something
- A folder you just folded or unfolded could spring back when a status check finished at the same moment
- Opening a file from outside (double-clicking it, `code notes.txt`) no longer gets the home page on
  top of it. The page opens by itself only in a window with no folder and no file
- Changelog tidied: notes about how releases are made are no longer listed here

## 0.8.0

**New**

- **SSH Home**: a home page with every host one click away. Favorites and the hosts you connected to
  last come first (with how long ago), then each folder with its subfolders, and the up / down dot on
  every host. The search box has the focus: type a name, address, tag, folder or provider and press
  Enter. Point at a host for the other ways to connect, a star to make it a favorite and a pencil to
  edit it. Click **up** or **down** in the banner to see only those hosts, and a folder's name to fold
  it away. Arrow keys move between hosts, Ctrl/Cmd+Enter opens a terminal, `/` goes back to the search
- The home page **opens by itself when the editor starts** in a window with no folder open. Open it
  any time with **SSH Manager: Home** or from the Hosts panel's **⋯** menu
- **Settings → Home page**: when it opens, what a click does, a compact size with one line per host,
  the banner on or off, how many recent hosts to show, and a button to forget them. Also as
  `sshManager.startPage.*` settings. The setup wizard has a step for it
- New illustrations for the home page

**Lighter**

- The download is about a third smaller: the illustrations are saved smaller with no visible
  difference, and a picture no screen used is gone
- A status check recolors the dots on the home page in place instead of drawing the list again, and
  the page uses no memory while its tab is in the background

## 0.7.1

- **Quick connect** list: the big emoji dots are gone. Each row keeps its place in the folder tree and
  shows the host's or folder's icon in its own color, with the same small status dot as the Hosts
  panel (drawn with the extension's own color icon font). Folders also count the hosts that are down

## 0.7.0

- **Server status**: a small animated dot on every host's icon shows whether the server is up (green,
  pulsing) or down (red, blinking). Folders get a dot too (green, red, or yellow for a mix), and
  folders count the hosts that are down. Check by SSH port (default, no login), ping, or a web
  address; set it for all hosts in **Settings → Server status** or per host with **Set Status
  Check…**. **Refresh** checks again, and checks repeat every 5 minutes while the panel is visible.
  Turn it off with `sshManager.health.check: off`
- **Test Connection…** on any host: a checklist of the steps `ssh` takes (config, name lookup, port,
  key file, agent, server identity, login) that shows which one fails, why, and the fix next to it:
  make the key private, set up a key, add it to the agent, use only this key, forget a changed
  server key, or edit the host. **Copy Report** gives the result as text, without keys or passwords

## 0.6.2

- **Works in Cursor, VSCodium and other VS Code builds.** Opening a host in a window no longer
  requires Microsoft's Remote - SSH: Cursor's own SSH extension and Open Remote - SSH are used when
  they are the one installed. If none is, the message names the right one for the editor you are in
- The release workflow can also publish to **Open VSX**, the extension store of those editors

## 0.6.1

- README: working Marketplace badges, and the Windows / Linux shortcuts listed first

## 0.6.0

**New**

- **Setup wizard** on first run: folders, the Remote-SSH list, backups, sync, keys and shortcuts, one
  screen at a time, with Back / Continue. Run it again any time from **⋯ → Setup Wizard**
- **Settings page** (**⋯ → Settings**): every option on one page with switches, option cards and a live
  preview of the Remote-SSH list. It replaces the old pick-list settings
- **Get Started guide** on VS Code's own Welcome page, with the same steps as a checklist
- **Sync between computers** through a file in Dropbox, iCloud Drive or OneDrive, three ways to choose
  from: copy both ways (recommended), link to the shared file, or include the shared file. SSH keys are
  never synced, and the setup says so
- **Backups next to the config file** (`ssh-config-backups/`), with **Restore from Backup…**,
  **Back Up Now**, compare before restoring, and a setting for how many to keep (default 30).
  Older backups from VS Code's own storage are still listed
- **Check SSH Keys on This Computer**: lists the hosts whose key file is not here; they also carry a ⚠
  in the panel
- **Keyboard shortcuts** for the Hosts panel: Enter to connect, F2 to edit or rename, new host / folder,
  favorite, duplicate, delete, search, settings. They show next to each action in the right-click menu
- New illustrations for the wizard, the settings page and the README

**Changed**

- **Folders everywhere**: groups and sub-groups are now called folders and subfolders in every menu,
  form and message, and look alike. The file format is unchanged (`#@group`, `#@section`)
- **The Remote-SSH list is formatted by default.** Folders made in the panel now get a heading and a
  blank row in VS Code's own "Connect to Host" list (before, only hand-written `Host -----NAME-----`
  separators did, so a new user's list stayed one flat list). It switches on with your first change
  once you have folders, tells you, and can be turned off in **Settings → Remote-SSH list**
- Commands run from the keyboard or the Command Palette act on the selected host or folder
- `sshManager.configFile` is now a per-computer setting, so Settings Sync no longer carries one
  computer's path to another
- When the config is open in the editor, the invisible characters of the formatting rows are no
  longer boxed in yellow

**Fixed**

- **Format Remote-SSH Host List…** could report "on" while nothing was written yet

## 0.5.2

- Fix: a new sub-folder did not show until it had hosts, so it looked like it was not created and got
  added twice. Sub-folders made with Add Sub-group now always show, and duplicate names are refused
- **Remote folder** per host (`folder=` on the `#@host` line, set in the form or with *Set Remote Folder…*):
  Open in Window goes straight into that folder on the server, and Connect in Terminal starts there

## 0.5.1

- Host and group colors show in the Connect picker as a colored dot (VS Code cannot color icons there)

## 0.5.0

- **Search panel** above the host list: filters as you type and matches every option (IdentityFile,
  ProxyJump, Port, …), notes, tags, groups and providers
- **Filter chips** for tags, providers and groups (any of the picks in a row, all rows together)
- Folders open automatically while searching
- **Set Up SSH Key…** on a host: generate a new ed25519 key or pick an existing one, add it as
  `IdentityFile`, and copy it to the server's `authorized_keys` in a terminal
- The **SSH** status-bar button is created first at startup with a fixed id, so it always shows,
  and can be hidden from the status bar's right-click menu

## 0.4.1 — first public release

- Side-bar tree of hosts by group and sub-group, with icons, colors, tags, notes and favorites
- Add / edit hosts in a form; duplicate, move, reorder (drag & drop or Alt+↑/↓), delete
- Connect in a terminal, or in this / a new window through Remote-SSH
- Quick connect picker (`Cmd+Alt+S` / `Ctrl+Alt+S`) and a status-bar button
- Enable / disable hosts and whole groups without deleting them (`#@off`)
- Provider detection (LAN, Tailscale, AWS, Hetzner, DigitalOcean, …)
- Remote-SSH picker extras: favorites block and spacer rows between projects
- Hand-written layouts (banners, `Host -----NAME-----` separators) read as groups as they are
- Hosts from `Include`d files listed read-only
- A timestamped backup (last 20) before every write
