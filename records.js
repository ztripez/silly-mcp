import {
    closeSync, constants, fstatSync, linkSync, lstatSync, openSync, readFileSync,
    readdirSync, readSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';

const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const archiveFolder = '.silly-mcp-archive';
export const revisionOf = bytes => createHash('sha256').update(bytes).digest('hex');
export const decode = bytes => JSON.parse(bytes.toString('utf8'));
export const encode = data => Buffer.from(JSON.stringify(data, null, 4));

export class RevisionConflict extends Error {
    constructor() {
        super('The saved record changed. Read it again before applying edits.');
    }
}

export function filename(name, suffix) {
    if (!name || name === '.' || name === '..' || /[<>:"/\\|?*\p{Cc}]/u.test(name)
        || name.startsWith('.') || name.endsWith(' ') || name.endsWith('.')
        || Buffer.byteLength(name + suffix) > 255) {
        throw new Error('Invalid profile record name.');
    }
    return name + suffix;
}

export function listNames(directory, suffix) {
    return readdirSync(directory, { withFileTypes: true })
        .filter(file => file.isFile() && !file.name.startsWith('.') && file.name.endsWith(suffix))
        .map(file => file.name.slice(0, -suffix.length))
        .sort((a, b) => a.localeCompare(b));
}

export function readRecord(path) {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const { size, mode, mtimeMs } = fstatSync(file);
        if ((mode & constants.S_IFMT) !== constants.S_IFREG || size > MAX_FILE_BYTES) {
            throw new Error('Record must be a regular file up to 20 MiB.');
        }
        const bytes = readFileSync(file);
        if (bytes.length > MAX_FILE_BYTES) throw new Error('Record exceeds 20 MiB.');
        return { bytes, revision: revisionOf(bytes), mode: mode & 0o777, mtimeMs };
    } finally {
        closeSync(file);
    }
}

export function requireRevision(path, revision) {
    const record = readRecord(path);
    if (record.revision !== revision) throw new RevisionConflict();
    return record;
}

export function readOptionalRecord(path) {
    try {
        return readRecord(path);
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
}

function withTemporaryFile(target, bytes, mode, publish) {
    if (bytes.length > MAX_FILE_BYTES) throw new Error('The saved record would exceed 20 MiB.');
    const temp = join(dirname(target), `.silly-mcp-${randomUUID()}.tmp`);
    const file = openSync(temp, 'wx', mode);
    try {
        try {
            writeFileSync(file, bytes);
        } finally {
            closeSync(file);
        }
        publish(temp);
    } finally {
        try {
            unlinkSync(temp);
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
}

export function updateRecord(target, revision, apply, edit) {
    const record = requireRevision(target, revision);
    const { bytes, ...result } = edit(record.bytes);
    if (!apply || record.bytes.equals(bytes)) return { ...result, revision, applied: false };
    withTemporaryFile(target, bytes, record.mode, temp => {
        requireRevision(target, revision);
        renameSync(temp, target);
    });
    return { ...result, revision: revisionOf(bytes), applied: true };
}

export function requireFreeName(target) {
    if (lstatSync(target, { throwIfNoEntry: false })) {
        throw new Error('A record with the requested name already exists.');
    }
}

export function createRecord(target, bytes, apply, mode = 0o600) {
    requireFreeName(target);
    if (bytes.length > MAX_FILE_BYTES) throw new Error('The saved record would exceed 20 MiB.');
    if (apply) {
        withTemporaryFile(target, bytes, mode, temp => {
            try {
                linkSync(temp, target);
            } catch (error) {
                if (error.code === 'EEXIST') throw new Error('A record with the requested name already exists.');
                throw error;
            }
        });
    }
    return { applied: apply, ...(apply && { revision: revisionOf(bytes) }) };
}

export function moveRecord(source, target, record, bytes = record.bytes) {
    const written = createRecord(target, bytes, true, record.mode);
    try {
        requireRevision(source, record.revision);
        unlinkSync(source);
    } catch (error) {
        try {
            requireRevision(target, written.revision);
            unlinkSync(target);
        } catch {
            throw new Error('The original record was preserved. Check the destination before retrying.');
        }
        throw error;
    }
    return written;
}

export function readChatMetadata(path) {
    const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        if (!fstatSync(file).isFile()) throw new Error('Chat must be a regular file.');
        const parts = [];
        const chunk = Buffer.alloc(8192);
        for (let size = 0; size < MAX_FILE_BYTES; size += chunk.length) {
            const count = readSync(file, chunk);
            const newline = chunk.subarray(0, count).indexOf(10);
            if (newline >= 0 || count === 0) {
                parts.push(chunk.subarray(0, newline >= 0 ? newline : count));
                const header = Buffer.concat(parts);
                return header.length ? decode(header).chat_metadata : undefined;
            }
            parts.push(Buffer.from(chunk.subarray(0, count)));
        }
        throw new Error('Chat metadata exceeds 20 MiB.');
    } finally {
        closeSync(file);
    }
}

export function patchFields(item, patch) {
    const changes = [];
    for (const [field, after] of Object.entries(patch)) {
        const before = item[field];
        if (JSON.stringify(before) !== JSON.stringify(after)) {
            changes.push({ field, before, after });
            item[field] = after;
        }
    }
    return changes;
}
