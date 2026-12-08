import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';

const origin = process.env.SILLY_TAVERN_TEST_ORIGIN;

async function post(connection, path, body) {
    const form = body instanceof FormData;
    const response = await connection.request('/api/' + path, {
        method: 'POST',
        headers: form ? {} : { 'Content-Type': 'application/json' },
        body: form ? body : JSON.stringify(body),
    });
    assert.ok(response.ok, path + ': HTTP ' + response.status);
    return response;
}

function callFor(connection) {
    return async (name, args = {}) => {
        const response = await connection.client.callTool({ name, arguments: args });
        assert.ok(!response.isError, name + ': ' + JSON.stringify(response.content));
        return response.structuredContent;
    };
}

test('authenticated MCP workflows survive native SillyTavern saves and profile reloads', {
    skip: !origin && 'Set SILLY_TAVERN_TEST_ORIGIN for the disposable SillyTavern instance',
    timeout: 45_000,
}, async t => {
    assert.ok(process.env.SILLY_TAVERN_TEST_OTHER_HANDLE, 'Set a second user for the profile isolation check.');
    const { connectSillyTavern } = await import('../examples/connect.mjs');
    const credentials = {
        origin, handle: process.env.SILLY_TAVERN_TEST_HANDLE ?? 'default-user',
        password: process.env.SILLY_TAVERN_TEST_PASSWORD,
    };
    const first = await connectSillyTavern(credentials);
    t.after(() => first.client.close());
    const call = callFor(first);
    const prefix = 'mcp-test-' + randomUUID().slice(0, 8);
    const lore = prefix + '-lore';
    const replies = prefix + '-replies';
    const character = prefix + '-character';
    const marker = prefix + '-keyword';
    const global = { type: 'global' };
    const chat = { type: 'chat', character, name: 'arrival' };
    const avatar_url = character + '.png';

    assert.equal((await call('profile_info')).profile, credentials.handle);
    await (await post(first, 'users/logout', {})).body?.cancel();
    assert.equal((await call('profile_info')).profile, credentials.handle);

    const library = await call('tag_list');
    const tagged = await call('tag_create', { revision: library.revision, fields: { name: prefix }, apply: true });
    const data = {
        name: 'Portable test book',
        extensions: { custom_import_field: true },
        entries: [
            { id: 5, keys: [marker], content: 'Old dock', enabled: true, character_filter: { names: [], tags: [tagged.tag.id], isExclude: false } },
        ],
    };
    const book = await call('lorebook_import', { name: lore, data, apply: true });
    assert.deepEqual(book.unresolvedTagIds, []);
    const guard = await call('tag_delete', { id: tagged.tag.id, revision: tagged.revision, apply: true });
    assert.equal(guard.blocked, true);
    assert.deepEqual(guard.references, [{ name: lore, id: 5 }]);
    await call('lore_entry_update', {
        name: lore, id: 5, revision: book.revision, fields: { characterFilter: null, content: 'New dock' }, apply: true,
    });
    const nativeBook = await (await post(first, 'worldinfo/get', { name: lore })).json();
    nativeBook.entries[5].order = 75;
    await post(first, 'worldinfo/edit', { name: lore, data: nativeBook });
    const found = (await call('lore_entry_search', { query: marker })).entries[0];
    assert.equal(found.name, lore);
    assert.equal((await call('lore_entry_get', { name: lore, id: found.id })).data.order, 75);

    const legacy = { name: 'Captain', description: 'Sailor', scenario: 'Shipwreck', personality: 'Patient', first_mes: 'Ahoy', mes_example: '' };
    await call('character_import', { name: character, source: { format: 'json', data: legacy }, world: lore, apply: true });
    const nativeCard = await (await post(first, 'characters/get', { avatar_url })).json();
    assert.equal(nativeCard.data.extensions.world, lore);
    const form = new FormData();
    for (const [field, value] of Object.entries({
        avatar_url, ch_name: 'Captain', description: 'Native edit', chat: nativeCard.chat, create_date: nativeCard.create_date,
        json_data: nativeCard.json_data, scenario: legacy.scenario, personality: legacy.personality, first_mes: legacy.first_mes, world: lore,
    })) form.append(field, value);
    await (await post(first, 'characters/edit', form)).body?.cancel();
    const exported = await call('character_export', { name: character, format: 'png' });
    const imported = await call('character_import', {
        name: character + '-roundtrip', source: { format: 'png', base64: exported.base64 }, apply: true,
    });
    assert.equal(imported.sourceWorld, lore);
    assert.equal(imported.embeddedLore, true);
    assert.equal((await call('character_get', { name: imported.name })).data.data.description, 'Native edit');
    const customAvatar = await call('character_create', {
        name: character + '-avatar', fields: { name: 'Custom avatar' }, avatarPng: exported.base64, apply: true,
    });
    assert.equal(customAvatar.applied, true);

    const importedReplies = await call('quick_reply_set_import', {
        name: replies, apply: true,
        data: { name: 'Original set', quickReplySlots: [{ label: marker, mes: 'Ahoy', contextMenu: [{ preset: 'Original set' }] }] },
    });
    assert.deepEqual(importedReplies.unresolvedContextSets, []);
    const matches = await call('quick_reply_search', { query: marker });
    assert.equal(matches.replies[0].name, replies);
    assert.equal((await call('quick_reply_get', { name: replies, id: matches.replies[0].id })).data.message, 'Ahoy');
    await post(first, 'chats/save', { avatar_url, file_name: chat.name, chat: [{ chat_metadata: {} }, { mes: 'Hello' }] });

    let bindings = await call('bindings_get', { scope: global });
    await call('quick_reply_enable', { enabled: true, revision: bindings.revision, apply: true });
    for (const scope of [global, { type: 'character', name: character }, chat]) {
        bindings = await call('bindings_get', { scope });
        await call('lorebook_link', { scope, name: lore, active: true, revision: bindings.revision, apply: true });
        bindings = await call('bindings_get', { scope });
        await call('quick_reply_set_link', { scope, name: replies, active: true, revision: bindings.revision, apply: true });
    }

    for (const [get, rename, name] of [
        ['lorebook_get', 'lorebook_rename', lore],
        ['quick_reply_set_get', 'quick_reply_set_rename', replies],
    ]) {
        const { revision } = await call(get, { name });
        const args = { name, newName: name + '-renamed', revision, retarget: true };
        const preview = await call(rename, args);
        assert.ok(preview.referenceCount >= 3);
        assert.equal((await call(rename, { ...args, planRevision: preview.planRevision, apply: true })).applied, true);
    }

    const fresh = await connectSillyTavern(credentials);
    t.after(() => fresh.client.close());
    const nativeSettings = await (await post(fresh, 'settings/get', {})).json();
    assert.ok(JSON.parse(nativeSettings.settings).world_info.globalSelect.includes(lore + '-renamed'));
    assert.ok(JSON.parse(nativeSettings.settings).extension_settings.quickReplyV2.config.setList.some(link => link.set === replies + '-renamed'));
    const freshCall = callFor(fresh);
    const freshChat = await freshCall('bindings_get', { scope: chat });
    assert.deepEqual(freshChat.lorebooks, [lore + '-renamed']);
    assert.equal(freshChat.quickReplySets[0].set, replies + '-renamed');
    const freshCharacter = await freshCall('bindings_get', { scope: { type: 'character', name: character } });
    assert.deepEqual(freshCharacter.lorebooks, [lore + '-renamed']);
    assert.equal(freshCharacter.quickReplySets[0].set, replies + '-renamed');
    assert.equal((await (await post(fresh, 'characters/get', { avatar_url })).json()).data.extensions.world, lore + '-renamed');
    const exportedSet = await freshCall('quick_reply_set_export', { name: replies + '-renamed' });
    assert.equal(exportedSet.data.qrList[0].contextList[0].set, replies + '-renamed');
    const exportedLore = await freshCall('lorebook_export', { name: lore + '-renamed', format: 'portable' });
    assert.equal(exportedLore.data.entries[0].content, 'New dock');
    assert.equal(exportedLore.data.extensions.custom_import_field, true);

    const other = await connectSillyTavern({
        origin, handle: process.env.SILLY_TAVERN_TEST_OTHER_HANDLE, password: process.env.SILLY_TAVERN_TEST_OTHER_PASSWORD,
    });
    t.after(() => other.client.close());
    const otherCall = callFor(other);
    assert.equal((await otherCall('profile_info')).profile, process.env.SILLY_TAVERN_TEST_OTHER_HANDLE);
    assert.deepEqual((await otherCall('character_list', { query: prefix })).names, []);
    assert.deepEqual((await otherCall('lorebook_list', { query: prefix })).names, []);
    assert.equal((await other.client.callTool({ name: 'quick_reply_set_get', arguments: { name: replies + '-renamed' } })).isError, true);
    assert.equal((await otherCall('lorebook_create', { name: lore + '-renamed', apply: true })).applied, true);
    assert.equal((await freshCall('lorebook_get', { name: lore + '-renamed' })).data.entries[5].content, 'New dock');
});

