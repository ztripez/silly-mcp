import { patchFields } from './records.js';

const entryFields = {
    key: 'keys', keysecondary: 'secondary_keys', comment: 'comment', content: 'content',
    constant: 'constant', selective: 'selective', order: 'insertion_order', characterFilter: 'character_filter',
};
const extensionFields = {
    position: 'position', probability: 'probability', useProbability: 'useProbability',
    depth: 'depth', role: 'role', selectiveLogic: 'selectiveLogic', automationId: 'automation_id',
    excludeRecursion: 'exclude_recursion', preventRecursion: 'prevent_recursion',
    delayUntilRecursion: 'delay_until_recursion', group: 'group', groupOverride: 'group_override',
    groupWeight: 'group_weight', scanDepth: 'scan_depth', caseSensitive: 'case_sensitive',
    matchWholeWords: 'match_whole_words', useGroupScoring: 'use_group_scoring', vectorized: 'vectorized',
    sticky: 'sticky', cooldown: 'cooldown', delay: 'delay', outletName: 'outlet_name',
    matchPersonaDescription: 'match_persona_description', matchCharacterDescription: 'match_character_description',
    matchCharacterPersonality: 'match_character_personality', matchCharacterDepthPrompt: 'match_character_depth_prompt',
    matchScenario: 'match_scenario', matchCreatorNotes: 'match_creator_notes', displayIndex: 'display_index',
    triggers: 'triggers', ignoreBudget: 'ignore_budget',
};

function copyFields(target, source, mapping) {
    for (const [from, to] of Object.entries(mapping)) {
        if (source[from] !== undefined) target[to] = source[from];
    }
}

function updatePortableEntry(entry, fields) {
    copyFields(entry, fields, entryFields);
    if (fields.disable !== undefined) entry.enabled = !fields.disable;
    if (fields.position !== undefined) entry.position = fields.position === 0 ? 'before_char' : 'after_char';
    const extensions = {};
    copyFields(extensions, fields, extensionFields);
    if (Object.keys(extensions).length) Object.assign(entry.extensions ??= {}, extensions);
}

function portableEntry(entry, id) {
    const portable = { id, use_regex: true, extensions: { ...entry.extensions } };
    updatePortableEntry(portable, entry);
    return portable;
}

export function loreEntries(book) {
    if (!book?.entries || typeof book.entries !== 'object' || Array.isArray(book.entries)) {
        throw new Error('The saved lorebook does not contain a valid entry map.');
    }
    return book.entries;
}

export function importLorebook(data) {
    if (!Array.isArray(data?.entries)) {
        for (const [id, entry] of Object.entries(loreEntries(data))) {
            if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || typeof entry?.content !== 'string') {
                throw new Error('Lore entries need numeric IDs and text content.');
            }
        }
        return data;
    }

    const originalData = structuredClone(data);
    const book = { entries: {}, originalData };
    for (const [index, saved] of originalData.entries.entries()) {
        if (typeof saved?.content !== 'string') throw new Error('Lore entries need text content.');
        const id = saved.id ?? saved.uid ?? index;
        if (!Number.isSafeInteger(id) || id < 0 || Object.hasOwn(book.entries, id)) {
            throw new Error('Portable lore entries need unique nonnegative numeric IDs.');
        }
        saved.id ??= id;
        const entry = {
            uid: id, disable: saved.enabled === false, key: [], keysecondary: [], order: 100,
            position: saved.position === 'before_char' ? 0 : 1,
        };
        for (const [field, portable] of Object.entries(entryFields)) {
            if (saved[portable] !== undefined) entry[field] = saved[portable];
        }
        for (const [field, portable] of Object.entries(extensionFields)) {
            if (saved.extensions?.[portable] !== undefined) entry[field] = saved.extensions[portable];
        }
        book.entries[id] = entry;
    }
    return book;
}

function entryMatchesId(entry, id) {
    return String(entry?.uid ?? entry?.id) === String(id);
}

export function portableLorebook(book, name) {
    const original = book.originalData;
    const savedEntries = Array.isArray(original?.entries) ? original.entries : [];
    const originalById = new Map(savedEntries.map(entry => [String(entry?.uid ?? entry?.id), entry]));
    const entries = Object.entries(loreEntries(book)).map(([id, entry]) => {
        const uid = entry.uid ?? Number(id);
        const saved = originalById.get(String(uid));
        if (!saved) return portableEntry(entry, uid);
        const portable = structuredClone(saved);
        updatePortableEntry(portable, entry);
        return portable;
    });
    return { ...original, name: book.name || name, entries, extensions: original?.extensions ?? {} };
}

export function editLoreEntry(book, id, fields) {
    const entries = loreEntries(book);
    if (!Object.hasOwn(entries, id)) throw new Error('Lore entry was not found.');
    const entry = entries[id];
    const changes = patchFields(entry, fields);
    if (Array.isArray(book.originalData?.entries)) {
        const original = book.originalData.entries.find(item => entryMatchesId(item, entry.uid ?? id));
        if (original) {
            const before = JSON.stringify(original);
            updatePortableEntry(original, fields);
            if (!changes.length && before !== JSON.stringify(original)) changes.push({ field: 'originalData', repaired: true });
        }
    }
    return { changes };
}

export function addLoreEntry(book, fields) {
    const entries = loreEntries(book);
    const original = Array.isArray(book.originalData?.entries) ? book.originalData.entries : [];
    const used = new Set([
        ...Object.keys(entries), ...Object.values(entries).map(entry => String(entry?.uid)),
        ...original.map(entry => String(entry?.uid ?? entry?.id)),
    ]);
    let id = 0;
    while (used.has(String(id))) id++;
    if (id >= 1_000_000) throw new Error('No World Info entry ID is available.');

    const entry = {
        uid: id, key: [], keysecondary: [], comment: '', constant: false,
        selective: true, selectiveLogic: 0, order: 100, position: 0, disable: false,
        probability: 100, useProbability: true, depth: 4, role: 0, automationId: '', triggers: [],
        ...fields,
    };
    entries[id] = entry;
    if (Array.isArray(book.originalData?.entries)) book.originalData.entries.push(portableEntry(entry, id));
    return { id, changes: [{ field: 'entry', after: entry }] };
}

export function deleteLoreEntry(book, id) {
    const entries = loreEntries(book);
    if (!Object.hasOwn(entries, id)) throw new Error('Lore entry was not found.');
    const before = entries[id];
    delete entries[id];
    if (Array.isArray(book.originalData?.entries)) {
        book.originalData.entries = book.originalData.entries.filter(item => !entryMatchesId(item, before.uid ?? id));
    }
    return { id, changes: [{ field: 'entry', before }] };
}
