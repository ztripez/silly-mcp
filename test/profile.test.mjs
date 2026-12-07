import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { profileTools } from '../server-plugin/profile.js';

test('MCP edits stay within the profile, are previewed by default, and reject stale revisions', async () => {
    const worlds = await mkdtemp(join(tmpdir(), 'silly-mcp-profile-'));
    try {
        const path = join(worlds, 'Harbor.json');
        await writeFile(path, JSON.stringify({
            entries: { 5: { uid: 5, content: 'Old', extensions: { keep: true } } },
        }));
        await symlink(path, join(worlds, 'Alias.json'));
        const tools = profileTools({ worlds }, null);
        assert.throws(() => tools.get('lorebook', '../Harbor'), /Invalid profile record name/);
        assert.throws(() => tools.get('lorebook', 'Alias'), { code: 'ELOOP' });
        assert.deepEqual((await tools.list('lorebook', {})).names, ['Harbor']);
        const before = tools.get('lorebook', 'Harbor');
        const args = { name: 'Harbor', id: 5, revision: before.revision, fields: { content: 'Updated' } };
        assert.deepEqual(tools.updateLore(args).changes, [{ field: 'content', before: 'Old', after: 'Updated' }]);
        assert.equal(tools.get('lorebook', 'Harbor').revision, before.revision);
        assert.equal(tools.updateLore({ ...args, apply: true }).applied, true);
        assert.throws(() => tools.updateLore({ ...args, apply: true }), /saved record changed/);
        assert.deepEqual(tools.get('lorebook', 'Harbor').data.entries[5], {
            uid: 5, content: 'Updated', extensions: { keep: true },
        });
    } finally {
        await rm(worlds, { recursive: true, force: true });
    }
});
