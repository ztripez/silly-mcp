import { join } from 'node:path';
import { decode, filename, listNames, readRecord } from './records.js';

export function decodePng(value) {
    const bytes = Buffer.from(value, 'base64');
    const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    if (!bytes.subarray(0, 8).equals(signature) || bytes.toString('base64') !== value) {
        throw new Error('Use a PNG encoded as standard padded base64.');
    }
    return bytes;
}

export function quickReplySets(directory) {
    return listNames(directory, '.json').map(file => {
        const data = decode(readRecord(join(directory, filename(file, '.json'))).bytes);
        return { file, name: data.name ?? file };
    });
}

const legacyFlags = {
    isHidden: 'hidden', executeOnStartup: 'autoExecute_appStartup', executeOnUser: 'autoExecute_userMessage',
    executeOnAi: 'autoExecute_botMessage', executeOnChatChange: 'autoExecute_chatLoad',
    executeOnGroupMemberDraft: 'autoExecute_groupMemberDraft', executeOnNewChat: 'autoExecute_newChat',
    executeBeforeGeneration: 'autoExecute_beforeGeneration',
};

export function quickReplyItems(data) {
    if (data.version === 2 && Array.isArray(data.qrList)) return data.qrList;
    if (!Array.isArray(data.quickReplySlots)) throw new Error('The saved Quick Reply set does not contain replies.');
    return data.quickReplySlots.map((slot, index) => {
        const flags = Object.fromEntries(Object.entries(legacyFlags).map(([field, legacy]) => [field, !!slot[legacy]]));
        return {
            id: index + 1, label: slot.label ?? '', title: slot.title ?? '', message: slot.mes ?? '',
            contextList: (slot.contextMenu ?? []).map(link => ({ set: link.preset, isChained: !!link.chain })),
            automationId: slot.automationId ?? '', ...flags,
        };
    });
}

export function portableQuickReplySet(data, name, knownSets) {
    const qrList = quickReplyItems(data);
    const ids = new Set();
    const unresolved = new Set();
    const originalName = data.name ?? name;
    const replies = qrList.map(reply => {
        if (!Number.isSafeInteger(reply?.id) || reply.id < 0 || ids.has(reply.id) || typeof reply.message !== 'string') {
            throw new Error('Quick Replies need unique nonnegative numeric IDs and text messages.');
        }
        ids.add(reply.id);
        const contextList = (reply.contextList ?? []).map(link => {
            if (typeof link?.set !== 'string' || !link.set) throw new Error('Quick Reply context links need a set name.');
            const set = link.set === originalName ? name : link.set;
            if (set !== name && !knownSets.has(set)) unresolved.add(set);
            return { ...link, set };
        });
        return { ...reply, contextList };
    });
    const { quickReplySlots, ...fields } = data;
    const set = {
        disableSend: !!fields.quickActionEnabled, placeBeforeInput: !!fields.placeBeforeInputEnabled,
        injectInput: !!fields.AutoInputInject, ...fields, version: 2, name, qrList: replies,
        idIndex: replies.reduce((max, reply) => Math.max(max, reply.id), Number.isSafeInteger(fields.idIndex) ? fields.idIndex : 0),
    };
    return { set, unresolved: [...unresolved] };
}
