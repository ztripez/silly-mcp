import { linkSync, lstatSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
    archiveFolder, decode, encode, filename, listNames, moveRecord, readChatMetadata,
    createRecord, readOptionalRecord, readRecord, requireFreeName, requireRevision, revisionOf, updateRecord,
} from './records.js';
import { decodeChat, quickReplySettings, worldSettings } from './links.js';
import { quickReplySets } from './portability.js';

const has = (items, value) => Array.isArray(items) && items.includes(value);

function stagedDestination(stage, target) {
    const staged = lstatSync(stage, { throwIfNoEntry: false });
    const destination = lstatSync(target, { throwIfNoEntry: false });
    if (!destination) return false;
    if (!staged?.isFile() || staged.dev !== destination.dev || staged.ino !== destination.ino) {
        throw new Error('The pending rename destination was replaced. Both saved records are retained.');
    }
    return true;
}
const usesSet = (config, name) => config?.setList?.some(link => link.set === name);

function readAvailable(read, fallback) {
    try {
        return read();
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return fallback;
    }
}

function finishRename(stage, pendingPath) {
    if (lstatSync(stage, { throwIfNoEntry: false })) unlinkSync(stage);
    unlinkSync(pendingPath);
}

function entriesIn(directory) {
    return directory ? readAvailable(() => readdirSync(directory, { withFileTypes: true })
        .sort((a, b) => a.name.localeCompare(b.name)), []) : [];
}

function chatFiles({ chats, groupChats }) {
    const collect = (directory, labels) => entriesIn(directory)
        .filter(entry => entry.isFile() && entry.name.endsWith('.jsonl'))
        .map(entry => ({ path: join(directory, entry.name), label: [...labels, entry.name].join('/') }));
    const characters = entriesIn(chats).filter(entry => entry.isDirectory()).flatMap(entry => {
        const directory = join(chats, entry.name);
        const archive = lstatSync(join(directory, archiveFolder), { throwIfNoEntry: false });
        return [
            ...collect(directory, ['chats', entry.name]),
            ...(archive?.isDirectory() ? collect(join(directory, archiveFolder), ['archived chats', entry.name]) : []),
        ];
    });
    const groupArchive = groupChats && join(groupChats, archiveFolder);
    const groups = groupArchive && lstatSync(groupArchive, { throwIfNoEntry: false })?.isDirectory()
        ? entriesIn(groupArchive).filter(entry => entry.isDirectory())
            .flatMap(entry => collect(join(groupArchive, entry.name), ['archived group chats', entry.name]))
        : [];
    return [...characters, ...collect(groupChats, ['group chats']), ...groups];
}

function replyContextLinks(set) {
    return (set.qrList ?? []).flatMap(reply => (reply.contextList ?? []).map(link => [link, 'set']))
        .concat((set.quickReplySlots ?? []).flatMap(reply => (reply.contextMenu ?? []).map(link => [link, 'preset'])));
}

