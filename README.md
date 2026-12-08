# SillyTavern MCP

A SillyTavern server plugin for managing character cards, library tags,
lorebooks, and Quick Replies through MCP. Requires Node.js 22 or later. Tested with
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

MCP calls use the SillyTavern profile authenticated by the request. If your
deployment uses HTTP Basic authentication, include the same Basic credentials
used for SillyTavern.

If you installed the old **Admin Toolbox** browser extension, remove it in
**Extensions → Manage Extensions**.

Sign in through SillyTavern and reuse its session cookies, or let your client
sign in with the native API.

1. Call `GET /csrf-token` and keep the returned cookies and token.
2. With user accounts enabled, send `POST /api/users/login` with JSON fields
   `handle` and `password`, the cookies, and `X-CSRF-Token`. Retain the cookies
   returned by login and call `GET /csrf-token` again with that session.
3. Configure the Streamable HTTP MCP client to send the current cookies and
   `X-CSRF-Token` with each MCP POST. Use `profile_info` to check the profile.

With `SILLY_TAVERN_URL` set to the server origin and
`SILLY_TAVERN_COOKIE_JAR` set to a private curl cookie jar, this command
fetches the current token and updates the jar.

```sh
curl -fsS -b "$SILLY_TAVERN_COOKIE_JAR" -c "$SILLY_TAVERN_COOKIE_JAR" \
  "${SILLY_TAVERN_URL}/csrf-token"
```

Request the token again with the same jar after a CSRF failure. If the session
has expired, sign in again first.

The [Node client example](examples/connect.mjs) manages the cookies and refreshes
the session on a rejected MCP request. Run it from the installed plugin and set
`SILLY_TAVERN_HANDLE` and `SILLY_TAVERN_PASSWORD` in the environment when
SillyTavern accounts are enabled.

```sh
SILLY_TAVERN_URL=http://127.0.0.1:8000 node examples/connect.mjs
```

## Tools

| Workflow | MCP tools |
| --- | --- |
| Characters | `character_list`, `character_get`, `character_create`, `character_update`, `character_import`, `character_export` |
| Library tags | `tag_list`, `tag_create`, `tag_update`, `character_tags_update`, `tag_references`, `tag_delete` |
| Lorebooks | `lorebook_list`, `lorebook_get`, `lorebook_create`, `lorebook_import`, `lorebook_export`, `lorebook_rename` |
| Lore entries | `lore_entry_search`, `lore_entry_get`, `lore_entry_create`, `lore_entry_update`, `lore_entry_delete` |
| Quick Reply sets | `quick_reply_set_list`, `quick_reply_set_get`, `quick_reply_set_create`, `quick_reply_set_update`, `quick_reply_set_import`, `quick_reply_set_export`, `quick_reply_set_rename` |
| Quick Replies | `quick_reply_search`, `quick_reply_get`, `quick_reply_create`, `quick_reply_update`, `quick_reply_delete` |
| Activation and references | `bindings_get`, `lorebook_link`, `quick_reply_enable`, `quick_reply_set_link`, `record_references` |
| Chat discovery | `chat_group_list`, `chat_list`, `chat_search`, `chat_get` |
| Chat sessions | `chat_create`, `chat_message_append`, `chat_generate`, `chat_fork`, `chat_rename`, `chat_archive`, `chat_restore`, `chat_set_default` |
| Recovery | `record_archive`, `archive_list`, `record_restore` |

Writes preview by default. Pass `apply: true` to save. For existing records,
provide the revision from their get or search tool. For library tag changes,
use the profile settings revision from `tag_list`. If a revision is stale,
read the record again before applying the edit.

- Use the top-level `name` for a file's name without its extension and
  `fields.name` for a character's display name. Pass `avatarPng` as base64 to
  create a card with custom art. Use `fields.world` to link an existing
  lorebook or pass an empty string to clear the link.
- Use `character_tags_update` to add or remove library tag IDs from a card.
  Supply `tagIds` to `character_list` to require all those tags. Its `query`
  matches the filename, display name, creator, and tag names. Use
  `includeDetails: true` to include card summaries without filtering.
  Use `fields.tags` on character writes for the tags embedded in the card.
- Use `fields.comment` for lore entry titles and `fields.label` for Quick
  Reply labels. Omit `name` to search all lorebooks or Quick Reply sets.
  Each result includes the parent name, revision, item ID, and a short
  excerpt. Set `includeContent: true` to also search body text.
- Use `tag_references` to find lore entries that filter by a library tag ID.
  Edit their `characterFilter` to replace the ID or clear the filter before
  deleting the tag. A filter takes character filename stems in `names`,
  library IDs in `tags`, and an `isExclude` boolean.

### Activate and rename

