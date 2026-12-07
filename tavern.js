import { saveSettings } from '/script.js';
import { addTagsToEntity } from '/scripts/tags.js';
import {
    charSetAuxWorlds, checkWorldInfo, createWorldInfoEntry, openWorldInfoEditor,
    selected_world_info, world_info, world_info_include_names, worldInfoCache,
} from '/scripts/world-info.js';
import { NOTE_MODULE_NAME } from '/scripts/authors-note.js';
import { QuickReplyConfig } from '/scripts/extensions/quick-reply/src/QuickReplyConfig.js';
import { QuickReplySetLink } from '/scripts/extensions/quick-reply/src/QuickReplySetLink.js';
import { automationFindings, missingAssignments } from './library.js';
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
export const persistedProfileSettings = async () => JSON.parse((await getSettings()).settings);
const getSavedSets = async () => (await getSettings()).quickReplyPresets ?? [];

const mcpSettingsPath = 'plugins/silly-mcp/settings';

export async function getMcpSettings() {
    const response = await fetch('/api/' + mcpSettingsPath, { cache: 'no-store' });
    if (response.status === 403) throw new Error('Sign in as a SillyTavern administrator to manage MCP settings.');
    if (response.status === 404) throw new Error('Install and enable the SillyTavern MCP server plugin to manage its settings.');
    if (!response.ok) throw new Error('MCP settings could not be loaded. Check the SillyTavern server logs.');
    return response.json();
}

export const saveMcpSettings = settings => json(mcpSettingsPath, settings);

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
    return [...new Set([primary, ...auxiliaryBooks(card.avatar)].filter(Boolean))];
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

export function auxiliaryBooks(avatar) {
    return [...(world_info.charLore?.find(item => item.name === avatar.replace(/\.png$/i, ''))?.extraBooks ?? [])];
}

export async function saveAuxiliaryBooks(avatar, before, after) {
    await getCard(avatar);
    const available = await getWorldNames();
    if (after.some(name => !before.includes(name) && !available.includes(name))) {
        throw new Error('An added lorebook is no longer available.');
    }
    requireUnchanged(before, auxiliaryBooks(avatar), 'Additional lorebooks');
    if (context().menuType === 'create') throw new Error('Close the SillyTavern character creation form before editing linked lore.');
    charSetAuxWorlds(avatar.replace(/\.png$/i, ''), after);
    await saveSettings();
    const settings = JSON.parse((await getSettings()).settings);
    const saved = settings.world_info_settings?.world_info?.charLore
        ?.find(item => item.name === avatar.replace(/\.png$/i, ''))?.extraBooks ?? [];
    if (!equal(saved, after)) throw new Error('The saved lore links could not be confirmed.');
}

export async function inspectLibrary() {
    const [cards, names, response] = await Promise.all([getCards(), getWorldNames(), getSettings()]);
    const books = [];
    const failed = [];
    for (const name of names) {
        try {
            const { entries } = await getWorld(name);
            if (!entries || typeof entries !== 'object') throw new Error('Invalid entries.');
            books.push([name, entries]);
        } catch {
            failed.push(name);
        }
    }
    const sets = response.quickReplyPresets ?? [];
    const config = JSON.parse(response.settings).extension_settings?.quickReplyV2;
    const assignments = missingAssignments(config, context().chatMetadata?.quickReply,
        new Set(sets.map(set => set.name)), cards);

    return {
        cards: cards.flatMap(card => booksForCard(card).filter(name => !names.includes(name)).map(name => ({ card, name }))),
        assignments,
        automations: automationFindings(books, sets),
        failed,
    };
}

export function assignmentTargets() {
    const { characters, getCurrentChatId } = context();
    return [
        ['global', 'Global'],
        ...(getCurrentChatId() ? [['chat', 'Active chat']] : []),
        ...characters.map(card => [card.avatar, card.name]),
    ];
}

function assignmentConfig(target) {
    const settings = quickReplies().settings;
    if (target === 'global') return settings.config;
    if (target === 'chat') return settings.chatConfig;
    return Object.hasOwn(settings.characterConfigs, target) ? settings.characterConfigs[target] : undefined;
}