function collectReferences(directories, kinds, kind, name, setName, replacement) {
    const references = [];
    const writes = [];

    function scan(path, read, serialize, visit) {
        const record = readOptionalRecord(path);
        if (!record) return;
        const document = read(record.bytes);
        const count = references.length;
        visit(document);
        if (replacement !== undefined && references.length > count) {
            writes.push({ path, revision: record.revision, bytes: serialize(document, record.bytes) });
        }
    }

    function valueLink(object, key, value, reference) {
        if (object?.[key] !== value) return;
        references.push(reference);
        if (replacement !== undefined) object[key] = replacement;
    }

    function arrayLink(object, key, value, reference) {
        if (!has(object?.[key], value)) return;
        references.push(reference);
        if (replacement !== undefined) {
            object[key] = [...new Set(object[key].map(item => item === value ? replacement : item))];
        }
    }

    function configLink(config, reference) {
        if (!config?.setList?.some(link => link.set === setName)) return;
        references.push(reference);
        if (replacement !== undefined) {
            const alreadyLinked = config.setList.some(link => link.set === replacement);
            config.setList = config.setList.flatMap(link => {
                if (link.set !== setName) return [link];
                return alreadyLinked ? [] : [{ ...link, set: replacement }];
            });
        }
    }

    if (kind === 'character') {
        for (const entry of entriesIn(directories.groups)) {
            if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
            const group = decode(readRecord(join(directories.groups, entry.name)).bytes);
            if (has(group.members, name + '.png')) references.push({ type: 'group', name: entry.name });
        }
        return { references, writes };
    }

    if (directories.root) {
        scan(join(directories.root, 'settings.json'), decode, encode, settings => {
            if (kind === 'lorebook') {
                const world = worldSettings(settings);
                arrayLink(world, 'globalSelect', name, { type: 'global_lore' });
                for (const link of world.charLore ?? []) {
                    arrayLink(link, 'extraBooks', name, { type: 'character_extra_lore', name: link.name });
                }
                const powerUser = settings.power_user;
                valueLink(powerUser, 'persona_description_lorebook', name, { type: 'active_persona' });
                for (const [persona, descriptor] of Object.entries(powerUser?.persona_descriptions ?? {})) {
                    valueLink(descriptor, 'lorebook', name, { type: 'persona', name: persona });
                }
            } else {
                const settingsV2 = quickReplySettings(settings);
                configLink(settingsV2.config, { type: 'global_quick_reply' });
                for (const [avatar, config] of Object.entries(settingsV2.characterConfigs ?? {})) {
                    configLink(config, { type: 'character_quick_reply', name: avatar });
                }
            }
        });
    }

    if (kind === 'lorebook') {
        const cards = kinds.character;
        for (const card of cards.directory ? listNames(cards.directory, cards.suffix) : []) {
            scan(join(cards.directory, card + cards.suffix), cards.decode, cards.encode, data => {
                valueLink(data.data?.extensions, 'world', name, { type: 'character', name: card });
            });
        }
    } else {
        const directory = kinds.quickReply.directory;
        for (const set of listNames(directory, '.json').filter(set => set !== name && set !== replacement)) {
            scan(join(directory, set + '.json'), decode, encode, data => {
                for (const [link, key] of replyContextLinks(data)) {
                    valueLink(link, key, setName, { type: 'quick_reply_context', name: set });
                }
            });
        }
    }

    for (const { path, label } of chatFiles(directories)) {
        const metadata = readChatMetadata(path);
        if (kind === 'lorebook' ? metadata?.world_info !== name : !metadata?.quickReply?.setList?.some(link => link.set === setName)) continue;
        scan(path, decodeChat, chat => chat.encode(), chat => {
            if (kind === 'lorebook') valueLink(chat.data, 'world_info', name, { type: 'chat', name: label });
            else configLink(chat.data.quickReply, { type: 'chat', name: label });
        });
    }
    return { references, writes };
}

function archiveDirectory(directory, create = false) {
    const path = join(directory, archiveFolder);
    if (create) {
        try {
            mkdirSync(path, { mode: 0o700 });
        } catch (error) {
            if (error.code !== 'EEXIST') throw error;
        }
    }
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw new Error('The MCP archive path must be a regular directory.');
    return path;
}

function readiness(references) {
    return { blocked: references.length > 0, referenceCount: references.length, references: references.slice(0, 100) };
}

