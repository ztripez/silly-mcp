import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { decode, encode, filename, listNames, patchFields, readRecord, updateRecord } from './records.js';

function loreTagReferences(directory, id) {
    if (!directory) return [];
    return listNames(directory, '.json').flatMap(name => {
        const book = decode(readRecord(join(directory, filename(name, '.json'))).bytes);
        const ids = new Set();
        for (const [key, entry] of Object.entries(book.entries ?? {})) {
            if (entry?.characterFilter?.tags?.includes(id)) ids.add(Number(key));
        }
        for (const entry of book.originalData?.entries ?? []) {
            if (entry?.character_filter?.tags?.includes(id)) ids.add(Number(entry.uid ?? entry.id));
        }
        return [...ids].map(entryId => ({ name, id: entryId }));
    });
}

const isTagId = id => typeof id === 'string' || (Number.isSafeInteger(id) && id >= 0);

export function readSettings(root) {
    const record = readRecord(join(root, 'settings.json'));
    const settings = decode(record.bytes);
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
        throw new Error('The saved profile settings are invalid.');
    }
    return { settings, revision: record.revision };
}

function tagSettings(settings) {
    const { tags = [], tag_map: tagMap = {} } = settings;
    if (!Array.isArray(tags) || !tags.every(tag => isTagId(tag?.id) && typeof tag.name === 'string')
        || !tagMap || typeof tagMap !== 'object' || Array.isArray(tagMap)
        || !Object.values(tagMap).every(ids => Array.isArray(ids) && ids.every(isTagId))) {
        throw new Error('The saved library tags are invalid.');
    }
    return { tags, tagMap };
}

export function readLibraryTags(root) {
    const { settings, revision } = readSettings(root);
    return { revision, ...tagSettings(settings) };
}

function findTag(tags, id) {
    const tag = tags.find(tag => tag.id === id);
    if (!tag) throw new Error('Library tag not found. Use tag_list to look up IDs.');
    return tag;
}

function requireFreeTagName(tags, name, id) {
    if (tags.some(tag => tag.id !== id && tag.name.trim().toLowerCase() === name.toLowerCase())) {
        throw new Error('A library tag with that name already exists.');
    }
}

export function tagTools(directories) {
    function editTags(revision, apply, edit) {
        return updateRecord(join(directories.root, 'settings.json'), revision, apply, bytes => {
            const settings = decode(bytes);
            const { tags, tagMap } = tagSettings(settings);
            const result = edit(tags, tagMap);
            return {
                ...result,
                bytes: result.changes.length && !result.blocked ? encode({ ...settings, tags, tag_map: tagMap }) : bytes,
            };
        });
    }

    return {
        listTags({ query = '', offset = 0, limit = 50 }) {
            const { tags, revision } = readLibraryTags(directories.root);
            const matches = tags.filter(tag => tag.name.toLowerCase().includes(query.toLowerCase()));
            return { tags: matches.slice(offset, offset + limit), total: matches.length, revision };
        },

        createTag({ revision, apply = false, fields }) {
            return editTags(revision, apply, tags => {
                requireFreeTagName(tags, fields.name);
                const tag = {
                    folder_type: 'NONE',
                    filter_state: 'UNDEFINED',
                    sort_order: tags.reduce((max, tag) => Math.max(max, Number(tag.sort_order) || 0), 0) + 1,
                    color: '',
                    color2: '',
                    is_hidden_on_character_card: false,
                    ...fields,
                };
                if (apply) Object.assign(tag, { id: randomUUID(), create_date: Date.now() });
                tags.push(tag);
                return { tag, changes: [{ field: 'tag', after: tag }] };
            });
        },

        updateTag({ id, revision, apply, fields }) {
            return editTags(revision, apply, tags => {
                const tag = findTag(tags, id);
                if (fields.name !== undefined) requireFreeTagName(tags, fields.name, id);
                return { tag, changes: patchFields(tag, fields) };
            });
        },

        tagReferences({ id, offset = 0, limit = 50 }) {
            const references = loreTagReferences(directories.worlds, id);
            return { id, total: references.length, references: references.slice(offset, offset + limit) };
        },

        deleteTag({ id, revision, apply }) {
            return editTags(revision, apply, (tags, tagMap) => {
                const tag = findTag(tags, id);
                const entities = Object.keys(tagMap).filter(key => tagMap[key].includes(id));
                const references = loreTagReferences(directories.worlds, id);
                for (const key of entities) tagMap[key] = tagMap[key].filter(tagId => tagId !== id);
                tags.splice(tags.indexOf(tag), 1);
                return {
                    entities, blocked: references.length > 0, referenceCount: references.length,
                    references: references.slice(0, 100), changes: [{ field: 'tag', before: tag }],
                };
            });
        },

        updateCharacterTags({ name, revision, apply, add = [], remove = [] }) {
            const avatar = filename(name, '.png');
            readRecord(join(directories.characters, avatar));
            const removals = new Set(remove);
            if (add.some(id => removals.has(id))) throw new Error('A tag cannot be added and removed in the same edit.');
            return editTags(revision, apply, (tags, tagMap) => {
                for (const id of add) findTag(tags, id);
                const before = tagMap[avatar] ?? [];
                const after = [...before.filter(id => !removals.has(id))];
                for (const id of add) {
                    if (!after.includes(id)) after.push(id);
                }
                const changes = patchFields({ tagIds: before }, { tagIds: after });
                if (changes.length) tagMap[avatar] = after;
                return { name, tagIds: after, changes };
            });
        },
    };
}
