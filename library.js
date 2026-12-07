export function missingAssignments(config, activeChat, knownSets, cards) {
    const targets = [
        ['Global', 'global', config?.config],
        ['Active chat', 'chat', activeChat],
        ...Object.entries(config?.characterConfigs ?? {}).map(([avatar, links]) => [
            cards.find(card => card.avatar === avatar)?.name ?? avatar, avatar, links,
        ]),
    ];
    return targets.flatMap(([label, target, links]) => (links?.setList ?? [])
        .filter(link => typeof link.set === 'string' && !knownSets.has(link.set))
        .map(link => ({ label, target, name: link.set })));
}

export function automationFindings(books, sets) {
    const counts = new Map();
    for (const { qrList, quickReplySlots } of sets) {
        for (const reply of qrList ?? quickReplySlots ?? []) {
            if (reply.automationId) counts.set(reply.automationId, (counts.get(reply.automationId) ?? 0) + 1);
        }
    }

    return books.flatMap(([book, entries]) => Object.entries(entries).flatMap(([id, entry]) => {
        if (!entry.automationId) return [];
        const count = counts.get(entry.automationId) ?? 0;
        return count === 1 ? [] : [{
            book, id, label: entry.comment || `Entry #${id}`, automationId: entry.automationId, count,
        }];
    }));
}
