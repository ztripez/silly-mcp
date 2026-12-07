export const SCRIPT_TRIGGERS = {
    executeOnStartup: 'On startup',
    executeOnUser: 'On user message',
    executeOnAi: 'On assistant message',
    executeOnChatChange: 'On chat change',
    executeOnGroupMemberDraft: 'On group member draft',
    executeOnNewChat: 'On new chat',
    executeBeforeGeneration: 'Before generation',
};

export function equal(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
}

export function changes(before, after, labels) {
    return Object.entries(labels)
        .filter(([key]) => !equal(before[key], after[key]))
        .map(([key, label]) => ({ label, before: before[key], after: after[key] }));
}

export function requireUnchanged(before, current, label) {
    if (!equal(before, current)) {
        throw new Error(`${label} changed after it was opened. Refresh and review your changes again.`);
    }
}

export function safeName(value) {
    const name = value.trim();
    const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i;
    if (!name || name.startsWith('.') || name.endsWith('.') || name.length > 80
        || new TextEncoder().encode(name).length > 250
        || /[<>:"/\\|?*\p{Cc}]/u.test(name) || reserved.test(name)) {
        throw new Error('Use a name of 1–80 characters without path separators or reserved filename characters.');
    }
    return name;
}

export function findName(names, input) {
    const fold = value => value.normalize('NFC').toLowerCase();
    return names.find(name => fold(name) === fold(input));
}

export function cardFields(card) {
    const data = card.data ?? card;
    return {
        description: data.description ?? '',
        first_mes: data.first_mes ?? '',
        alternate_greetings: data.alternate_greetings ?? [],
        world: data.extensions?.world ?? '',
    };
}

export function loreFields(entry = {}) {
    return {
        comment: entry.comment ?? '',
        key: entry.key ?? [],
        keysecondary: entry.keysecondary ?? [],
        selective: entry.selective ?? false,
        constant: entry.constant ?? false,
        order: entry.order ?? 100,
        content: entry.content ?? '',
        disable: entry.disable ?? false,
        automationId: entry.automationId ?? '',
    };
}

export function scriptFields(reply = {}) {
    return {
        label: reply.label ?? '',
        message: reply.message ?? '',
        title: reply.title ?? '',
        automationId: reply.automationId ?? '',
        ...Object.fromEntries(Object.keys(SCRIPT_TRIGGERS).map(key => [key, Boolean(reply[key])])),
    };
}

export function worldFromImport(raw) {
    if (!raw?.entries || typeof raw.entries !== 'object') {
        throw new Error('Choose a SillyTavern lorebook JSON file with an entries collection.');
    }
    const ids = new Set();
    const entries = Object.entries(raw.entries).map(([key, entry]) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.content !== 'string') {
            throw new Error(`Invalid lore entry: ${key}.`);
        }
        const uid = entry.uid ?? Number(key);
        if (!Number.isSafeInteger(uid) || uid < 0 || ids.has(uid)) {
            throw new Error(`Invalid or duplicate lore entry ID: ${uid}.`);
        }
        if ([entry.key, entry.keysecondary].some(keys => keys !== undefined
            && (!Array.isArray(keys) || keys.some(item => typeof item !== 'string')))) {
            throw new Error(`Lore entry ${uid} has an invalid keyword list.`);
        }
        if (entry.automationId !== undefined && typeof entry.automationId !== 'string') {
            throw new Error(`Lore entry ${uid} has an invalid automation ID.`);
        }
        ids.add(uid);
        return [uid, { ...entry, uid }];
    });
    return { ...raw, entries: Object.fromEntries(entries) };
}

export function inactiveScriptSet(raw, name) {
    if (raw?.version !== 2 || !Array.isArray(raw.qrList)) {
        throw new Error('Choose a version 2 SillyTavern Quick Reply set JSON file.');
    }

    const ids = new Set();
    const qrList = raw.qrList.map(reply => {
        if (!reply || typeof reply.label !== 'string' || typeof reply.message !== 'string'
            || !Number.isSafeInteger(reply.id) || reply.id < 0 || ids.has(reply.id)) {
            throw new Error('Each Quick Reply needs a unique numeric ID, a label, and script text.');
        }
        ids.add(reply.id);
        return {
            ...scriptFields(reply),
            id: reply.id,
            icon: typeof reply.icon === 'string' && /^fa-[\w-]+$/.test(reply.icon) ? reply.icon : '',
            showLabel: reply.showLabel === true,
            isHidden: reply.isHidden === true,
            contextList: Array.isArray(reply.contextList)
                ? reply.contextList.filter(link => typeof link?.set === 'string')
                    .map(link => ({ set: link.set, isChained: link.isChained === true }))
                : [],
            preventAutoExecute: reply.preventAutoExecute !== false,
            automationId: '',
            ...Object.fromEntries(Object.keys(SCRIPT_TRIGGERS).map(key => [key, false])),
        };
    });
    return {
        version: 2,
        name,
        disableSend: raw.disableSend === true,
        placeBeforeInput: raw.placeBeforeInput === true,
        injectInput: raw.injectInput === true,
        color: typeof raw.color === 'string' ? raw.color : 'transparent',
        onlyBorderColor: raw.onlyBorderColor === true,
        idIndex: qrList.reduce((max, reply) => Math.max(max, reply.id), 0),
        qrList,
    };
}
