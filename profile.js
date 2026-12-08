import { lstatSync, mkdirSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import {
    createRecord, decode, encode, filename, listNames, patchFields, readRecord, requireFreeName, updateRecord,
} from './records.js';
import { addLoreEntry, deleteLoreEntry, editLoreEntry, importLorebook, loreEntries, portableLorebook } from './lore.js';
import { readLibraryTags, tagTools } from './tags.js';
import { lifecycleTools } from './lifecycle.js';
import { bindingTools } from './links.js';
import { chatTools } from './chats.js';
import { decodePng, portableQuickReplySet, quickReplyItems, quickReplySets } from './portability.js';

const includes = (value, query) => typeof value === 'string' && value.toLowerCase().includes(query);

function cardTags(data) {
    return Array.isArray(data.tags) ? data.tags.filter(tag => typeof tag === 'string')
        : typeof data.tags === 'string' ? data.tags.split(',').map(tag => tag.trim()).filter(Boolean) : [];
}

function quickReplies(set) {
    if (set?.version !== 2 || !Array.isArray(set.qrList)) {
        throw new Error('Upgrade this Quick Reply set in SillyTavern before editing.');
    }
    return set.qrList;
}

function quickReplyById(set, id) {
    const reply = quickReplies(set).find(item => item.id === id);
    if (!reply) throw new Error('Quick Reply was not found.');
    return reply;
}

function newCard(name, displayName) {
    const date = new Date();
    const common = { name: displayName, description: '', first_mes: '', personality: '', scenario: '', mes_example: '', tags: [] };
    return {
        ...common,
        chat: name + ' - ' + date.toISOString().replaceAll(':', '-'),
        create_date: date.toISOString(),
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            ...common, creator_notes: '', creator: '', character_version: '', system_prompt: '',
            post_history_instructions: '', alternate_greetings: [], extensions: {},
        },
    };
}

const mirroredFields = ['name', 'description', 'first_mes', 'personality', 'scenario', 'mes_example', 'tags'];

function editCharacter(card, fields) {
    const { world, ...patch } = fields;
    const changes = [];
    if (!card.data) {
        const { creator_notes, ...legacy } = patch;
        if (world === undefined && Object.keys(legacy).every(field => mirroredFields.includes(field))) {
            if (creator_notes !== undefined) legacy.creatorcomment = creator_notes;
            return patchFields(card, legacy);
        }

        const { spec, spec_version, data } = newCard('', card.name);
        for (const field of mirroredFields) {
            if (card[field] !== undefined) data[field] = card[field];
        }
        data.tags = cardTags(card);
        data.creator = card.creator ?? '';
        data.creator_notes = card.creatorcomment ?? '';
        data.extensions = { fav: card.fav === true || card.fav === 'true', talkativeness: card.talkativeness ?? 0.5 };
        Object.assign(card, { spec, spec_version, data });
        changes.push({ field: 'spec', after: spec });
    }

    changes.push(...patchFields(card.data, patch));
    const legacy = {};
    for (const field of mirroredFields) {
        if (patch[field] !== undefined) legacy[field] = patch[field];
    }
    if (patch.creator_notes !== undefined) legacy.creatorcomment = patch.creator_notes;
    for (const change of patchFields(card, legacy)) {
        const field = change.field === 'creatorcomment' ? 'creator_notes' : change.field;
        if (!changes.some(change => change.field === field)) changes.push({ ...change, field });
    }
    if (world !== undefined) changes.push(...patchFields(card.data.extensions ??= {}, { world }));
    return changes;
}

function excerpt(value) {
    return typeof value === 'string' ? value.slice(0, 160) : '';
}

function saveCharacter(target, bytes, apply, chatDirectory) {
    if (!apply || !chatDirectory) return createRecord(target, bytes, apply);
    requireFreeName(target);
    let created = false;
    try {
        mkdirSync(chatDirectory, { mode: 0o700 });
        created = true;
    } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        if (!lstatSync(chatDirectory).isDirectory()) throw new Error('The character chat path must be a regular directory.');
    }

    try {
        return createRecord(target, bytes, true);
    } catch (error) {
        if (created) {
            try {
                rmdirSync(chatDirectory);
            } catch (cleanupError) {
                if (cleanupError.code !== 'ENOENT' && cleanupError.code !== 'ENOTEMPTY') throw cleanupError;
            }
        }
        throw error;
    }
}

