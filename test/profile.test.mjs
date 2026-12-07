import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { profileTools } from '../profile.js';

test('MCP edits stay within the profile, are previewed by default, and reject stale revisions', async () => {
    const worlds = await mkdtemp(join(tmpdir(), 'silly-mcp-profile-'));
    try {
        const path = join(worlds, 'Harbor.json');
        await writeFile(path, JSON.stringify({
            entries: { 5: { uid: 5, content: 'Old', extensions: { keep: true } } },
        }));
        await symlink(path, join(worlds, 'Alias.json'));
        const tools = profileTools({ worlds }, null);
        assert.throws(() => tools.get('lorebook', '../Harbor'), /Invalid profile record name/);
        assert.throws(() => tools.get('lorebook', 'Alias'), { code: 'ELOOP' });
        assert.deepEqual((await tools.list('lorebook', {})).names, ['Harbor']);
        const before = tools.get('lorebook', 'Harbor');
        const args = { name: 'Harbor', id: 5, revision: before.revision, fields: { content: 'Updated' } };
        assert.deepEqual(tools.updateLore(args).changes, [{ field: 'content', before: 'Old', after: 'Updated' }]);
        assert.equal(tools.get('lorebook', 'Harbor').revision, before.revision);
        assert.equal(tools.updateLore({ ...args, apply: true }).applied, true);
        assert.throws(() => tools.updateLore({ ...args, apply: true }), /saved record changed/);
        assert.deepEqual(tools.get('lorebook', 'Harbor').data.entries[5], {
            uid: 5, content: 'Updated', extensions: { keep: true },
        });
    } finally {
        await rm(worlds, { recursive: true, force: true });
    }
});

test('lore entry creation previews a free ID and preserves existing book data', async () => {
    const worlds = await mkdtemp(join(tmpdir(), 'silly-mcp-lore-'));
    try {
        const original = {
            entries: { 0: { uid: 0, content: 'Existing' } },
            originalData: { entries: [{ id: 1 }] },
        };
        await writeFile(join(worlds, 'Harbor.json'), JSON.stringify(original));
        const tools = profileTools({ worlds }, null);
        const before = tools.get('lorebook', 'Harbor');
        const args = { name: 'Harbor', revision: before.revision, fields: {
            comment: 'Dock', content: 'A wooden dock.', key: ['dock'],
        } };
        const preview = tools.createLoreEntry(args);
        assert.equal(preview.id, 2);
        assert.equal(preview.applied, false);
        assert.deepEqual(tools.get('lorebook', 'Harbor').data, original);
        const saved = tools.createLoreEntry({ ...args, apply: true });
        assert.equal(saved.id, preview.id);
        assert.equal(saved.applied, true);
        assert.throws(() => tools.createLoreEntry({ ...args, apply: true }), /saved record changed/);
        const after = tools.get('lorebook', 'Harbor').data;
        assert.deepEqual(after.entries[0], original.entries[0]);
        assert.deepEqual(after.originalData.entries[0], original.originalData.entries[0]);
        assert.equal(after.originalData.entries[1].id, 2);
        assert.equal(after.originalData.entries[1].content, 'A wooden dock.');
        assert.equal(after.entries[2].comment, 'Dock');
        assert.equal(after.entries[2].uid, 2);
    } finally {
        await rm(worlds, { recursive: true, force: true });
    }
});

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'silly-mcp-workflow-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directories = { root };
    for (const kind of ['characters', 'worlds', 'quickreplies', 'chats']) {
        directories[kind] = join(root, kind);
        await mkdir(directories[kind]);
    }
    const jsonFile = async (path, data) => writeFile(path, JSON.stringify(data));
    const tools = profileTools(directories, {
        read: bytes => bytes.toString('utf8'),
        write: (_bytes, metadata) => Buffer.from(metadata),
    }, () => {}, () => Buffer.alloc(0));
    return { directories, jsonFile, tools };
}

