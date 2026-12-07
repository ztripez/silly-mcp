import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { listenerSettings } from '../server-plugin/listener-settings.js';

test('listener settings persist across loads, validate values, and respect environment overrides', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'silly-mcp-settings-'));
    const path = join(directory, 'settings.json');
    try {
        const settings = listenerSettings(path, {});
        assert.deepEqual(settings.read().settings, { bind: '127.0.0.1', port: 8755 });
        settings.save({ bind: '::', port: 8760 });
        const overridden = listenerSettings(path, { SILLY_MCP_BIND: '192.168.1.50' });
        assert.deepEqual(overridden.read(), {
            settings: { bind: '192.168.1.50', port: 8760 },
            overrides: { bind: true, port: false },
        });
        assert.throws(() => overridden.save({ bind: '0.0.0.0' }), /controlled by an environment variable/);
        assert.throws(() => overridden.save({ port: 65536 }), /port from 1 to 65535/);
        assert.throws(() => settings.save({ bind: 'https://localhost' }), /IPv4 or IPv6/);
        assert.throws(() => settings.save({ token: 'secret' }), /Unknown listener setting/);
        overridden.save({ port: 8761 });
        assert.deepEqual(listenerSettings(path, {}).read().settings, { bind: '::', port: 8761 });
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
});
