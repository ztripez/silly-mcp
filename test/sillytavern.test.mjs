import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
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
