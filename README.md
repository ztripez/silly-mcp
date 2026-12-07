# SillyTavern MCP

A SillyTavern server plugin for reading and editing character cards, lorebooks,
and Quick Replies through MCP. Requires Node.js 22 or later. Tested with
SillyTavern 1.19.1.

## Install

On the SillyTavern host, run these commands as the account that runs SillyTavern.

```sh
cd /path/to/SillyTavern
git clone https://github.com/ztripez/silly-mcp.git plugins/silly-mcp
npm ci --omit=dev --prefix plugins/silly-mcp
```

Set `enableServerPlugins: true` in SillyTavern's `config.yaml` and restart
SillyTavern. For Docker, run the commands inside the SillyTavern container,
using its application directory and persistent `plugins/` mount.

If an older installer created `plugins/silly-mcp`, move that copy outside
`plugins/` before cloning. For subsequent updates, pull the new version into
the clone, rerun `npm ci`, and restart SillyTavern.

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

If you installed the old **Admin Toolbox** browser extension, remove it in
**Extensions → Manage Extensions**.

Use `profile_info` to confirm which profile is connected. The endpoint exposes
list and get tools for character cards, lorebooks, and Quick Reply sets.
`character_update`, `lore_entry_update`, and `quick_reply_update` accept
the revision from the corresponding get tool and show a diff by default.
Pass `apply: true` to persist a reviewed edit. Read the record again if the
revision is stale. Edits preserve other fields and do not execute scripts.
Refresh the profile in SillyTavern after making changes through MCP so its
open editors pick up the saved state.

## Development

Run `node --test` for MCP profile, revision, and write validation tests.
