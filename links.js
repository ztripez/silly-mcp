import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { decode, encode, filename, patchFields, readRecord, updateRecord } from './records.js';

export function characterAvatar(directories, name) {
    const avatar = filename(name, '.png');
    readRecord(join(directories.characters, avatar));
    return avatar;
}

export function quickReplySettings(settings, initialize = true) {
    const extensions = settings.extension_settings ?? {};
    if (extensions.quickReplyV2) return extensions.quickReplyV2;
    const legacy = extensions.quickReply;
    const config = {
        isEnabled: legacy?.quickReplyEnabled ?? false,
        isCombined: false,
        config: { setList: [{ set: legacy?.selectedPreset ?? legacy?.name ?? 'Default', isVisible: true }] },
    };
    if (initialize) (settings.extension_settings ??= {}).quickReplyV2 = config;
    return config;
}

export function worldSettings(settings, initialize = true) {
    const saved = settings.world_info;
    let config = saved ?? {};
    if (typeof saved === 'string') config = { globalSelect: [saved] };
    if (Array.isArray(saved)) config = { globalSelect: saved };
    if (initialize) settings.world_info = config;
    return config;
}

export function decodeChat(bytes) {
    const newline = bytes.indexOf(10);
    const header = bytes.subarray(0, newline < 0 ? bytes.length : newline);
    const row = decode(header);
    if (!row?.chat_metadata || typeof row.chat_metadata !== 'object' || Array.isArray(row.chat_metadata)) {
        throw new Error('The saved chat needs a SillyTavern metadata header.');
    }
    const separator = newline < 0 ? '' : header.at(-1) === 13 ? '\r\n' : '\n';
    const tail = newline < 0 ? Buffer.alloc(0) : bytes.subarray(newline + 1);
    return {
        data: row.chat_metadata,
        encode: () => Buffer.concat([Buffer.from(JSON.stringify(row) + separator), tail]),
    };
}

function bindingTarget(directories, scope) {
    if (scope.type === 'chat') {
        const avatar = characterAvatar(directories, scope.character);
        const directory = join(directories.chats, scope.character);
        if (!lstatSync(directory).isDirectory()) throw new Error('The saved chat path must be a regular directory.');
        return { path: join(directory, filename(scope.name, '.jsonl')), avatar, chat: true };
    }
    if (scope.type === 'group_chat') {
        return { path: join(directories.groupChats, filename(scope.name, '.jsonl')), chat: true };
    }
    return {
        path: join(directories.root, 'settings.json'),
        avatar: scope.type === 'character' ? characterAvatar(directories, scope.name) : undefined,
    };
}

function bindingDocument(bytes, chat) {
    if (chat) return decodeChat(bytes);
    const data = decode(bytes);
    return { data, encode: () => encode(data) };
}

export function chatBindings(metadata) {
    return {
        lorebooks: metadata.world_info ? [metadata.world_info] : [],
        quickReplySets: metadata.quickReply?.setList ?? [],
    };
}

function bindingFields(document, target) {
    if (target.chat) return chatBindings(document);
    const worlds = worldSettings(document, false);
    const replies = quickReplySettings(document, false);
    return {
        lorebooks: target.avatar
            ? worlds.charLore?.find(link => link.name === target.avatar.slice(0, -4))?.extraBooks ?? []
            : worlds.globalSelect ?? [],
        quickReplySets: target.avatar ? replies.characterConfigs?.[target.avatar]?.setList ?? [] : replies.config?.setList ?? [],
        quickRepliesEnabled: !!replies.isEnabled,
    };
}

function setLorebooks(document, target, lorebooks) {
    if (target.chat) {
        if (lorebooks.length) document.world_info = lorebooks[0];
        else delete document.world_info;
        return;
    }
    const worlds = worldSettings(document);
    if (!target.avatar) {
        worlds.globalSelect = lorebooks;
        return;
    }
    const name = target.avatar.slice(0, -4);
    const links = worlds.charLore ??= [];
    const index = links.findIndex(link => link.name === name);
    if (index >= 0) {
        if (lorebooks.length) links[index].extraBooks = lorebooks;
        else links.splice(index, 1);
    } else if (lorebooks.length) links.push({ name, extraBooks: lorebooks });
}

function setQuickReplies(document, target, setList) {
    if (target.chat) {
        (document.quickReply ??= {}).setList = setList;
        return;
    }
    const replies = quickReplySettings(document);
    if (target.avatar) {
        const configs = replies.characterConfigs ??= {};
        (configs[target.avatar] ??= {}).setList = setList;
    } else {
        (replies.config ??= {}).setList = setList;
    }
}

export function bindingTools(directories, get) {
    function editBinding(scope, revision, apply, edit) {
        const target = bindingTarget(directories, scope);
        return updateRecord(target.path, revision, apply, bytes => {
            const document = bindingDocument(bytes, target.chat);
            const changes = edit(document.data, target);
            return { scope, changes, bytes: changes.length ? document.encode() : bytes };
        });
    }

    return {
        getBindings({ scope }) {
            const target = bindingTarget(directories, scope);
            const { bytes, revision } = readRecord(target.path);
            return { scope, revision, ...bindingFields(bindingDocument(bytes, target.chat).data, target) };
        },

        linkLorebook({ scope, name, active, revision, apply }) {
            if (active) get('lorebook', name);
            return editBinding(scope, revision, apply, (document, target) => {
                const before = bindingFields(document, target);
                const current = before.lorebooks;
                const lorebooks = active ? (target.chat ? [name] : [...new Set([...current, name])])
                    : current.filter(book => book !== name);
                setLorebooks(document, target, lorebooks);
                return patchFields(before, { lorebooks });
            });
        },

        linkQuickReplySet({ scope, name, active, isVisible, revision, apply }) {
            let set = name;
            try {
                set = get('quickReply', name).data.name ?? name;
            } catch (error) {
                if (active || error.code !== 'ENOENT') throw error;
            }
            return editBinding(scope, revision, apply, (document, target) => {
                const before = bindingFields(document, target);
                const links = before.quickReplySets;
                const existing = links.find(link => link.set === set);
                const link = { ...existing, set, isVisible: isVisible ?? existing?.isVisible ?? true };
                const quickReplySets = active
                    ? (existing ? links.map(item => item === existing ? link : item) : [...links, link])
                    : links.filter(item => item.set !== set);
                setQuickReplies(document, target, quickReplySets);
                return patchFields(before, { quickReplySets });
            });
        },

        enableQuickReplies({ enabled, revision, apply }) {
            return editBinding({ type: 'global' }, revision, apply,
                document => patchFields(quickReplySettings(document), { isEnabled: enabled }));
        },
    };
}
