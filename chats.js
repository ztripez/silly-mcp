import { randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { chatBindings } from './links.js';
import { buildChatPrompt, configuredChatCompletion } from './generation.js';
import {
    archiveFolder, createRecord, decode, encode, filename, listNames, readRecord, requireFreeName, requireRevision, RevisionConflict, updateRecord,
} from './records.js';

const suffix = '.jsonl';

function directoryAt(path, create = false) {
    if (create) {
        try {
            mkdirSync(path, { mode: 0o700 });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) throw new Error('The saved chat path must be a regular directory.');
    return path;
}

function savedNames(path, extension) {
    if (!path) return [];
    try {
        return listNames(directoryAt(path), extension);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return [];
    }
}

function object(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function chatDocument(bytes, fallbackMetadata = {}) {
    const lines = bytes.toString('utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim());
    const rows = lines.map((line, index) => {
        let row;
        try {
            row = JSON.parse(line);
        } catch {
            throw new Error('The saved chat contains invalid JSON on record ' + (index + 1) + '.');
        }
        if (!object(row)) throw new Error('The saved chat contains an invalid row.');
        return row;
    });
    let header;
    if (rows.length && (Object.hasOwn(rows[0], 'chat_metadata')
        || (!Object.hasOwn(rows[0], 'mes') && Object.hasOwn(rows[0], 'user_name')))) {
        header = rows.shift();
        lines.shift();
    }
    const metadata = header?.chat_metadata ?? fallbackMetadata;
    if (!object(metadata)) throw new Error('The saved chat contains invalid metadata.');
    return { header, metadata, messages: rows, lines };
}

function newHeader(metadata = {}) {
    return { user_name: 'unused', character_name: 'unused', chat_metadata: { ...metadata, integrity: randomUUID() } };
}

function chatBytes(header, lines = []) {
    return Buffer.from([JSON.stringify(header), ...lines].join('\n') + '\n');
}

function appendBytes(bytes, document, messages) {
    const encoded = messages.map(message => JSON.stringify(message));
    if (!object(document.header?.chat_metadata)) {
        const header = { ...document.header, ...newHeader(document.metadata) };
        return chatBytes(header, [...document.lines, ...encoded]);
    }
    const newline = bytes.indexOf(10);
    const separator = newline > 0 && bytes[newline - 1] === 13 ? '\r\n' : '\n';
    return Buffer.concat([bytes, Buffer.from((bytes.at(-1) === 10 ? '' : separator) + encoded.join(separator) + separator)]);
}

function messageRow(name, isUser, text) {
    return { name, is_user: isUser, is_system: false, send_date: new Date().toISOString(), mes: text, extra: {} };
}

function sameFile(first, second) {
    return first?.isFile() && second?.isFile() && first.dev === second.dev && first.ino === second.ino;
}

export function chatTools(directories, card, complete = configuredChatCompletion()) {
    function readOwner(owner) {
        const group = owner.type === 'group';
        const id = group ? owner.id : owner.name;
        const path = join(group ? directories.groups : card.directory, filename(id, group ? '.json' : card.suffix));
        const record = readRecord(path);
        const data = (group ? decode : card.decode)(record.bytes);
        if (!object(data) || (group && String(data.id ?? id) !== id)) throw new Error('The saved chat owner is invalid.');
        const directory = group ? directories.groupChats : join(directories.chats, id);
        return {
            owner, group, id, path, record, data, directory,
            label: (group ? data.name : data.data?.name ?? data.name) ?? id,
            pointer: String((group ? data.chat_id : data.chat) ?? ''),
            ids: group ? [...new Set((Array.isArray(data.chats) ? data.chats : [data.chat_id ?? id]).map(String))] : [],
        };
    }

    function groupSummaries() {
        return savedNames(directories.groups, '.json').flatMap(id => {
            try {
                return [readOwner({ type: 'group', id })];
            } catch {
                return [];
            }
        });
    }

    function canUseGroupId(owner, name) {
        if (owner.group && groupSummaries().some(group => group.id !== owner.id
            && (group.ids.includes(name) || group.pointer === name))) {
            throw new Error('That chat ID belongs to another group.');
        }
    }

    function liveDirectory(owner, create = false) {
        return directoryAt(owner.directory, create);
    }

    function archivedDirectory(owner, create = false) {
        const root = directoryAt(join(liveDirectory(owner), archiveFolder), create);
        return owner.group ? directoryAt(join(root, filename(owner.id, '')), create) : root;
    }

    function address(owner, name, archived = false) {
        return join(archived ? archivedDirectory(owner) : liveDirectory(owner), filename(name, suffix));
    }

    function assertOwned(owner, name) {
        if (owner.group && !owner.ids.includes(name)) throw new Error('That chat does not belong to this group.');
    }

    function readChat(owner, name, revision) {
        assertOwned(owner, name);
        const path = address(owner, name);
        return revision === undefined ? readRecord(path) : requireRevision(path, revision);
    }

    function fallbackMetadata(owner, name) {
        if (!owner.group) return {};
        return (name === owner.pointer ? owner.data.chat_metadata : owner.data.past_metadata?.[name]) ?? {};
    }

    function summary(owner, name, record, document, archived = false) {
        return {
            owner: owner.owner, ownerName: owner.label, name, isDefault: !archived && owner.pointer === name,
            messageCount: document.messages.length, lastActivity: new Date(record.mtimeMs).toISOString(),
            revision: record.revision,
        };
    }

    function writeOwner(owner, { ids = owner.ids, pointer = owner.pointer }, apply) {
        return updateRecord(owner.path, owner.record.revision, apply, bytes => {
            if (pointer === owner.pointer && JSON.stringify(ids) === JSON.stringify(owner.ids)) return { bytes };
            if (owner.group) return { bytes: encode({ ...owner.data, chat_id: pointer, chats: ids }) };
            return { bytes: card.encode({ ...owner.data, chat: pointer }, bytes) };
        });
    }

    function ownerChanges(owner, operation, name, destination) {
        let { ids, pointer } = owner;
        if (owner.group) {
            if (operation === 'add') ids = [...new Set([...ids, name])];
            if (operation === 'rename') ids = [...new Set(ids.map(id => id === name ? destination : id))];
            if (operation === 'archive') ids = ids.filter(id => id !== name);
        }
        if (operation === 'rename' && pointer === name) pointer = destination;
        if (operation === 'archive' && pointer === name) {
            const remaining = savedNames(owner.directory, suffix).filter(id => id !== name && (!owner.group || ids.includes(id)));
            pointer = remaining.at(0) ?? '';
        }
        return { ids, pointer };
    }

    function publishChat(owner, name, bytes, apply) {
        const target = address(owner, name);
        canUseGroupId(owner, name);
        requireFreeName(target);
        if (apply) liveDirectory(owner, true);
        const result = createRecord(target, bytes, apply);
        if (apply && owner.group) {
            try {
                writeOwner(owner, ownerChanges(owner, 'add', name), true);
            } catch (error) {
                requireRevision(target, result.revision);
                unlinkSync(target);
                throw error;
            }
        }
        return result;
    }

    function relocate({ owner: reference, name, newName = name, revision, apply = false }, operation) {
        const owner = readOwner(reference);
        const source = address(owner, name, operation === 'restore');
        const destination = address(owner, newName, operation === 'archive');
        if (source === destination) {
            readChat(owner, name, revision);
            return { owner: reference, name, revision, applied: false };
        }
        const record = requireRevision(source, revision);

        const staged = sameFile(lstatSync(source), lstatSync(destination, { throwIfNoEntry: false }));
        if (operation !== 'restore' && !(operation === 'archive' && staged)
            && !(operation === 'rename' && staged && owner.ids.includes(newName))) assertOwned(owner, name);
        canUseGroupId(owner, newName);
        if (!staged) requireFreeName(destination);

        const changes = ownerChanges(owner, operation === 'restore' ? 'add' : operation, name, newName);
        const result = { owner: reference, name, newName, revision, defaultChat: changes.pointer, applied: false };
        if (!apply) return result;
        if (operation === 'archive') archivedDirectory(owner, true);
        if (!staged) linkSync(source, destination);
        try {
            requireRevision(source, revision);
            requireRevision(destination, revision);
            if (owner.group || changes.pointer !== owner.pointer) writeOwner(owner, changes, true);
        } catch (error) {
            if (!staged && sameFile(lstatSync(source, { throwIfNoEntry: false }), lstatSync(destination, { throwIfNoEntry: false }))) {
                unlinkSync(destination);
            }
            throw error;
        }

        // If cleanup is interrupted, the same source revision can resume the move.
        if (!sameFile(lstatSync(source), lstatSync(destination))) throw new Error('The chat changed during the move. Both copies were kept.');
        unlinkSync(source);
        return { ...result, applied: true };
    }

    async function catalog({ owner: reference, offset = 0, limit = 50, archived = false, query = '' }, matchText = false) {
        const owners = reference ? [readOwner(reference)] : [
            ...savedNames(card.directory, card.suffix).flatMap(name => {
                try {
                    const owner = readOwner({ type: 'character', name });
                    return [owner];
                } catch {
                    return [];
                }
            }),
            ...groupSummaries(),
        ];
        const needle = query.toLowerCase();
        const chats = [];
        const unreadable = [];
        for (const owner of owners) {
            const directory = archived ? archivedDirectory(owner) : liveDirectory(owner);
            const names = savedNames(directory, suffix).filter(name => archived || !owner.group || owner.ids.includes(name));
            for (const name of names) {
                await setImmediate();
                const nameMatched = name.toLowerCase().includes(needle) || String(owner.label).toLowerCase().includes(needle);
                if (!matchText && !nameMatched) continue;
                try {
                    const record = readRecord(address(owner, name, archived));
                    const document = chatDocument(record.bytes, fallbackMetadata(owner, name));
                    const matchIndex = matchText ? document.messages.findIndex(row =>
                        typeof row.mes === 'string' && row.mes.toLowerCase().includes(needle)) : -1;
                    if (nameMatched || matchIndex !== -1) {
                        chats.push({
                            ...summary(owner, name, record, document, archived),
                            ...(matchIndex !== -1 && { matchIndex, excerpt: document.messages[matchIndex].mes.slice(0, 200) }),
                        });
                    }
                } catch {
                    unreadable.push({ owner: owner.owner, name });
                }
            }
        }
        chats.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity) || a.name.localeCompare(b.name));
        return { total: chats.length, chats: chats.slice(offset, offset + limit), unreadableCount: unreadable.length, unreadable: unreadable.slice(0, 100) };
    }

    return {
        listChatGroups({ query = '', offset = 0, limit = 50 }) {
            const needle = query.toLowerCase();
            const groups = groupSummaries().filter(group => [group.id, group.label].some(value => String(value).toLowerCase().includes(needle)))
                .map(group => ({ id: group.id, name: group.label, members: group.data.members ?? [], defaultChat: group.pointer }));
            return { total: groups.length, groups: groups.slice(offset, offset + limit) };
        },
        listChats: catalog,
        searchChats: input => catalog(input, true),
        getChat({ owner: reference, name, archived = false, offset = 0, limit = 20 }) {
            const owner = readOwner(reference);
            const record = archived ? readRecord(address(owner, name, true)) : readChat(owner, name);
            const document = chatDocument(record.bytes, fallbackMetadata(owner, name));
            return {
                ...summary(owner, name, record, document, archived), ownerRevision: owner.record.revision,
                metadata: document.metadata, ...chatBindings(document.metadata),
                messages: document.messages.slice(offset, offset + limit).map((data, index) => ({ index: offset + index, data })),
            };
        },
        createChat({ owner: reference, name, apply = false }) {
            const owner = readOwner(reference);
            return { owner: reference, name, ...publishChat(owner, name, chatBytes(newHeader()), apply) };
        },
        appendChatMessage({ owner: reference, name, revision, message, apply = false }) {
            const owner = readOwner(reference);
            assertOwned(owner, name);
            let speaker = message.name ?? 'User';
            let avatar;
            if (message.role === 'assistant') {
                const character = owner.group ? message.character : owner.id;
                if (owner.group) {
                    if (!character) throw new Error('Provide the character filename stem for a group assistant message.');
                    avatar = filename(character, card.suffix);
                    if (!owner.data.members?.includes(avatar)) throw new Error('Choose a character who belongs to this group.');
                } else if (message.character && message.character !== owner.id) {
                    throw new Error('Choose the character that owns this chat.');
                }
                const source = owner.group ? readOwner({ type: 'character', name: character }) : owner;
                speaker = source.label;
            }
            return updateRecord(address(owner, name), revision, apply, bytes => {
                const document = chatDocument(bytes, fallbackMetadata(owner, name));
                const row = {
                    ...messageRow(speaker, message.role === 'user', message.text),
                    ...(avatar && { original_avatar: avatar, force_avatar: '/thumbnail?type=avatar&file=' + encodeURIComponent(avatar) }),
                };
                return { owner: reference, name, index: document.messages.length, bytes: appendBytes(bytes, document, [row]) };
            });
        },
        async generateChat({ owner: reference, name, revision, message, userName, save = false }, signal) {
            if (reference.type !== 'character') throw new Error('Chat generation requires a one-on-one character chat.');
            const owner = readOwner(reference);
            const path = address(owner, name);
            const record = requireRevision(path, revision);
            const document = chatDocument(record.bytes);
            const speaker = userName ?? document.messages.findLast(row => row.is_user && row.name)?.name ?? 'User';
            const prompt = buildChatPrompt(directories, {
                character: owner.id, card: owner.data, metadata: document.metadata,
                messages: document.messages, userName: speaker, text: message,
            });
            const user = messageRow(speaker, true, message);
            const reply = await complete(prompt.messages, signal);
            const result = { owner: reference, name, reply, matchedLore: prompt.matchedLore };
            signal?.throwIfAborted();
            if (!save) return { ...result, revision, saved: false, saveStatus: 'not_requested' };
            try {
                const assistant = messageRow(owner.label, false, reply);
                const written = updateRecord(path, revision, true, bytes => ({
                    bytes: appendBytes(bytes, document, [user, assistant]),
                }));
                return { ...result, revision: written.revision, saved: true, saveStatus: 'saved' };
            } catch (error) {
                if (error instanceof RevisionConflict || error.code === 'ENOENT') {
                    return { ...result, saved: false, saveStatus: 'conflict' };
                }
                return { ...result, saved: false, saveStatus: 'failed' };
            }
        },
        forkChat({ owner: reference, name, newName, revision, through, apply = false }) {
            const owner = readOwner(reference);
            const record = readChat(owner, name, revision);
            const document = chatDocument(record.bytes, fallbackMetadata(owner, name));
            if (through !== undefined && through >= document.messages.length) throw new Error('Message index is outside the saved chat.');
            const count = through === undefined ? document.messages.length : through + 1;
            const metadata = { ...document.metadata };
            delete metadata.main_chat;
            const header = { ...document.header, ...newHeader(metadata) };
            return {
                owner: reference, name: newName, source: name, messageCount: count,
                ...publishChat(owner, newName, chatBytes(header, document.lines.slice(0, count)), apply),
            };
        },
        renameChat: input => relocate(input, 'rename'),
        archiveChat: input => relocate(input, 'archive'),
        restoreChat: input => relocate(input, 'restore'),
        setDefaultChat({ owner: reference, name, ownerRevision, apply = false }) {
            const owner = readOwner(reference);
            if (owner.record.revision !== ownerRevision) throw new Error('The chat owner changed. Read the chat again before applying edits.');
            readChat(owner, name);
            return { owner: reference, name, previousDefault: owner.pointer, ...writeOwner(owner, { pointer: name }, apply) };
        },
    };
}
