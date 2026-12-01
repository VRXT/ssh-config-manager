# Screenshots for the website

Every picture here is the real extension, version 0.9.0, running in a separate copy of VS Code with a
made-up config: "Acme Store", "Side Projects" and "Home Lab", with addresses from 203.0.113.x,
198.51.100.x and 192.168.x. No real host, address, user or key is in any of them. The terminal in the
recordings is a stand-in for `ssh` that connects to nothing and runs nothing; its output is canned. The pointer
in `quick-connect` and in the recordings is drawn in: the real one is not part of what a window draws.

## The files

Each shot exists twice, `-dark` and `-light` (Dark Modern and Light Modern). The page shows the one
for the visitor's system.

| Name | What it shows | Kind |
|---|---|---|
| `overview` | The first picture: the Hosts panel next to the config file, then a click on SSH in the status bar and the list it opens | recording |
| `hosts-panel` | The Hosts panel: search, tags, favorites, folders | still |
| `quick-connect` | The list of hosts that a click on SSH in the status bar opens | still |
| `status` | The up and down dots on hosts and folders | still |
| `edit-host` | The form that edits a host | still |
| `scripts-page` | The Scripts page with a script that has a text per system | still |
| `market-apps` | The Market, Apps tab, aimed at a demo host | still |
| `market-card` | The Market with an app's card open | still |
| `market-prompt` | The Market, AI Prompts tab, with a prompt's card open | still |
| `home-search` | SCM Home: typing narrows the hosts to one | recording |
| `scripts-list` | A click in the Scripts list types a script into the terminal | recording |
| `script-folders` | Dragging a script onto a folder | recording |

Stills are `.webp`. A recording is an `.mp4` (no sound) plus a `.webp` still of the same name, which is
what shows while the video loads and for visitors without JavaScript.

## Replacing one

Save the new file under the same name and the page picks it up: no HTML to change. Keep the size and
shape close to the old one, or update the `width` and `height` of its `<img>` in `index.html`.

Full-window stills were taken at 1600 × 1000 points and saved at 2400 × 1500 pixels.
