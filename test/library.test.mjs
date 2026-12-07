import assert from 'node:assert/strict';
import test from 'node:test';
import { automationFindings, missingAssignments } from '../library.js';

test('library health reports dangling assignments from saved settings', () => {
    const config = {
        config: { setList: [{ set: 'Available' }, { set: 'Gone' }] },
        characterConfigs: { 'guide.png': { setList: [{ set: 'Gone' }] } },
    };
    const chat = { setList: [{ set: 'Old' }] };
    assert.deepEqual(missingAssignments(config, chat, new Set(['Available']), [{ avatar: 'guide.png', name: 'Guide' }]), [
        { label: 'Global', target: 'global', name: 'Gone' },
        { label: 'Active chat', target: 'chat', name: 'Old' },
        { label: 'Guide', target: 'guide.png', name: 'Gone' },
    ]);
});

test('lore automation health reports missing and ambiguous matches separately', () => {
    const books = [['City', {
        11: { automationId: 'missing' },
        12: { comment: 'Harbor', automationId: 'multiple' },
        13: { automationId: 'unique' },
        14: {},
    }]];
    const sets = [
        { qrList: [{ automationId: 'unique' }, { automationId: 'multiple' }] },
        { qrList: [{ automationId: 'multiple' }] },
    ];
    assert.deepEqual(automationFindings(books, sets), [
        { book: 'City', id: '11', label: 'Entry #11', automationId: 'missing', count: 0 },
        { book: 'City', id: '12', label: 'Harbor', automationId: 'multiple', count: 2 },
    ]);
});