test('character and group chat sessions round-trip through native SillyTavern', {
    skip: !origin && 'Set SILLY_TAVERN_TEST_ORIGIN for the disposable SillyTavern instance',
    timeout: 45_000,
}, async t => {
    const { connectSillyTavern } = await import('../examples/connect.mjs');
    const connection = await connectSillyTavern({
        origin, handle: process.env.SILLY_TAVERN_TEST_HANDLE ?? 'default-user',
        password: process.env.SILLY_TAVERN_TEST_PASSWORD,
    });
    t.after(() => connection.client.close());
    const call = callFor(connection);
    const prefix = 'mcp-chat-' + randomUUID().slice(0, 8);
    const character = prefix + '-character';
    const avatar_url = character + '.png';
    const name = prefix + '-chat';
    const owner = { type: 'character', name: character };
    const scope = { type: 'chat', character, name };
    const address = { owner, name };

    await call('character_create', { name: character, fields: { name: 'Chat captain' }, apply: true });
    await call('lorebook_create', { name: prefix, apply: true });
    assert.equal((await call('chat_create', address)).applied, false);
    assert.equal((await call('chat_list', { owner })).total, 0);
    const created = await call('chat_create', { ...address, apply: true });
    const linked = await call('lorebook_link', { scope, name: prefix, revision: created.revision, active: true, apply: true });
    const message = { role: 'user', text: 'Meet at the lighthouse.' };
    assert.equal((await call('chat_message_append', { ...address, revision: linked.revision, message })).applied, false);
    const appended = await call('chat_message_append', { ...address, revision: linked.revision, message, apply: true });
    const forkName = prefix + '-fork';
    await call('chat_fork', { ...address, newName: forkName, revision: appended.revision, through: 0, apply: true });
    const nativeChat = async file_name => (await post(connection, 'chats/get', { avatar_url, file_name })).json();
    const [regular, fork] = await Promise.all([nativeChat(name), nativeChat(forkName)]);
    assert.equal(regular[1].mes, message.text);
    assert.equal(fork[1].mes, message.text);
    assert.equal(fork[0].chat_metadata.world_info, prefix);
    assert.notEqual(fork[0].chat_metadata.integrity, regular[0].chat_metadata.integrity);
    const matches = await call('chat_search', { owner, query: 'lighthouse', limit: 1 });
    assert.equal(matches.total, 2);
    assert.equal(matches.chats[0].matchIndex, 0);

    const chat = [...regular, { name: 'Chat captain', mes: 'I heard you.', is_user: false }];
    await post(connection, 'chats/save', { avatar_url, file_name: name, chat });
    const stale = await connection.client.callTool({
        name: 'chat_message_append', arguments: { ...address, revision: appended.revision, message, apply: true },
    });
    assert.equal(stale.isError, true);
    assert.match(stale.content[0].text, /saved record changed/);
    const current = await call('chat_get', { ...address, offset: 1, limit: 1 });
    assert.equal(current.messages[0].data.mes, 'I heard you.');
    await call('chat_set_default', { ...address, ownerRevision: current.ownerRevision, apply: true });
    const renamed = prefix + '-renamed';
    await call('chat_rename', { ...address, newName: renamed, revision: current.revision, apply: true });
    const card = await (await post(connection, 'characters/get', { avatar_url })).json();
    assert.equal(card.chat, renamed);
    assert.equal((await nativeChat(renamed)).length, 3);

    const group = await (await post(connection, 'groups/create', { name: prefix, members: [avatar_url] })).json();
    const groupOwner = { type: 'group', id: group.id };
    const groupChat = { owner: groupOwner, name: prefix + '-group' };
    assert.equal((await call('chat_group_list', { query: prefix })).groups[0].id, group.id);
    const createdGroup = await call('chat_create', { ...groupChat, apply: true });
    const groupTurn = await call('chat_message_append', {
        ...groupChat, revision: createdGroup.revision, apply: true,
        message: { role: 'assistant', character, text: 'I am here.' },
    });
    const currentGroup = await call('chat_get', groupChat);
    await call('chat_set_default', { ...groupChat, ownerRevision: currentGroup.ownerRevision, apply: true });
    const groupRenamed = prefix + '-group-renamed';
    await call('chat_rename', { ...groupChat, newName: groupRenamed, revision: groupTurn.revision, apply: true });
    const groups = async () => (await (await post(connection, 'groups/all', {})).json()).find(candidate => candidate.id === group.id);
    assert.equal((await groups()).chat_id, groupRenamed);
    assert.ok(!(await groups()).chats.includes(groupChat.name));

    const groupAddress = { owner: groupOwner, name: groupRenamed };
    await call('chat_archive', { ...groupAddress, revision: groupTurn.revision, apply: true });
    assert.ok(!(await groups()).chats.includes(groupRenamed));
    const archives = await call('chat_list', { owner: groupOwner, archived: true });
    assert.equal(archives.chats[0].name, groupRenamed);
    await call('chat_restore', { ...groupAddress, revision: archives.chats[0].revision, apply: true });
    assert.ok((await groups()).chats.includes(groupRenamed));
    const restored = await (await post(connection, 'chats/group/get', { id: groupRenamed })).json();
    assert.equal(restored[1].original_avatar, avatar_url);
    assert.equal(restored[1].mes, 'I am here.');
});

