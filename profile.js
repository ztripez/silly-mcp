import { constants, readFileSync, openSync, fstatSync, closeSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
const revisionOf = bytes => createHash('sha256').update(bytes).digest('hex');

function filename(name, suffix) {
    if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\p{Cc}]/u.test(name)
        || name.startsWith('.') || name.endsWith(' ') || name.endsWith('.')
        || Buffer.byteLength(name + suffix) > 255) {
        throw new Error('Invalid profile record name.');
    }
    return name + suffix;
}

function readRecord(path) {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const { size, mode } = fstatSync(file);
        if ((mode & constants.S_IFMT) !== constants.S_IFREG || size > MAX_FILE_BYTES) {
            throw new Error('Record must be a regular file up to 20 MiB.');
        }
        const bytes = readFileSync(file);
        if (bytes.length > MAX_FILE_BYTES) throw new Error('Record exceeds 20 MiB.');
        return { bytes, revision: revisionOf(bytes), mode: mode & 0o777 };
    } finally {
        closeSync(file);
    }
}

function updateRecord(directory, name, suffix, revision, apply, edit) {
    const target = join(directory, filename(name, suffix));
    const record = readRecord(target);
    if (record.revision !== revision) throw new Error('The saved record changed. Read it again before applying edits.');
    const { bytes, changes } = edit(record.bytes);
    const changed = !record.bytes.equals(bytes);
    if (!apply || !changed) return { revision, changes, applied: false };
    if (bytes.length > MAX_FILE_BYTES) throw new Error('The updated record exceeds 20 MiB.');

    const temp = join(directory, `.silly-mcp-${randomUUID()}.tmp`);
    const file = openSync(temp, 'wx', record.mode);
    try {
        try {
            writeFileSync(file, bytes);
        } finally {
            closeSync(file);
        }
        if (revision !== readRecord(target).revision) throw new Error('The saved record changed before writing.');
        renameSync(temp, target);
    } finally {
        try {
            unlinkSync(temp);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    return { revision: revisionOf(bytes), changes, applied: true };
}

const decode = bytes => JSON.parse(bytes.toString('utf8'));
const encode = data => Buffer.from(JSON.stringify(data, null, 4));
const equal = (left, right) => JSON.stringify(left) === JSON.stringify(right);

function jsonEdit(bytes, locate, patch) {
    const data = decode(bytes);
    const target = locate(data);
    const changes = patchFields(target, patch);
    return { bytes: changes.length ? encode(data) : bytes, changes };
}

function patchFields(item, patch) {
    const changes = [];
    for (const [field, after] of Object.entries(patch)) {
        const before = item[field];
        if (!equal(before, after)) {
            changes.push({ field, before, after });
            item[field] = after;
        }
    }
    return changes;
}

export function profileTools(directories, png, validateCard) {
    const kinds = {
        character: { directory: directories.characters, suffix: '.png', decode: bytes => JSON.parse(png.read(bytes)) },
        lorebook: { directory: directories.worlds, suffix: '.json', decode },
        quickReply: { directory: directories.quickreplies, suffix: '.json', decode },
    };

    return {
        async list(kind, { query = '', offset = 0, limit = 50 }) {
            const { directory, suffix } = kinds[kind];
            const files = await readdir(directory, { withFileTypes: true });
            const names = files.filter(file => file.isFile() && !file.name.startsWith('.')
                && file.name.endsWith(suffix))
                .map(file => file.name.slice(0, -suffix.length))
                .filter(name => name.toLowerCase().includes(query.toLowerCase()))
                .sort((a, b) => a.localeCompare(b));
            return { names: names.slice(offset, offset + limit), total: names.length };
        },

        get(kind, name) {
            const { directory, suffix, decode } = kinds[kind];
            const record = readRecord(join(directory, filename(name, suffix)));
            return { name, revision: record.revision, data: decode(record.bytes) };
        },

        updateCharacter({ name, revision, fields, apply }) {
            const { directory, suffix, decode } = kinds.character;
            return updateRecord(directory, name, suffix, revision, apply, bytes => {
                const card = decode(bytes);
                const { world, alternate_greetings, ...otherFields } = fields;
                const data = card.data ?? card;
                if (!card.data && (world !== undefined || alternate_greetings !== undefined)) {
                    throw new Error('Upgrade this legacy card in SillyTavern to edit lore links or alternate greetings.');
                }
                const changes = patchFields(data, {
                    ...otherFields,
                    ...(alternate_greetings === undefined ? {} : { alternate_greetings }),
                });
                if (card.data) Object.assign(card, otherFields);
                if (world !== undefined) changes.push(...patchFields(data.extensions ??= {}, { world }));
                if (!changes.length) return { bytes, changes };

                validateCard(card);
                return { bytes: png.write(bytes, JSON.stringify(card)), changes };
            });
        },

        updateLore({ name, id, revision, fields, apply }) {
            const { directory, suffix } = kinds.lorebook;
            return updateRecord(directory, name, suffix, revision, apply, bytes => jsonEdit(bytes, book => {
                if (!book.entries || !Object.hasOwn(book.entries, id)) throw new Error('Lore entry was not found.');
                const entry = book.entries[id];
                const original = book.originalData?.entries?.find(item => (item.uid ?? item.id) === entry.uid);
                if (original) {
                    const map = { comment: 'comment', key: 'keys', keysecondary: 'secondary_keys', content: 'content', order: 'insertion_order' };
                    for (const [key, field] of Object.entries(map)) {
                        if (fields[key] !== undefined) original[field] = fields[key];
                    }
                    if (fields.disable !== undefined) original.enabled = !fields.disable;
                    if (fields.automationId !== undefined) (original.extensions ??= {}).automation_id = fields.automationId;
                }
                return entry;
            }, fields));
        },

        updateQuickReply({ name, id, revision, fields, apply }) {
            const { directory, suffix } = kinds.quickReply;
            return updateRecord(directory, name, suffix, revision, apply, bytes => jsonEdit(bytes, set => {
                if (set.version !== 2 || !Array.isArray(set.qrList)) {
                    throw new Error('Upgrade this Quick Reply set in SillyTavern before editing.');
                }
                const reply = set.qrList.find(item => item.id === id);
                if (!reply) throw new Error('Quick Reply was not found.');
                return reply;
            }, fields));
        },
    };
}