Read the revision for the target scope with `bindings_get` before using
`lorebook_link` or `quick_reply_set_link`. Supported scopes are
`{ "type": "global" }`, `{ "type": "character", "name": "Captain" }`,
`{ "type": "chat", "character": "Captain", "name": "Arrival" }`, and
`{ "type": "group_chat", "name": "Group chat" }`. Use filename stems for
characters and chats. Character lore bindings control extra lorebooks.
A chat binding selects one lorebook. `quick_reply_enable` uses the global
revision to enable the Quick Reply extension for the profile.

Use `record_references` to page through saved links before a rename or archive.
To rename a linked lorebook or set, preview the rename with `retarget: true`,
then apply using the returned `planRevision`. Both names stay available while
references move. To resume an interrupted write, preview the same rename
again and apply the refreshed plan. Archive blocks while saved references
remain. Use the revision from `archive_list` to restore a record.

### Chat sessions

Chat tools accept an `owner` of `{ "type": "character", "name": "Captain" }`
or `{ "type": "group", "id": "1234" }`. Find group IDs with
`chat_group_list`. Use a filename stem for the chat's `name`. Omit `owner`
from `chat_list` or `chat_search` to search the signed-in profile.

`chat_get` returns the chat revision, its owner's revision, chat metadata,
bindings, and a page of messages. Message indexes start at zero.
`chat_message_append` saves supplied user or assistant text. For an
assistant message in a group, supply the member's character filename stem in
`message.character`. `chat_fork` copies messages through the inclusive
`through` index, or the whole chat when omitted. The copy keeps the lore
and Quick Reply bindings and receives a new integrity ID.

Use the chat revision for message writes, forks, renames, and archives. To
restore, set `archived: true` on `chat_list` or `chat_get` and pass the
archived revision to `chat_restore`. Renames and archives update saved group
indexes and default chat pointers. `chat_set_default` uses `ownerRevision`
to select the saved chat for the next time its character or group opens.
If cleanup is interrupted after a chat move, retry the same operation with
the original revision while the original and destination still exist.

### Generate a reply

Configure an OpenAI-compatible Chat Completion endpoint on the SillyTavern
server. Set `SILLY_MCP_CHAT_COMPLETIONS_URL` to the full completion URL
(including its path), `SILLY_MCP_CHAT_MODEL` to the model ID, and
`SILLY_MCP_CHAT_API_KEY` if the backend requires a bearer key. Restart
SillyTavern after changing these variables. This backend is shared by
authenticated MCP profiles. Each call uses the signed-in profile's chat data.

Call `chat_generate` with a character `owner`, chat `name`, the `revision`
from `chat_get`, and the user text in `message`. An optional `userName`
overrides the last saved user's name. Each call sends a request to the model.
Add `save: true` to save the user turn and reply together. If the chat changes
during generation, the tool returns the reply with `saveStatus: "conflict"`.

The server builds a text prompt from the character card, recent saved turns,
and matching global, character, extra character, and chat lorebooks. Lore
support covers always-on entries, literal keywords, secondary keys, character
and tag filters, and before/after character placement. The tool uses a bounded
text context and skips advanced rules such as regex, recursion, timed effects,
and other insertion positions. Browser presets, extensions, and Quick Reply
triggers are outside this generation path.

### Import and export

Character export returns JSON or a base64 PNG with current linked lore.
Character import accepts a JSON card or a base64 PNG. The preview shows the
source's saved world name and whether the card has embedded lore. Supply
`world` to attach a local lorebook explicitly. For JSON imports with custom
art, put `avatarPng` in `source`.

Lorebook import accepts native World Info JSON and portable character lore.
Its preview reports unresolved character and tag filters. Quick Reply set
import accepts native JSON, including older sets, and reports context links
to missing sets. Use the export tools to download the matching formats.

Refresh open SillyTavern editors and settings after making MCP changes and
before saving there. A SillyTavern tab holding older settings can overwrite
newer saved values.

## Development

Run `node --test` for the unit tests. For end-to-end coverage, start a
disposable SillyTavern instance with accounts and the plugin enabled, and
create a second test profile. Run the authenticated integration test from the
plugin installation so it can resolve the MCP SDK.

```sh
SILLY_TAVERN_TEST_ORIGIN=http://127.0.0.1:8000 \
SILLY_TAVERN_TEST_HANDLE=default-user \
SILLY_TAVERN_TEST_OTHER_HANDLE=mcp-test-other \
node --test test/sillytavern.test.mjs
```

Set `SILLY_TAVERN_TEST_PASSWORD` and `SILLY_TAVERN_TEST_OTHER_PASSWORD` in the
environment if the test profiles require passwords. The integration test
writes fixtures and bindings to both profiles.

To include the generation integration test, point the disposable server at a
mock Chat Completion backend and set `SILLY_TAVERN_TEST_GENERATION=1` when
running the test.
