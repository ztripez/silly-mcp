import { saveSettings } from '/script.js';
import { addTagsToEntity } from '/scripts/tags.js';
import {
    createWorldInfoEntry, selected_world_info, world_info, worldInfoCache,
} from '/scripts/world-info.js';
import { QuickReply } from '/scripts/extensions/quick-reply/src/QuickReply.js';
import { QuickReplySet } from '/scripts/extensions/quick-reply/src/QuickReplySet.js';
import {
    cardFields, equal, findName, loreFields, requireUnchanged, scriptFields,
} from './models.js';

export const context = () => SillyTavern.getContext();

async function post(path, body = {}) {
    const multipart = body instanceof FormData;
    const response = await fetch('/api/' + path, {
        method: 'POST',
        headers: context().getRequestHeaders({ omitContentType: multipart }),
        body: multipart ? body : JSON.stringify(body),
        cache: 'no-store',
    });
    if (!response.ok) {
        const problem = await response.json().catch(() => null);
        const reason = problem?.error || problem?.message || response.statusText;
        throw new Error(`${path} failed (${response.status})${reason ? `: ${reason}` : ''}.`);
    }
    return response;
}

const json = async (path, body) => (await post(path, body)).json();

export const getCards = () => json('characters/all');
export const getCard = avatar_url => json('characters/get', { avatar_url });
export const getWorldNames = async () => (await json('worldinfo/list')).map(book => book.file_id);
export const getWorld = name => json('worldinfo/get', { name });
const getSettings = () => json('settings/get');
const getSavedSets = async () => (await getSettings()).quickReplyPresets ?? [];

export function cardTags(card) {
    const { tags, tagMap } = context();
    const assigned = tagMap[card.avatar] ?? [];
    return [...new Set([...(card.data?.tags ?? []), ...tags.filter(tag => assigned.includes(tag.id)).map(tag => tag.name)])];
}

export async function saveCard(avatar, before, after) {
    const card = await getCard(avatar);
    const current = cardFields(card);
    requireUnchanged(before, current, 'This character');
    if (Object.values(after).includes('__@@UNSET@@__')) {
        throw new Error('That value is reserved by the SillyTavern character editor.');
    }

    const changed = Object.fromEntries(Object.entries(after).filter(([key, value]) => !equal(before[key], value)));
    const { world, alternate_greetings, ...fields } = changed;
    const patch = {
        ...fields,
        data: {
            ...fields,
            ...(Object.hasOwn(changed, 'alternate_greetings') ? { alternate_greetings } : {}),
            ...(Object.hasOwn(changed, 'world') ? { extensions: { world } } : {}),
        },
    };
    const result = await json('characters/merge-attributes', {
        avatars: [avatar],
        data: patch,
    });
    if (!result.updated?.includes(avatar)) throw new Error('SillyTavern could not save this character.');
    await context().getCharacters();
    const refreshed = context().characters.findIndex(character => character.avatar === avatar);
    if (refreshed >= 0) {
        await context().eventSource.emit(context().eventTypes.CHARACTER_EDITED, {
            detail: { id: refreshed, character: context().characters[refreshed] },
        });
    }
}

export async function importCard(file) {
    const format = file.name.split('.').at(-1).toLowerCase();
    if (!['png', 'json'].includes(format)) throw new Error('Choose a PNG or JSON character card.');
    const form = new FormData();
    form.append('avatar', file);
    form.append('file_type', format);
    form.append('user_name', context().name1);
    const result = await json('characters/import', form);
    if (!result.file_name) throw new Error('SillyTavern could not import this character card.');
    await context().getCharacters();
    return result.file_name + '.png';
}

export async function duplicateCard(avatar_url) {
    const result = await json('characters/duplicate', { avatar_url });
    if (!result.path) throw new Error('SillyTavern could not duplicate this character card.');
    await context().getCharacters();
    return result.path;
}

export async function exportCard(avatar_url, format) {
    return (await post('characters/export', { avatar_url, format })).blob();
}

export async function tagCards(avatars, tag, reviewed) {
    const { tags, tagMap } = context();
    const liveTag = tags.find(item => item.id === tag.id);
    requireUnchanged(tag.name, liveTag?.name, 'This tag');

    const current = await getCards();
    const known = new Set(current.map(card => card.avatar));
    const applicable = avatars.filter(avatar => known.has(avatar) && reviewed.has(avatar));
    const pending = applicable.filter(avatar => !(tagMap[avatar] ?? []).includes(tag.id));
    if (pending.length) {
        addTagsToEntity(liveTag, pending);
        await saveSettings();
    }

    const { settings } = await getSettings();
    const saved = JSON.parse(settings).tag_map ?? {};
    return avatars.map(avatar => {
        if (!known.has(avatar)) return [avatar, 'Character no longer exists'];
        if (!reviewed.has(avatar)) return [avatar, 'Already tagged at preview'];
        if ((saved[avatar] ?? []).includes(tag.id)) return [avatar, 'Tag saved'];
        return [avatar, 'Tag was not confirmed on disk'];
    });
}

export function booksForCard(card) {
    const primary = card.data?.extensions?.world;
    const basename = card.avatar.replace(/\.png$/i, '');
    const extra = world_info.charLore?.find(item => item.name === basename)?.extraBooks ?? [];
    return [...new Set([primary, ...extra].filter(Boolean))];
}

