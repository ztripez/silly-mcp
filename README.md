# SillyTavern Admin Toolbox

Admin Toolbox is a third-party UI extension for managing characters, World Info,
and Quick Replies in the signed-in SillyTavern profile. It uses SillyTavern’s
own session and persistence APIs. SillyTavern 1.19.1 is the minimum tested
version.

## Install

- **From Git.** Open **Extensions → Install extension**, paste
  `https://github.com/ztripez/silly-mcp.git`, and choose **Install just for me**.
  To install a specific release, enter its tag in the optional branch or tag field.
- **From this checkout.** Inside your SillyTavern data root, create
  `<user-handle>/extensions/silly-mcp/` and copy in `manifest.json`,
  `index.js`, `models.js`, `tavern.js`, and `style.css`. The usual data
  root and profile are `data` and `default-user`.

Reload SillyTavern. Open **Extensions → Open Admin Toolbox**. To turn it off,
use **Extensions → Manage extensions**.

## Use

- **Characters.** Search card names and tags, edit descriptions and greetings,
  change the primary lorebook, and follow primary and additional lore links.
  Import or export PNG and JSON cards. Imports create new cards and preserve
  existing copies. Select cards with the checkboxes to apply an existing
  SillyTavern tag.
- **World Info.** Open a book to search and edit its entries. Choose **Index all
  lore for search** to search keywords and content across every book. A book
  shows character, persona, global, and active-chat references where available.
  Use the entry checkboxes to enable or disable several entries in one save.
  Book replacement and entry deletion offer a JSON backup in the review dialog.
  Restore the backup by importing it under its original book name.
- **Scripts.** Create, import, and export Quick Reply sets, edit replies and
  automatic triggers, and inspect matching lore automation IDs. Assignment
  inspection covers global, character, and active-chat uses. Imported sets use
  native version 2 JSON and start with automatic triggers and automation IDs
  cleared. Enable the built-in Quick Replies extension to use this tab.
  **Run saved script** confirms the active chat before running the saved STscript.

The review dialogs show the changes before saving. If a reviewed record changed
in SillyTavern before Apply, refresh the toolbox and review your changes again.
SillyTavern performs the final write, so concurrent editors should coordinate
changes to the same record.

## Development

Run `node --test` for the import validation tests. The extension ships as
browser JavaScript and CSS and loads directly from the files in the manifest.