export function profileTools(directories, png, validateCard, readAvatar, complete) {
    const kinds = {
        character: {
            directory: directories.characters, suffix: '.png', decode: bytes => JSON.parse(png.read(bytes)),
            encode: (card, bytes) => {
                validateCard(card);
                return png.write(bytes, JSON.stringify(card));
            },
        },
        lorebook: { directory: directories.worlds, suffix: '.json', decode },
        quickReply: { directory: directories.quickreplies, suffix: '.json', decode },
    };

    function recordPath(kind, name) {
        const { directory, suffix } = kinds[kind];
        return join(directory, filename(name, suffix));
    }

    function get(kind, name) {
        const record = readRecord(recordPath(kind, name));
        return { name, revision: record.revision, data: kinds[kind].decode(record.bytes) };
    }

    function requireWorld(world) {
        if (world) loreEntries(get('lorebook', world).data);
    }

    function requireFilterTargets(filter) {
        if (!filter) return;
        for (const name of filter.names) get('character', name);
        if (filter.tags.length) {
            const { tags } = readLibraryTags(directories.root);
            if (filter.tags.some(id => !tags.some(tag => tag.id === id))) throw new Error('Library tag not found. Use tag_list to look up IDs.');
        }
    }

    function searchContainers(kind, { name, offset = 0, limit = 50 }, find, property) {
        const { directory, suffix } = kinds[kind];
        const containers = name === undefined ? listNames(directory, suffix) : [name];
        const items = [];
        const unreadable = [];
        let revision;
        let total = 0;
        for (const container of containers) {
            try {
                const record = get(kind, container);
                revision = record.revision;
                for (const item of find(record.data)) {
                    if (total >= offset && items.length < limit) items.push({ name: container, revision, ...item });
                    total++;
                }
            } catch (error) {
                if (name !== undefined) throw error;
                unreadable.push(container);
            }
        }
        return {
            ...(name !== undefined && { name, revision }), total, [property]: items,
            ...(unreadable.length && { unreadableCount: unreadable.length, unreadable: unreadable.slice(0, 100) }),
        };
    }

    function editJson(kind, name, revision, apply, edit) {
        return updateRecord(recordPath(kind, name), revision, apply, bytes => {
            const data = decode(bytes);
            const result = edit(data);
            return { ...result, bytes: result.changes.length ? encode(data) : bytes };
        });
    }

    function libraryTags() {
        if (directories.root) {
            try {
                return readLibraryTags(directories.root);
            } catch (error) {
                if (error.code !== 'ENOENT') throw error;
            }
        }
        return { tags: [], tagMap: {} };
    }

    return {
        ...tagTools(directories),
        ...lifecycleTools(directories, kinds),
        ...bindingTools(directories, get),
        ...chatTools(directories, kinds.character, complete),
        get,

        list(kind, { query = '', offset = 0, limit = 50, tagIds = [], includeDetails = false }) {
            const { directory, suffix } = kinds[kind];
            const names = listNames(directory, suffix);
            const filter = query.toLowerCase();
            if (kind !== 'character' || (!filter && !tagIds.length && !includeDetails)) {
                const matches = names.filter(name => includes(name, filter));
                return { names: matches.slice(offset, offset + limit), total: matches.length };
            }

            const { tagMap, tags } = libraryTags();
            const knownTags = new Map(tags.map(tag => [tag.id, tag.name]));
            for (const id of tagIds) {
                if (!knownTags.has(id)) throw new Error('Library tag not found. Use tag_list to look up IDs.');
            }
            const matches = [];
            for (const name of names) {
                const assigned = tagMap[name + suffix] ?? [];
                if (!tagIds.every(id => assigned.includes(id))) continue;
                const libraryTags = assigned.filter(id => knownTags.has(id)).map(id => ({ id, name: knownTags.get(id) }));
                let details = { name, libraryTags };
                try {
                    const { data: card } = get(kind, name);
                    const data = card.data ?? card;
                    details = {
                        ...details,
                        displayName: data.name ?? card.name,
                        creator: data.creator ?? card.creator,
                        cardTags: cardTags(data.tags === undefined ? card : data),
                    };
                } catch {
                    // A broken card stays discoverable by its filename and library tags.
                }
                if ([name, details.displayName, details.creator, ...(details.cardTags ?? []), ...libraryTags.map(tag => tag.name)]
                    .some(value => includes(value, filter))) matches.push(details);
            }
            const page = matches.slice(offset, offset + limit);
            return { names: page.map(character => character.name), characters: page, total: matches.length };
        },

        createCharacter({ name, fields, avatarPng, apply = false }) {
            const target = recordPath('character', name);
            requireWorld(fields.world);
            const card = newCard(name, fields.name);
            editCharacter(card, fields);
            validateCard(card);
            const bytes = png.write(avatarPng === undefined ? readAvatar() : decodePng(avatarPng), JSON.stringify(card));
            const { name: displayName, tags, extensions } = card.data;
            const chatDirectory = directories.chats && join(directories.chats, name);
            return { name, displayName, tags, world: extensions.world ?? '', ...saveCharacter(target, bytes, apply, chatDirectory) };
        },

        importCharacter({ name, source, world, apply = false }) {
            const target = recordPath('character', name);
            requireFreeName(target);
            requireWorld(world);
            const avatar = source.format === 'png' ? decodePng(source.base64)
                : source.avatarPng ? decodePng(source.avatarPng) : readAvatar();
            const card = source.format === 'png' ? kinds.character.decode(avatar) : structuredClone(source.data);
            const data = card.data ?? card;
            if (typeof data.name !== 'string' || !data.name.trim()
                || (card.data && (typeof data !== 'object' || Array.isArray(data)))
                || (data.extensions && (typeof data.extensions !== 'object' || Array.isArray(data.extensions)))) {
                throw new Error('The imported card needs a display name and valid character metadata.');
            }
            const archivedWorld = data.extensions?.world;
            const local = newCard(name, data.name);
            Object.assign(card, { chat: local.chat, create_date: local.create_date, fav: false });
            delete card.json_data;
            const { extensions } = card.data ?? card;
            if (extensions) {
                delete extensions.world;
                extensions.fav = false;
            }
            if (world || !card.data) editCharacter(card, { world: world ?? '' });
            const bytes = kinds.character.encode(card, avatar);
            const chatDirectory = directories.chats && join(directories.chats, name);
            return {
                name, displayName: data.name, world: world ?? '', sourceWorld: archivedWorld ?? '',
                embeddedLore: Array.isArray(data.character_book?.entries),
                ...saveCharacter(target, bytes, apply, chatDirectory),
            };
        },

        updateCharacter({ name, revision, fields, apply }) {
            return updateRecord(recordPath('character', name), revision, apply, bytes => {
                const card = kinds.character.decode(bytes);
                requireWorld(fields.world);
                const changes = editCharacter(card, fields);
                if (!changes.length) return { bytes, changes };

                validateCard(card);
                return { bytes: png.write(bytes, JSON.stringify(card)), changes };
            });
        },

        exportCharacter({ name, format = 'json' }) {
            const record = readRecord(recordPath('character', name));
            const card = kinds.character.decode(record.bytes);
            delete card.chat;
            delete card.json_data;
            card.fav = false;
            if (card.data?.extensions) {
                const { world } = card.data.extensions;
                if (world) {
                    try {
                        card.data.character_book = portableLorebook(get('lorebook', world).data, world);
                    } catch (error) {
                        if (error.code !== 'ENOENT') throw error;
                    }
                }
                card.data.extensions.fav = false;
            }
            const fileName = name + (format === 'png' ? '.png' : '.json');
            if (format === 'json') return { filename: fileName, data: card };
            const contents = png.write(record.bytes, JSON.stringify(card)).toString('base64');
            return { filename: fileName, mimeType: 'image/png', base64: contents };
        },

        createLorebook({ name, apply = false }) {
            return { name, ...createRecord(recordPath('lorebook', name), encode({ entries: {} }), apply) };
        },

        importLorebook({ name, data, apply = false }) {
            const book = importLorebook(data);
            const filters = Object.values(book.entries).map(entry => entry.characterFilter).filter(Boolean);
            const tagIds = new Set(filters.flatMap(filter => filter.tags ?? []));
            const characters = new Set(filters.flatMap(filter => filter.names ?? []));
            const knownTags = new Set(tagIds.size ? libraryTags().tags.map(tag => tag.id) : []);
            const knownCharacters = new Set(characters.size ? listNames(directories.characters, '.png') : []);
            return {
                name, entryCount: Object.keys(book.entries).length,
                unresolvedTagIds: [...tagIds].filter(id => !knownTags.has(id)),
                unresolvedCharacters: [...characters].filter(character => !knownCharacters.has(character)),
                ...createRecord(recordPath('lorebook', name), encode(book), apply),
            };
        },

        exportLorebook({ name, format = 'native' }) {
            const { data } = get('lorebook', name);
            return { filename: name + '.json', data: format === 'portable' ? portableLorebook(data, name) : data };
        },

        getLoreEntry({ name, id }) {
            const { data, revision } = get('lorebook', name);
            const entries = loreEntries(data);
            if (!Object.hasOwn(entries, id)) throw new Error('Lore entry was not found.');
            return { name, id, revision, data: entries[id] };
        },

        searchLore(args) {
            const { query = '', includeContent = false } = args;
            const filter = query.toLowerCase();
            return searchContainers('lorebook', args, function* (data) {
                for (const [id, entry] of Object.entries(loreEntries(data))) {
                    const terms = [entry.comment, entry.key, entry.keysecondary, includeContent ? entry.content : undefined].flat();
                    if (filter && !terms.some(value => includes(value, filter))) continue;
                    yield {
                        id: Number(id), title: entry.comment, keys: entry.key, secondaryKeys: entry.keysecondary,
                        disabled: !!entry.disable, excerpt: excerpt(entry.content),
                    };
                }
            }, 'entries');
        },

        updateLore({ name, id, revision, fields, apply }) {
            requireFilterTargets(fields.characterFilter);
            return editJson('lorebook', name, revision, apply, book => editLoreEntry(book, id, fields));
        },

        createLoreEntry({ name, revision, fields, apply }) {
            requireFilterTargets(fields.characterFilter);
            return editJson('lorebook', name, revision, apply, book => addLoreEntry(book, fields));
        },

        deleteLoreEntry({ name, id, revision, apply }) {
            return editJson('lorebook', name, revision, apply, book => deleteLoreEntry(book, id));
        },

        createQuickReplySet({ name, fields = {}, apply = false }) {
            const target = recordPath('quickReply', name);
            requireFreeName(target);
            if (quickReplySets(directories.quickreplies).some(set => set.name === name)) {
                throw new Error('A Quick Reply set with the requested name already exists.');
            }
            const set = { version: 2, name, qrList: [], idIndex: 0, ...fields };
            return { name, ...createRecord(target, encode(set), apply) };
        },

        importQuickReplySet({ name, data, apply = false }) {
            const target = recordPath('quickReply', name);
            requireFreeName(target);
            const knownSets = new Set(quickReplySets(directories.quickreplies).map(set => set.name));
            if (knownSets.has(name)) throw new Error('A Quick Reply set with the requested name already exists.');
            const { set, unresolved } = portableQuickReplySet(data, name, knownSets);
            return {
                name, replyCount: set.qrList.length, unresolvedContextSets: unresolved,
                ...createRecord(target, encode(set), apply),
            };
        },

        exportQuickReplySet({ name }) {
            return { filename: name + '.json', data: get('quickReply', name).data };
        },

        updateQuickReplySet({ name, revision, fields, apply }) {
            return editJson('quickReply', name, revision, apply, set => {
                quickReplies(set);
                return { changes: patchFields(set, fields) };
            });
        },

        getQuickReply({ name, id }) {
            const { data, revision } = get('quickReply', name);
            const reply = quickReplyItems(data).find(item => item.id === id);
            if (!reply) throw new Error('Quick Reply was not found.');
            return { name, id, revision, data: reply };
        },

        searchQuickReplies(args) {
            const { query = '', includeContent = false } = args;
            const filter = query.toLowerCase();
            return searchContainers('quickReply', args, function* (data) {
                for (const reply of quickReplyItems(data)) {
                    const terms = [reply.label, reply.title, includeContent ? reply.message : undefined];
                    if (filter && !terms.some(value => includes(value, filter))) continue;
                    yield { id: reply.id, label: reply.label, title: reply.title, excerpt: excerpt(reply.message) };
                }
            }, 'replies');
        },

        createQuickReply({ name, revision, fields, apply }) {
            return editJson('quickReply', name, revision, apply, set => {
                const replies = quickReplies(set);
                const id = Math.max(set.idIndex || 0, replies.reduce((max, reply) => Math.max(max, reply.id), 0)) + 1;
                if (!Number.isSafeInteger(id)) throw new Error('No Quick Reply ID is available.');
                const reply = { id, label: '', title: '', message: '', contextList: [], preventAutoExecute: true, ...fields };
                replies.push(reply);
                set.idIndex = id;
                return { id, changes: [{ field: 'reply', after: reply }] };
            });
        },

        updateQuickReply({ name, id, revision, fields, apply }) {
            return editJson('quickReply', name, revision, apply, set => ({
                changes: patchFields(quickReplyById(set, id), fields),
            }));
        },

        deleteQuickReply({ name, id, revision, apply }) {
            return editJson('quickReply', name, revision, apply, set => {
                const reply = quickReplyById(set, id);
                set.qrList.splice(set.qrList.indexOf(reply), 1);
                set.idIndex = Math.max(set.idIndex || 0, id);
                return { id, changes: [{ field: 'reply', before: reply }] };
            });
        },
    };
}