export function worldUses(name, cards) {
    const { powerUserSettings, chatMetadata } = context();
    const personas = Object.entries(powerUserSettings.persona_descriptions ?? {})
        .filter(([, persona]) => persona?.lorebook === name)
        .map(([id]) => powerUserSettings.personas?.[id] ?? id);
    if (powerUserSettings.persona_description_lorebook === name && !personas.length) personas.push('Active persona');
    return {
        cards: cards.filter(card => booksForCard(card).includes(name)),
        labels: [
            ...(selected_world_info.includes(name) ? ['Global World Info'] : []),
            ...(chatMetadata?.world_info === name ? ['Active chat'] : []),
            ...personas.map(persona => `Persona: ${persona}`),
        ],
    };
}

export async function saveWorld(name, data, { refreshList = false } = {}) {
    await post('worldinfo/edit', { name, data });
    worldInfoCache.set(name, structuredClone(data));
    if (refreshList) await context().updateWorldInfoList();
    context().reloadWorldInfoEditor(name);
    await context().eventSource.emit(context().eventTypes.WORLDINFO_UPDATED, name, data);
}

export async function currentWorld(name, before) {
    if (!(await getWorldNames()).includes(name)) throw new Error('This lorebook was removed. Refresh the list.');
    const current = await getWorld(name);
    requireUnchanged(before, current, 'This lorebook');
    return current;
}

export function patchLore(data, id, fields) {
    const entry = id === null ? createWorldInfoEntry('', data) : data.entries[id];
    if (!entry) throw new Error('This lore entry is unavailable.');
    Object.assign(entry, fields);
    const original = data.originalData?.entries?.find(item => (item.uid ?? item.id) === entry.uid);
    if (original) {
        const keys = {
            comment: 'comment', content: 'content', key: 'keys', keysecondary: 'secondary_keys',
            order: 'insertion_order', selective: 'selective', constant: 'constant',
        };
        for (const [field, key] of Object.entries(keys)) {
            if (Object.hasOwn(fields, field)) original[key] = fields[field];
        }
        if (Object.hasOwn(fields, 'disable')) original.enabled = !fields.disable;
        if (Object.hasOwn(fields, 'automationId')) {
            original.extensions ??= {};
            original.extensions.automation_id = fields.automationId;
        }
    }
    return String(entry.uid);
}

export function removeLore(data, id) {
    const uid = data.entries[id].uid;
    delete data.entries[id];
    if (Array.isArray(data.originalData?.entries)) {
        data.originalData.entries = data.originalData.entries.filter(entry => (entry.uid ?? entry.id) !== uid);
    }
}

export function bulkLoreChanges(data, ids, disable) {
    return ids.filter(id => loreFields(data.entries[id]).disable !== disable);
}

export const quickReplies = () => globalThis.quickReplyApi;
const setData = set => set ? JSON.parse(JSON.stringify(set)) : undefined;

export function getSets() {
    const api = quickReplies();
    return api?.listSets().map(name => setData(api.getSetByName(name))) ?? [];
}

export function scriptAssignments(name) {
    const api = quickReplies();
    const assignments = [];
    if (api.listGlobalSets().includes(name)) assignments.push('Global');
    if (api.listChatSets().includes(name)) assignments.push('Active chat');
    const { characters } = context();
    for (const [avatar, config] of Object.entries(api.settings.characterConfigs ?? {})) {
        if (config.setList.some(link => link.set?.name === name)) {
            assignments.push(`Character: ${characters.find(card => card.avatar === avatar)?.name ?? avatar}`);
        }
    }
    return assignments;
}

export async function inspectSet(name) {
    const live = setData(quickReplies().getSetByName(name));
    const saved = (await getSavedSets()).find(set => set.name === name);
    return { live, saved };
}

export async function installSet(data) {
    const names = [...quickReplies().listSets(), ...(await getSavedSets()).map(set => set.name)];
    if (findName(names, data.name)) throw new Error('That Quick Reply set name already exists.');

    await post('quick-replies/save', data);
    const { qrList, ...fields } = data;
    const set = QuickReplySet.from(fields);
    QuickReplySet.list.push(set);
    set.qrList = qrList.map(reply => QuickReply.from(structuredClone(reply)));
    set.init();
    quickReplies().settingsUi.rerender();
}

export async function assertCurrentSet(name, before) {
    const current = await inspectSet(name);
    requireUnchanged(before, current, 'This Quick Reply set');
    if (current.saved?.version === 2) {
        const { qrList, ...fields } = structuredClone(current.saved);
        const savedSet = QuickReplySet.from(fields);
        savedSet.qrList = qrList.map(reply => QuickReply.from(reply));
        if (!equal(setData(savedSet), current.live)) {
            throw new Error('The saved Quick Reply set differs from this tab. Reload SillyTavern before continuing.');
        }
    }
}

export async function saveReply(name, id, before, after) {
    const api = quickReplies();
    await assertCurrentSet(name, before);
    const set = api.getSetByName(name);
    const { label, ...fields } = after;
    const reply = id === null
        ? api.createQuickReply(name, label, fields)
        : api.updateQuickReply(name, id, { ...fields, newLabel: label });
    await set.save();
    const saved = (await getSavedSets()).find(item => item.name === name);
    const persisted = saved?.qrList?.find(item => item.id === reply.id);
    if (!persisted || !equal(after, scriptFields(persisted))) {
        throw new Error('The Quick Reply save could not be confirmed. Reload SillyTavern to check the saved version.');
    }
    return reply.id;
}

export function matchingScripts(automationId) {
    if (!automationId) return [];
    return getSets().flatMap(set => set.qrList
        .filter(reply => reply.automationId === automationId)
        .map(reply => ({ name: set.name, id: reply.id, label: reply.label })));
}