export function assignmentState(name, target) {
    const { getCurrentChatId, characters, characterId, groupId, chatMetadata } = context();
    const config = assignmentConfig(target);
    const chatAssigned = target === 'chat' && chatMetadata?.quickReply?.setList?.some(link => link.set === name);
    return {
        assigned: config?.setList.some(link => link.set?.name === name) ?? Boolean(chatAssigned),
        chat: target === 'chat' ? [getCurrentChatId(), groupId ?? characters[characterId]?.avatar] : null,
    };
}

export async function changeAssignment(name, target, before) {
    requireUnchanged(before, assignmentState(name, target), 'This Quick Reply assignment');
    if (!assignmentTargets().some(([id]) => id === target)) throw new Error('The assignment target is no longer available.');
    const api = quickReplies();
    const set = api.getSetByName(name);
    if (!set || !(await getSavedSets()).some(item => item.name === name)) {
        throw new Error('This Quick Reply set is no longer available.');
    }
    requireUnchanged(before, assignmentState(name, target), 'This Quick Reply assignment');

    const settings = api.settings;
    let config = assignmentConfig(target);
    if (!config) {
        if (target === 'chat') {
            config = QuickReplyConfig.from({ ...structuredClone(context().chatMetadata.quickReply ?? {}), scope: 'chat' });
            settings.chatConfig = config;
        } else {
            config = QuickReplyConfig.from({ scope: 'character', setList: [] });
            settings.hookConfig(config);
            settings.characterConfigs[target] = config;
        }
    }
    if (before.assigned) {
        config.setList = config.setList.filter(link => link.set !== set);
    } else {
        const link = QuickReplySetLink.from({ set: name, isVisible: true });
        config.hookQuickReplyLink(link);
        config.setList.push(link);
    }
    api.settingsUi.rerender();
    if (target === 'chat') {
        context().chatMetadata.quickReply = config.toJSON();
        await context().saveMetadata();
        settings.onSave?.();
    } else {
        // Persist profile assignments without rewriting the active chat metadata.
        context().extensionSettings.quickReplyV2 = settings.toJSON();
        settings.onSave?.();
        await saveSettings();
        const saved = JSON.parse((await getSettings()).settings).extension_settings?.quickReplyV2;
        const links = target === 'global' ? saved?.config : saved?.characterConfigs?.[target];
        if ((links?.setList.some(link => link.set === name) ?? false) === before.assigned) {
            throw new Error('The saved Quick Reply assignment could not be confirmed.');
        }
    }
}

export { openWorldInfoEditor };

const placements = ['Before character', 'After character', 'Top of Author’s Note', 'Bottom of Author’s Note',
    'At chat depth', 'Top of examples', 'Bottom of examples', 'Outlet'];

export async function previewWorldActivation(messages, includeHistory) {
    const { chat, getCurrentChatId, getCharacterCardFields, maxContext, extensionPrompts, name1 } = context();
    if (!getCurrentChatId()) throw new Error('Open a chat to preview its World Info settings.');
    if (document.body.dataset.generating === 'true') throw new Error('Wait for generation to finish before previewing.');
    const history = includeHistory ? chat.filter(message => !message.is_system).map(message =>
        world_info_include_names ? `${message.name}: ${message.mes}` : message.mes) : [];
    const sample = messages.map(message => world_info_include_names ? `${name1}: ${message}` : message);
    const { persona, description, personality, charDepthPrompt, scenario, creatorNotes } = getCharacterCardFields();
    const noteBefore = extensionPrompts[NOTE_MODULE_NAME];

    try {
        const result = await checkWorldInfo([...history, ...sample].reverse(), maxContext, true, {
            personaDescription: persona, characterDescription: description, characterPersonality: personality,
            characterDepthPrompt: charDepthPrompt, scenario, creatorNotes, trigger: 'normal',
        });
        return [...result.allActivatedEntries].map(entry => ({
            book: entry.world, uid: String(entry.uid), name: entry.comment || `Entry #${entry.uid}`,
            placement: entry.position === 4 ? `At chat depth ${entry.depth ?? 4}`
                : entry.position === 7 ? `Outlet: ${entry.outletName || 'Unnamed'}`
                    : placements[entry.position] ?? 'Default placement',
        }));
    } finally {
        if (noteBefore === undefined) delete extensionPrompts[NOTE_MODULE_NAME];
        else extensionPrompts[NOTE_MODULE_NAME] = noteBefore;
    }
}
