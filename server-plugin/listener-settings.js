import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';

const defaults = { bind: '127.0.0.1', port: 8755 };

export function validateListenerSettings({ bind, port }) {
    if (typeof bind !== 'string' || !isIP(bind) || bind.includes('%')) {
        throw new TypeError('Enter an IPv4 or IPv6 bind address without a zone ID.');
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new TypeError('Enter a port from 1 to 65535.');
    }
}

export function listenerSettings(path, env = process.env) {
    const overrides = { bind: env.SILLY_MCP_BIND !== undefined, port: env.SILLY_MCP_PORT !== undefined };

    function readSaved() {
        let contents;
        try {
            contents = readFileSync(path, 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return { ...defaults };
            throw error;
        }
        const { bind, port } = JSON.parse(contents);
        validateListenerSettings({ bind, port });
        return { bind, port };
    }

    return {
        read() {
            const saved = readSaved();
            return {
                settings: {
                    bind: env.SILLY_MCP_BIND ?? saved.bind,
                    port: overrides.port ? Number(env.SILLY_MCP_PORT) : saved.port,
                },
                overrides,
            };
        },
        save(patch) {
            if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
                throw new TypeError('Provide bind address or port settings.');
            }
            for (const key of Object.keys(patch)) {
                if (!Object.hasOwn(defaults, key)) throw new TypeError('Unknown listener setting.');
                if (overrides[key]) throw new TypeError('That setting is controlled by an environment variable.');
            }
            const next = { ...readSaved(), ...patch };
            validateListenerSettings(next);

            const temporary = `${path}.${randomUUID()}.tmp`;
            const file = openSync(temporary, 'wx', 0o600);
            try {
                try {
                    writeFileSync(file, JSON.stringify(next, null, 2) + '\n');
                } finally {
                    closeSync(file);
                }
                renameSync(temporary, path);
            } finally {
                try {
                    unlinkSync(temporary);
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error;
                }
            }
        },
    };
}
