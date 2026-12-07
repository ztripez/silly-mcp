# SillyTavern Admin Toolbox

Admin Toolbox is a third-party UI extension for managing characters, World Info,
Quick Replies, and Regex in the signed-in SillyTavern profile. It uses SillyTavern’s
own session and persistence APIs. SillyTavern 1.19.1 is the minimum tested
version.

For programmatic access, the [companion MCP server plugin](#mcp-server)
provides Streamable HTTP at `/api/plugins/silly-mcp/mcp` on your SillyTavern URL.

## Install

On the SillyTavern host, run the installer as the account that runs SillyTavern.

```sh
git clone https://github.com/ztripez/silly-mcp.git
cd silly-mcp
node install.mjs /path/to/SillyTavern
```

The installer copies the toolbox and server plugin, installs the plugin's
npm dependencies, and enables server plugins. Restart SillyTavern, then open
**Extensions → Open Admin Toolbox**. For a server-only install, add
`--server-only`.
If you previously installed the browser extension from Git, the installer
also upgrades that copy and saves the previous installation.

If SillyTavern uses a custom `--configPath` or `--dataRoot`, pass the matching
`--config` or `--data-root` to the installer. To select a user besides
`default-user`, pass `--profile <handle>`.

For Docker, run the installer inside the SillyTavern container so it uses
the mounted config, plugin, and data directories. From the project checkout
on the Docker host, replace the container, user, or application path below
if they differ in your setup.

```sh
git archive HEAD | docker exec --user node -i sillytavern sh -c '
    set -e
    install_dir=$(mktemp -d)
    trap "rm -rf -- \"\$install_dir\"" EXIT
    tar -xf - -C "$install_dir"
    node "$install_dir/install.mjs" /home/node/app
'
docker restart sillytavern
```

For the browser tools alone, **Extensions → Install extension** accepts
`https://github.com/ztripez/silly-mcp.git`. The toolbox’s **MCP** tab shows
the endpoint URL once the server plugin is loaded.

## Use

- **Characters.** Search card names and tags, edit descriptions and greetings,
  change the primary and additional lorebooks, and follow lore links.
  Import or export PNG and JSON cards. Imports create new cards and preserve
  existing copies. Select cards with the checkboxes to apply an existing
  SillyTavern tag.
- **World Info.** Open a book to search and edit its entries. Choose **Index all
  lore for search** to search keywords and content across every book. A book
  shows character, persona, global, and active-chat references where available.
  Use the entry checkboxes to enable or disable several entries in one save.
  Book replacement and entry deletion offer a JSON backup in the review dialog.
  Restore the backup by importing it under its original book name. **Review
  lorebook rename** shows links to check and opens SillyTavern’s native editor
  for the rename. **Preview activation** tests sample text with the active
  chat’s settings using the native World Info dry run.
- **Scripts.** Create, import, and export Quick Reply sets, edit replies and
  automatic triggers, and inspect matching lore automation IDs. Edit global,
  character, and active-chat assignments from a set. Imported sets use
  native version 2 JSON and start with automatic triggers and automation IDs
  cleared. Enable the built-in Quick Replies extension to use this tab.
  **Run saved script** confirms the active chat before running the saved STscript.
- **Regex.** Create, edit, reorder, and export rules for the profile, active
  character, or active preset. Imported rules start disabled. The sample
  tester runs one rule with literal text and expands the match macro. Check
  approved character and preset scopes in SillyTavern’s native Regex panel.
- **Library health.** Scan character lore links, saved profile and active-chat
  Quick Reply assignments, and saved lore automation IDs. Open a finding to
  review its character, lore entry, or missing set.

The review dialogs show the changes before saving. If a reviewed record changed
in SillyTavern before Apply, refresh the toolbox and review your changes again.
SillyTavern performs the final write, so concurrent editors should coordinate
changes to the same record.

## Development

Run `node --test` for import validation, library health, and MCP revision tests.
The browser extension loads directly from the files in the manifest.

## MCP server

The server plugin mounts its **Streamable HTTP** endpoint at
`/api/plugins/silly-mcp/mcp` on the existing SillyTavern address. For example,
if SillyTavern is at `https://tavern.example.com`, the endpoint is
`https://tavern.example.com/api/plugins/silly-mcp/mcp`. It uses the same
network, TLS, and authentication settings as SillyTavern.

MCP calls use the SillyTavern profile authenticated by the request. When user
accounts are enabled, sign in through SillyTavern and pass the session cookie
with your MCP requests. Obtain the CSRF token from `GET /csrf-token` using
that same session and send it as `X-CSRF-Token` with each MCP POST. Retain the
cookies returned by that endpoint. If your deployment also uses HTTP Basic
authentication, include the same Basic credentials used for SillyTavern.

Existing installations can upgrade by rerunning the installer and restarting
SillyTavern. Point clients to the new route and use SillyTavern authentication.
The plugin no longer reads its previous bind, port, profile, or token settings.

Use `profile_info` to confirm which profile is connected. The endpoint exposes
list and get tools for character cards, lorebooks, and Quick Reply sets.
`character_update`, `lore_entry_update`, and `quick_reply_update` accept
the revision from the corresponding get tool and show a diff by default.
Pass `apply: true` to persist a reviewed edit. Read the record again if the
revision is stale. Edits preserve other fields and do not execute scripts.
Refresh the profile in SillyTavern after making changes through MCP so its
open editors pick up the saved state.