test('a generated turn reopens through the native chat API', {
    skip: !origin || !process.env.SILLY_TAVERN_TEST_GENERATION,
    timeout: 45_000,
}, async t => {
    const { connectSillyTavern } = await import('../examples/connect.mjs');
    const connection = await connectSillyTavern({
        origin, handle: process.env.SILLY_TAVERN_TEST_HANDLE ?? 'default-user',
        password: process.env.SILLY_TAVERN_TEST_PASSWORD,
    });
    t.after(() => connection.client.close());
    const call = callFor(connection);
    const { settings } = await (await post(connection, 'settings/get', {})).json();
    const original = JSON.parse(settings);
    const requests = [];
    const backend = createServer(async (request, response) => {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks));
        requests.push({ path: request.url, body, authorization: request.headers.authorization });
        const choice = body.messages ? { message: { content: 'Chat reply' } } : { text: 'Text reply' };
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify({ choices: [choice] }));
    });
    await new Promise(resolve => backend.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => backend.close(resolve)));
    const endpoint = 'http://127.0.0.1:' + backend.address().port;
    const key = 'api_key_custom';
    const fakeSecret = 'mock-secret-' + randomUUID();
    const { id } = await (await post(connection, 'secrets/write', { key, value: fakeSecret, label: 'MCP test' })).json();
    try {
        await post(connection, 'settings/save', {
            ...original, main_api: 'openai',
            oai_settings: { chat_completion_source: 'custom', custom_url: endpoint + '/v1', custom_model: 'saved-chat-model', openai_max_tokens: 123 },
        });
        const character = 'mcp-generated-' + randomUUID().slice(0, 8);
        const name = 'generation';
        const owner = { type: 'character', name: character };
        const message = 'Hello from the generation test.';
        await call('character_create', { name: character, fields: { name: 'Chat captain' }, apply: true });
        const chat = await call('chat_create', { owner, name, apply: true });
        const result = await call('chat_generate', { owner, name, revision: chat.revision, message, save: true });
        assert.equal(result.saveStatus, 'saved');
        const reopened = await (await post(connection, 'chats/get', { avatar_url: character + '.png', file_name: name })).json();
        assert.deepEqual(reopened.slice(1).map(row => [row.is_user, row.mes]), [[true, message], [false, result.reply]]);
        assert.equal(result.reply, 'Chat reply');
        assert.equal(requests[0].body.model, 'saved-chat-model');
        assert.equal(requests[0].body.max_tokens, 123);
        assert.equal(requests[0].path, '/v1/chat/completions');
        assert.equal(requests[0].authorization, 'Bearer ' + fakeSecret);

        await post(connection, 'settings/save', {
            ...original, main_api: 'textgenerationwebui', amount_gen: 234,
            textgenerationwebui_settings: { type: 'generic', server_urls: { generic: endpoint }, generic_model: 'saved-text-model' },
        });
        const text = await call('chat_generate', { owner, name, revision: result.revision, message });
        assert.equal(text.reply, 'Text reply');
        assert.equal(requests[1].path, '/v1/completions');
        assert.equal(requests[1].body.model, 'saved-text-model');
        assert.equal(requests[1].body.max_tokens, 234);
    } finally {
        await post(connection, 'settings/save', original);
        await post(connection, 'secrets/delete', { key, id });
    }
});
