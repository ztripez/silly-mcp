import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { lifecycleTools } from '../lifecycle.js';
import { profileTools } from '../profile.js';
import { chatTools } from '../chats.js';
import { configuredChatCompletion } from '../generation.js';
import { decode, encode, readRecord } from '../records.js';

async function fixture(t) {
    const root = await mkdtemp(join(tmpdir(), 'silly-mcp-links-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const directories = { root };
    for (const kind of ['characters', 'worlds', 'quickreplies', 'chats', 'groupChats', 'groups']) {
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

test('a chat rename can resume after the group index has moved', async t => {
    const { directories, tools } = await fixture(t);
    const owner = { type: 'group', id: 'group-one' };
    const path = join(directories.groups, 'group-one.json');
    await writeFile(path, JSON.stringify({ id: owner.id, name: 'Group one', chats: ['old'], chat_id: 'old' }));
    const { revision } = tools.createChat({ owner, name: 'old', apply: true });
    const original = join(directories.groupChats, 'old.jsonl');
    const destination = join(directories.groupChats, 'new.jsonl');
    await link(original, destination);
    await writeFile(path, JSON.stringify({ id: owner.id, name: 'Group one', chats: ['new'], chat_id: 'new' }));
    assert.equal(tools.renameChat({ owner, name: 'old', newName: 'new', revision, apply: true }).applied, true);
    await assert.rejects(readFile(original), { code: 'ENOENT' });
    assert.equal(tools.getChat({ owner, name: 'new' }).isDefault, true);
});

test('archived chat bindings follow lorebook renames', async t => {
    const { tools } = await fixture(t);
    const owner = { type: 'character', name: 'captain' };
    const chat = { owner, name: 'adventure' };
    const scope = { type: 'chat', character: owner.name, name: chat.name };
    tools.createCharacter({ name: owner.name, fields: { name: 'Captain' }, apply: true });
    const lore = tools.createLorebook({ name: 'Harbor', apply: true });
    const created = tools.createChat({ ...chat, apply: true });
    const linked = tools.linkLorebook({ scope, name: 'Harbor', revision: created.revision, active: true, apply: true });
    tools.archiveChat({ ...chat, revision: linked.revision, apply: true });

    const rename = { kind: 'lorebook', name: 'Harbor', newName: 'Port', revision: lore.revision, retarget: true };
    const preview = tools.rename(rename);
    assert.equal(preview.referenceCount, 1);
    tools.rename({ ...rename, planRevision: preview.planRevision, apply: true });
    const archived = tools.getChat({ ...chat, archived: true });
    assert.deepEqual(archived.lorebooks, ['Port']);
    tools.restoreChat({ ...chat, revision: archived.revision, apply: true });
    assert.deepEqual(tools.getChat(chat).lorebooks, ['Port']);
});

test('generation sends character and matching lore and saves both turns only at the expected revision', async t => {
    const { directories, tools } = await fixture(t);
    const owner = { type: 'character', name: 'captain' };
    const address = { owner, name: 'arrival' };
    const chatPath = join(directories.chats, owner.name, 'arrival.jsonl');
    tools.createCharacter({
        name: owner.name, fields: { name: 'Captain', description: '{{char}} guards the harbor.', first_mes: 'Hello {{user}}.' }, apply: true,
    });
    const book = tools.createLorebook({ name: 'Harbor', apply: true });
    const lore = tools.createLoreEntry({
        name: 'Harbor', revision: book.revision, fields: { key: ['pier'], content: 'The pier closes at dusk.', matchWholeWords: true }, apply: true,
    });
    tools.createLoreEntry({
        name: 'Harbor', revision: lore.revision, fields: { key: ['pier'], content: 'Disabled lore.', disable: true }, apply: true,
    });
    const chat = tools.createChat({ ...address, apply: true });
    const linked = tools.linkLorebook({
        scope: { type: 'chat', character: owner.name, name: address.name },
        name: 'Harbor', active: true, revision: chat.revision, apply: true,
    });

    let behavior;
    const requests = [];
    const backend = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        requests.push({ path: request.url, auth: request.headers.authorization, ...JSON.parse(Buffer.concat(chunks)) });
        if (behavior === 'conflict') {
            const existing = await readFile(chatPath, 'utf8');
            await writeFile(chatPath, existing + '{"mes":"Native save","is_user":true}\n');
        }
        if (behavior === 'error') {
            response.writeHead(503).end('offline');
            return;
        }
        response.end(JSON.stringify({ choices: [{ message: { content: 'Mind the tide.' } }] }));
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => backend.close(resolve)));
    const complete = configuredChatCompletion({
        SILLY_MCP_CHAT_COMPLETIONS_URL: 'http://127.0.0.1:' + backend.address().port + '/v1/chat/completions',
        SILLY_MCP_CHAT_MODEL: 'mock-model', SILLY_MCP_CHAT_API_KEY: 'mock-key',
    });
    const { generateChat } = chatTools(directories, {
        directory: directories.characters, suffix: '.png', decode,
    }, complete);
    const input = { ...address, revision: linked.revision, message: 'Where is the pier?', userName: 'Alex' };
    const preview = await generateChat(input);
    assert.equal(preview.saveStatus, 'not_requested');
    assert.equal(tools.getChat(address).messageCount, 0);
    assert.equal(requests[0].path, '/v1/chat/completions');
    assert.equal(requests[0].model, 'mock-model');
    assert.equal(requests[0].auth, 'Bearer mock-key');
    assert.match(requests[0].messages[0].content, /The pier closes at dusk.*Captain guards the harbor/s);
    assert.doesNotMatch(requests[0].messages[0].content, /Disabled lore/);
    assert.deepEqual(requests[0].messages.slice(1), [
        { role: 'assistant', content: 'Hello Alex.' },
        { role: 'user', content: input.message },
    ]);

    behavior = 'error';
    await assert.rejects(generateChat({ ...input, save: true }), /HTTP 503/);
    assert.equal(tools.getChat(address).revision, linked.revision);
    behavior = 'conflict';
    const conflict = await generateChat({ ...input, save: true });
    assert.equal(conflict.reply, 'Mind the tide.');
    assert.equal(conflict.saveStatus, 'conflict');
    assert.equal(tools.getChat(address).messageCount, 1);
    await assert.rejects(generateChat(input), /saved record changed/);
    assert.equal(requests.length, 3);

    behavior = undefined;
    const saved = await generateChat({ ...input, revision: tools.getChat(address).revision, save: true });
    const reopened = tools.getChat(address);
    assert.equal(saved.revision, reopened.revision);
    assert.deepEqual(reopened.messages.map(item => item.data.mes), ['Native save', input.message, 'Mind the tide.']);
});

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