test('library tags retain their assignments and metadata independently of card tags', async t => {
    const { directories, jsonFile, tools } = await fixture(t);
    const settingsPath = join(directories.root, 'settings.json');
    await jsonFile(settingsPath, {
        unrelated: { keep: true },
        tags: [{ id: 'existing', name: 'Crew', folder_type: 'OPEN', color: '#102030' }],
        tag_map: { 'first.png': ['existing'], group_1: ['existing'] },
    });
    await jsonFile(join(directories.characters, 'first.png'), {
        data: { name: 'The Captain', tags: ['Maritime'] },
    });
    const before = tools.listTags({});
    const rename = { id: 'existing', revision: before.revision, fields: { name: 'Harbor Crew' } };
    assert.equal(tools.updateTag(rename).applied, false);
    assert.equal(tools.listTags({}).tags[0].name, 'Crew');
    const renamed = tools.updateTag({ ...rename, apply: true });
    assert.equal(renamed.tag.folder_type, 'OPEN');
    assert.equal(renamed.tag.color, '#102030');
    assert.throws(() => tools.updateTag({ ...rename, apply: true }), /saved record changed/);

    const created = tools.createTag({ revision: renamed.revision, fields: { name: 'Archive' }, apply: true });
    assert.throws(() => tools.createTag({
        revision: created.revision, fields: { name: 'archive' }, apply: true,
    }), /already exists/);
    const assigned = tools.updateCharacterTags({
        name: 'first', revision: created.revision, add: [created.tag.id], apply: true,
    });
    assert.deepEqual(assigned.tagIds, ['existing', created.tag.id]);
    assert.deepEqual(tools.list('character', { query: 'maritime', tagIds: ['existing'] }).names, ['first']);
    assert.deepEqual(tools.list('character', { query: 'the captain', tagIds: [created.tag.id] }).names, ['first']);
    const removed = tools.updateCharacterTags({
        name: 'first', revision: assigned.revision, remove: [created.tag.id], apply: true,
    });
    assert.deepEqual(tools.list('character', { tagIds: [created.tag.id] }).names, []);
    const deletion = { id: 'existing', revision: removed.revision };
    assert.deepEqual(tools.deleteTag(deletion).entities, ['first.png', 'group_1']);
    tools.deleteTag({ ...deletion, apply: true });
    const settings = JSON.parse(await readFile(settingsPath, 'utf8'));
    assert.deepEqual(settings.tag_map, { 'first.png': [], group_1: [] });
    assert.deepEqual(settings.unrelated, { keep: true });
    assert.deepEqual(tools.get('character', 'first').data.data.tags, ['Maritime']);
});

test('create and export a character with lore, and block renaming a referenced lorebook', async t => {
    const { directories, tools } = await fixture(t);
    assert.equal(tools.createLorebook({ name: 'Harbor' }).applied, false);
    assert.equal(tools.list('lorebook', {}).total, 0);
    const { revision } = tools.createLorebook({ name: 'Harbor', apply: true });
    assert.throws(() => tools.createLorebook({ name: 'Harbor', apply: true }), /already exists/);
    const entry = tools.createLoreEntry({
        name: 'Harbor', revision, apply: true, fields: { comment: 'Dock', key: ['pier'], content: 'Wood', position: 4 },
    });
    assert.equal(tools.searchLore({ name: 'Harbor', query: 'PIER' }).entries[0].id, entry.id);
    const fields = { name: 'The Captain', creator: 'A. Writer', tags: ['Maritime'], world: 'Harbor' };
    assert.throws(() => tools.createCharacter({
        name: 'first', fields: { ...fields, world: 'Missing' }, apply: true,
    }), { code: 'ENOENT' });
    tools.createCharacter({ name: 'first', fields, apply: true });
    const exported = tools.exportCharacter({ name: 'first' });
    assert.equal(exported.data.chat, undefined);
    assert.equal(exported.data.data.creator, 'A. Writer');
    assert.deepEqual(exported.data.data.tags, ['Maritime']);
    assert.equal(exported.data.data.character_book.entries[0].extensions.position, 4);
    const rename = { kind: 'lorebook', name: 'Harbor', newName: 'Port', revision: entry.revision };
    const blocked = tools.rename({ ...rename, apply: true });
    assert.equal(blocked.applied, false);
    assert.deepEqual(blocked.references, [{ type: 'character', name: 'first' }]);
    tools.updateCharacter({
        name: 'first', revision: tools.get('character', 'first').revision,
        fields: { world: '', personality: 'Cheerful', tags: ['Sailing'] }, apply: true,
    });
    const updated = tools.get('character', 'first').data;
    assert.deepEqual(updated.tags, updated.data.tags);
    assert.equal(updated.data.personality, 'Cheerful');
    const chat = join(directories.chats, 'first');
    const chatPath = join(chat, 'old.jsonl');
    await writeFile(chatPath, '{"chat_metadata":{"world_info":"Harbor"}}\n{"mes":"hello"}\n');
    assert.deepEqual(tools.rename(rename).references, [{ type: 'chat', name: 'chats/first/old.jsonl' }]);
    await writeFile(chatPath, '{"chat_metadata":{}}\n{"mes":"hello"}\n');
    assert.equal(tools.rename({ ...rename, apply: true }).applied, true);
    assert.deepEqual(tools.list('lorebook', {}).names, ['Port']);
});

