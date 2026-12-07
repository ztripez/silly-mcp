# SillyTavern Admin Toolbox

Admin Toolbox is a third-party UI extension for managing characters, World Info,
Quick Replies, and Regex in the signed-in SillyTavern profile. It uses SillyTavern’s
own session and persistence APIs. SillyTavern 1.19.1 is the minimum tested
version.

For programmatic access, the [companion MCP server plugin](#mcp-server)
provides a Streamable HTTP endpoint at `http://127.0.0.1:8755/mcp`.

## Install

- **From Git.** Open **Extensions → Install extension**, paste
  `https://github.com/ztripez/silly-mcp.git`, and choose **Install just for me**.
  To install a specific release, enter its tag in the optional branch or tag field.
- **From this checkout.** Inside your SillyTavern data root, create
  `<user-handle>/extensions/silly-mcp/` and copy in `manifest.json`,
  `index.js`, `models.js`, `tavern.js`, `library.js`, `regex.js`,
  `regex-worker.js`, and `style.css`. The usual data root and profile are
  `data` and `default-user`.

Reload SillyTavern. Open **Extensions → Open Admin Toolbox**. To turn it off,
use **Extensions → Manage extensions**.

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

The companion SillyTavern server plugin serves **Streamable HTTP** at
`http://127.0.0.1:8755/mcp`. It runs from the SillyTavern server process,
independently of the browser editor. It requires Node.js 22 or later.

1. Copy the contents of `server-plugin/` into a runtime directory outside the
   source checkout and run `npm ci` there. Place that directory in
   `<SillyTavern>/plugins/silly-mcp`, or link it from there.
2. Set `enableServerPlugins: true` in SillyTavern's `config.yaml`. Set
   `SILLY_MCP_PROFILE` to the profile handle (`default-user` for installations
   without user accounts), and `SILLY_MCP_TOKEN_FILE` to a private file
   containing a random token. For example, generate one with
   `umask 077; openssl rand -hex 32 > /private/path/silly-mcp-token`.
   Start SillyTavern with those environment variables.
3. Sign in as a SillyTavern administrator and open **Extensions → Open Admin
   Toolbox → MCP Settings**. Set the bind address and port, save, then restart
   SillyTavern to apply the change. The defaults are `127.0.0.1` and `8755`.
   To connect from another machine, enter the SillyTavern host's LAN IP, such
   as `192.168.1.50`. Use `0.0.0.0` for all IPv4 interfaces or `::` for all
   IPv6 interfaces. The form shows the running listener separately from saved
   settings. If the server sets `SILLY_MCP_BIND` or `SILLY_MCP_PORT`, that value
   takes precedence. Remove the environment override and restart to edit the
   field from the form.
4. In your MCP client, choose Streamable HTTP and enter the endpoint URL.
   Send the token using the `Authorization: Bearer …` header. The token grants
   read and edit access to the configured profile. Connect using the host's
   actual IP, for example `http://192.168.1.50:8755/mcp`, even when the server
   binds to a wildcard address. Use this HTTP endpoint on a trusted network
   because the bearer token travels without transport encryption.

Use `profile_info` to confirm which profile is connected. The endpoint exposes
list and get tools for character cards, lorebooks, and Quick Reply sets.
`character_update`, `lore_entry_update`, and `quick_reply_update` accept
the revision from the corresponding get tool and show a diff by default.
Pass `apply: true` to persist a reviewed edit. Read the record again if the
revision is stale. Edits preserve other fields and do not execute scripts.
Refresh the profile in SillyTavern after making changes through MCP so its
open editors pick up the saved state.
