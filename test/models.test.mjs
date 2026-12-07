import assert from 'node:assert/strict';
import test from 'node:test';
import { inactiveScriptSet, SCRIPT_TRIGGERS, worldFromImport } from '../models.js';

test('Quick Reply imports clear every automatic trigger and omit unexpected properties', () => {
    const triggerFlags = Object.fromEntries(Object.keys(SCRIPT_TRIGGERS).map(key => [key, true]));
    const source = {
        version: 2,
        name: 'Source',
        qrList: [{
            id: 21,
            label: 'Greeting',
            message: '/pass greeting',
            automationId: 'find-greeting',
            onExecute: 'unexpected',
            ...triggerFlags,
        }],
    };
    const [reply] = inactiveScriptSet(source, 'Imported').qrList;

    assert.equal(reply.message, '/pass greeting');
    assert.equal(reply.automationId, '');
    assert.equal(Object.hasOwn(reply, 'onExecute'), false);
    for (const key of Object.keys(SCRIPT_TRIGGERS)) {
        assert.equal(reply[key], false);
        assert.equal(source.qrList[0][key], true);
    }
});

test('lorebook imports keep entry extensions and reject ambiguous IDs', () => {
    const original = {
        entries: { 3: { uid: 3, content: 'Dispatch', extensions: { custom: true } } },
        extensions: { category: 'History' },
    };
    assert.deepEqual(worldFromImport(original), original);
    assert.throws(() => worldFromImport({
        entries: { ...original.entries, 4: { uid: 3, content: 'Duplicate' } },
    }), /duplicate lore entry ID/);
});