test('adding v2 metadata to a legacy card preserves legacy fields and chat', async t => {
    const { directories, jsonFile, tools } = await fixture(t);
    const legacy = {
        name: 'Sailor', scenario: 'Shipwreck', tags: 'sea, fiction', creatorcomment: 'Original',
        chat: 'Sailor - existing chat', fav: 'true', talkativeness: 0.7,
    };
    await jsonFile(join(directories.characters, 'legacy.png'), legacy);
    const before = tools.get('character', 'legacy');
    tools.updateCharacter({
        name: 'legacy', revision: before.revision, fields: { creator: 'A. Writer', system_prompt: 'Stay in character.' }, apply: true,
    });
    const card = tools.get('character', 'legacy').data;
    assert.equal(card.spec, 'chara_card_v2');
    assert.equal(card.chat, legacy.chat);
    assert.equal(card.data.scenario, legacy.scenario);
    assert.equal(card.data.creator_notes, legacy.creatorcomment);
    assert.equal(card.data.creator, 'A. Writer');
    assert.deepEqual(card.data.tags, ['sea', 'fiction']);
    assert.equal(card.data.extensions.fav, true);
    assert.equal(card.data.extensions.talkativeness, 0.7);
});

test('Quick Reply IDs survive deletion and sets can be archived and restored', async t => {
    const { tools } = await fixture(t);
    const created = tools.createQuickReplySet({ name: 'Dock', apply: true });
    const fields = { label: 'Greet', message: 'Hello', executeOnNewChat: true };
    const first = tools.createQuickReply({ name: 'Dock', revision: created.revision, fields, apply: true });
    assert.equal(tools.searchQuickReplies({ name: 'Dock', query: 'greet' }).replies[0].id, first.id);
    assert.equal(tools.get('quickReply', 'Dock').data.qrList[0].executeOnNewChat, true);
    const removed = tools.deleteQuickReply({ name: 'Dock', id: first.id, revision: first.revision, apply: true });
    const second = tools.createQuickReply({ name: 'Dock', revision: removed.revision, fields, apply: true });
    assert.ok(second.id > first.id);
    const kind = 'quickReply';
    const args = { kind, name: 'Dock', revision: second.revision };
    assert.equal(tools.archive(args).applied, false);
    assert.equal(tools.listArchives({ kind }).total, 0);
    assert.equal(tools.archive({ ...args, apply: true }).applied, true);
    assert.equal(tools.list(kind, {}).total, 0);
    assert.deepEqual(tools.listArchives({ kind }).records, [{ name: 'Dock', revision: second.revision }]);
    assert.equal(tools.restore({ ...args, apply: true }).applied, true);
    assert.equal(tools.get(kind, 'Dock').data.qrList[0].id, second.id);
    assert.equal(tools.listArchives({ kind }).total, 0);
});

test('changing a character display name preserves its filename and linked lore', async () => {
    const characters = await mkdtemp(join(tmpdir(), 'silly-mcp-character-'));
    try {
        const card = { name: 'Before', data: { name: 'Before', extensions: { world: 'Harbor' } } };
        await writeFile(join(characters, 'original.png'), JSON.stringify(card));
        // Use the same metadata read/write interface as SillyTavern's PNG library.
        const tools = profileTools({ characters }, {
            read: bytes => bytes.toString('utf8'),
            write: (_bytes, metadata) => Buffer.from(metadata),
        }, data => assert.equal(data.data.name, 'After'));
        const before = tools.get('character', 'original');
        const result = tools.updateCharacter({ name: 'original', revision: before.revision,
            fields: { name: 'After' }, apply: true });
        assert.equal(result.applied, true);
        assert.deepEqual((await tools.list('character', {})).names, ['original']);
        assert.deepEqual(tools.get('character', 'original').data,
            { name: 'After', data: { name: 'After', extensions: { world: 'Harbor' } } });
    } finally {
        await rm(characters, { recursive: true, force: true });
    }
});
