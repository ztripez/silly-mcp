import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lifecycleTools } from '../lifecycle.js';
import { profileTools } from '../profile.js';
import { decode, encode, readRecord } from '../records.js';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'silly-mcp-links-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directories = { root };
    for (const kind of ['characters', 'worlds', 'quickreplies', 'chats', 'groupChats']) {
        directories[kind] = join(root, kind);
        await mkdir(directories[kind]);
    }
    await writeFile(join(root, 'settings.json'), '{}');
    const tools = profileTools(directories, {
        read: bytes => bytes.toString('utf8'),
        write: (_bytes, metadata) => Buffer.from(metadata),
    }, () => {}, () => Buffer.alloc(0));
    return { directories, tools };
}

test('library tag deletion previews and preserves lore filters until they are explicitly updated', async t => {
    const { tools } = await fixture(t);
    const tag = tools.createTag({ revision: tools.listTags({}).revision, fields: { name: 'Crew' }, apply: true });
    const book = tools.importLorebook({
        name: 'Harbor', data: { entries: [{ id: 1, content: 'Dock', character_filter: { names: [], tags: [tag.tag.id], isExclude: false } }] },
        apply: true,
    });
    const preview = tools.deleteTag({ id: tag.tag.id, revision: tag.revision, apply: true });
    assert.equal(preview.blocked, true);
    assert.equal(preview.applied, false);
    assert.deepEqual(tools.tagReferences({ id: tag.tag.id }).references, [{ name: 'Harbor', id: 1 }]);
    assert.equal(tools.listTags({}).tags[0].id, tag.tag.id);
    tools.updateLore({ name: 'Harbor', id: 1, revision: book.revision, fields: { characterFilter: null }, apply: true });
    assert.equal(tools.deleteTag({ id: tag.tag.id, revision: tag.revision, apply: true }).applied, true);
});

test('scoped bindings preserve chat bodies, and rename plans detect later edits', async t => {
    const { directories, tools } = await fixture(t);
    const book = tools.createLorebook({ name: 'Harbor', apply: true });
    tools.createCharacter({ name: 'captain', fields: { name: 'Captain', world: 'Harbor' }, apply: true });
    const chat = join(directories.chats, 'captain', 'arrival.jsonl');
    const body = '{"mes":"Hello"}\r\n{"mes":"World"}\r\n';
    await writeFile(chat, '{"user_name":"User","chat_metadata":{"marker":1}}\r\n' + body);
    const scope = { type: 'chat', character: 'captain', name: 'arrival' };
    const global = { type: 'global' };
    const extra = { type: 'character', name: 'captain' };
    for (const target of [scope, global, extra]) {
        const { revision } = tools.getBindings({ scope: target });
        const applied = tools.linkLorebook({ scope: target, name: 'Harbor', active: true, revision, apply: true });
        assert.equal(applied.applied, true);
    }
    assert.equal(tools.listReferences({ kind: 'lorebook', name: 'Harbor', offset: 1, limit: 1 }).total, 4);
    const args = { kind: 'lorebook', name: 'Harbor', newName: 'Port', revision: book.revision, retarget: true };
    const before = tools.rename(args);
    const settings = join(directories.root, 'settings.json');
    await writeFile(settings, (await readFile(settings, 'utf8')) + '\n');
    assert.throws(() => tools.rename({ ...args, planRevision: before.planRevision, apply: true }), /plan changed/);
    const fresh = tools.rename(args);
    assert.equal(tools.rename({ ...args, planRevision: fresh.planRevision, apply: true }).applied, true);
    for (const target of [scope, global, extra]) {
        assert.deepEqual(tools.getBindings({ scope: target }).lorebooks, ['Port']);
    }
    assert.equal(tools.get('character', 'captain').data.data.extensions.world, 'Port');
    assert.ok((await readFile(chat, 'utf8')).endsWith('\r\n' + body));
    assert.equal(tools.list('lorebook', {}).total, 1);
});

test('an interrupted rename keeps both targets available and resumes remaining references', async t => {
    const { directories, tools } = await fixture(t);
    const book = tools.createLorebook({ name: 'Old', apply: true });
    tools.createCharacter({ name: 'captain', fields: { name: 'Captain', world: 'Old' }, apply: true });
    const global = { type: 'global' };
    tools.linkLorebook({ scope: global, name: 'Old', active: true, revision: tools.getBindings({ scope: global }).revision, apply: true });
    let fail = true;
    const lifecycle = lifecycleTools(directories, {
        lorebook: { directory: directories.worlds, suffix: '.json' },
        character: {
            directory: directories.characters, suffix: '.png', decode,
            encode: data => fail ? Buffer.alloc(21 * 1024 * 1024) : encode(data),
        },
    });
    const args = { kind: 'lorebook', name: 'Old', newName: 'New', revision: book.revision, retarget: true };
    const initial = lifecycle.rename(args);
    assert.throws(() => lifecycle.rename({ ...args, planRevision: initial.planRevision, apply: true }), /interrupted/);
    assert.equal(tools.list('lorebook', {}).total, 2);
    assert.deepEqual(tools.getBindings({ scope: global }).lorebooks, ['New']);
    assert.equal(tools.get('character', 'captain').data.data.extensions.world, 'Old');
    fail = false;
    const resumed = lifecycle.rename(args);
    assert.equal(resumed.pending, true);
    assert.equal(resumed.referenceCount, 1);
    assert.equal(lifecycle.rename({ ...args, planRevision: resumed.planRevision, apply: true }).applied, true);
    assert.equal(tools.list('lorebook', {}).total, 1);
    assert.equal(tools.get('character', 'captain').data.data.extensions.world, 'New');
    assert.ok(readRecord(join(directories.worlds, 'New.json')));
});