export function lifecycleTools(directories, kinds) {
    return {
        listReferences({ kind, name, offset = 0, limit = 50 }) {
            const { directory, suffix } = kinds[kind];
            const record = readRecord(join(directory, filename(name, suffix)));
            const setName = kind === 'quickReply' ? decode(record.bytes).name ?? name : name;
            const { references } = collectReferences(directories, kinds, kind, name, setName);
            return { kind, name, total: references.length, references: references.slice(offset, offset + limit) };
        },

        rename({ kind, name, newName, revision, retarget = false, planRevision, apply = false }) {
            const { directory, suffix } = kinds[kind];
            const source = join(directory, filename(name, suffix));
            const target = join(directory, filename(newName, suffix));
            const pendingPath = join(directory, '.silly-mcp-rename-' + revisionOf(Buffer.from(name)));
            const stage = pendingPath + '.data';
            const pendingRecord = readOptionalRecord(pendingPath);
            const pending = pendingRecord && decode(pendingRecord.bytes);
            if (pending && (pending.newName !== newName || pending.sourceRevision !== revision || !retarget)) {
                throw new Error('A rename is pending. Preview the same destination with retarget=true to resume.');
            }
            if (pending && !readOptionalRecord(source)) {
                requireRevision(target, pending.targetRevision);
                if (lstatSync(stage, { throwIfNoEntry: false })) stagedDestination(stage, target);
                if (apply) finishRename(stage, pendingPath);
                return { name, newName, revision: pending.targetRevision, applied: apply };
            }
            const record = requireRevision(source, revision);
            if (source === target) return { name, newName, revision, applied: false };
            if (!pending) requireFreeName(target);
            if (pending && stagedDestination(stage, target)) requireRevision(target, pending.targetRevision);
            const data = decode(record.bytes);
            const setName = data.name ?? name;
            if (kind === 'quickReply' && quickReplySets(directory)
                .some(set => set.name === newName && set.file !== name && (!pending || set.file !== newName))) {
                throw new Error('A Quick Reply set with the requested name already exists.');
            }
            const inspect = replacement => kind === 'quickReply' && setName === newName
                ? { references: [], writes: [] } : collectReferences(directories, kinds, kind, name, setName, replacement);
            const { references, writes } = inspect(retarget ? newName : undefined);
            const state = readiness(references);
            const plan = revisionOf(encode({ name, newName, revision, references, writes: writes.map(write => [write.path, write.revision]) }));
            const response = {
                name, newName, revision, ...state, blocked: !retarget && state.blocked,
                ...(retarget && { planRevision: plan, pending: !!pending }), applied: false,
            };
            if (!apply || response.blocked) return response;
            if (retarget && plan !== planRevision) throw new Error('The rename plan changed. Preview the rename again before applying.');

            if (kind === 'quickReply') {
                data.name = newName;
                for (const [link, key] of replyContextLinks(data)) {
                    if (link[key] === setName) link[key] = newName;
                }
            } else {
                if (data.name !== undefined) data.name = newName;
                if (data.originalData?.name !== undefined) data.originalData.name = newName;
            }
            const bytes = kind === 'lorebook' && data.name === undefined && data.originalData?.name === undefined
                ? record.bytes : encode(data);
            if (!retarget) return { ...response, ...moveRecord(source, target, record, bytes) };

            // Publish the destination first. Both names resolve until all references have moved.
            const targetRevision = revisionOf(bytes);
            if (pending && pending.targetRevision !== targetRevision) throw new Error('The pending rename destination changed.');
            if (!pending) createRecord(pendingPath, encode({ newName, sourceRevision: revision, targetRevision }), true);
            try {
                if (!readOptionalRecord(stage)) createRecord(stage, bytes, true, record.mode);
                requireRevision(stage, targetRevision);
                if (!stagedDestination(stage, target)) linkSync(stage, target);
                for (const write of writes) {
                    updateRecord(write.path, write.revision, true, () => ({ bytes: write.bytes }));
                }
                if (inspect().references.length) throw new Error('New references appeared.');
                requireRevision(source, revision);
                requireRevision(target, targetRevision);
                unlinkSync(source);
                finishRename(stage, pendingPath);
            } catch {
                throw new Error('The rename was interrupted. Preview the same rename with retarget=true, then apply the refreshed plan.');
            }
            return { ...response, revision: targetRevision, applied: true, pending: false };
        },

        archive({ kind, name, revision, apply = false }) {
            const { directory, suffix } = kinds[kind];
            const file = filename(name, suffix);
            const source = join(directory, file);
            const record = requireRevision(source, revision);
            const setName = kind === 'quickReply' ? decode(record.bytes).name ?? name : name;
            const target = join(archiveDirectory(directory), file);
            requireFreeName(target);
            const state = readiness(collectReferences(directories, kinds, kind, name, setName).references);
            const response = { name, kind, revision, ...state, applied: false };
            if (!apply || state.blocked) return response;
            archiveDirectory(directory, true);
            return { ...response, ...moveRecord(source, target, record) };
        },

        listArchives({ kind, offset = 0, limit = 50 }) {
            const { directory, suffix } = kinds[kind];
            const archive = archiveDirectory(directory);
            const names = readAvailable(() => listNames(archive, suffix), []);
            const records = names.slice(offset, offset + limit).map(name => ({
                name, revision: readRecord(join(archive, filename(name, suffix))).revision,
            }));
            return { kind, total: names.length, records };
        },

        restore({ kind, name, revision, apply = false }) {
            const { directory, suffix } = kinds[kind];
            const file = filename(name, suffix);
            const source = join(archiveDirectory(directory), file);
            const target = join(directory, file);
            const record = requireRevision(source, revision);
            requireFreeName(target);
            const response = { name, kind, revision, applied: false };
            return apply ? { ...response, ...moveRecord(source, target, record) } : response;
        },
    };
}
