import { join } from 'node:path';
import { worldSettings } from './links.js';
import { loreEntries } from './lore.js';
import { decode, filename, readOptionalRecord } from './records.js';

const promptLimit = 48_000;
const loreLimit = 8_000;
const replyLimit = 250_000;
const responseLimit = 1_048_576;
const timeoutMs = 60_000;

function matchesKeyword(keyword, text, caseSensitive, wholeWords) {
    if (typeof keyword !== 'string' || !keyword.trim() || /^\/.*\/[a-z]*$/is.test(keyword)) return false;
    const term = keyword.trim();
    if (!wholeWords) {
        return caseSensitive ? text.includes(term) : text.toLowerCase().includes(term.toLowerCase());
    }
    const literal = term.replace(/[.*+?^\${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[^\\p{L}\\p{N}_])' + literal + '(?=$|[^\\p{L}\\p{N}_])', caseSensitive ? 'u' : 'iu').test(text);
}

function loreMatches(entry, history, settings, character) {
    if (entry?.disable || typeof entry?.content !== 'string' || !entry.content.trim()
        || ![0, 1, undefined].includes(entry.position)
        || entry.vectorized || entry.group || entry.delayUntilRecursion || entry.sticky || entry.cooldown || entry.delay
        || (entry.useProbability && Number(entry.probability ?? 100) < 100)
        || (entry.triggers?.length && !entry.triggers.includes('normal'))) return false;
    const filter = entry.characterFilter;
    const tags = settings.tag_map?.[character + '.png'] ?? [];
    for (const [options, matches] of [
        [filter?.names, () => filter.names.includes(character)],
        [filter?.tags, () => filter.tags.some(tag => tags.includes(tag))],
    ]) {
        if (options?.length && matches() === Boolean(filter.isExclude)) return false;
    }
    if (entry.constant) return true;
    const depth = entry.scanDepth ?? settings.world_info?.world_info_depth ?? settings.world_info_depth ?? 2;
    const text = depth > 0 ? history.slice(-Math.min(depth, 100)).map(message => message.content).join('\n') : '';
    const match = keyword => matchesKeyword(keyword, text,
        entry.caseSensitive ?? settings.world_info?.world_info_case_sensitive ?? settings.world_info_case_sensitive,
        entry.matchWholeWords ?? settings.world_info?.world_info_match_whole_words ?? settings.world_info_match_whole_words);
    if (!entry.key?.some(match)) return false;
    if (!entry.selective || !entry.keysecondary?.length) return true;
    const hits = entry.keysecondary.map(match);
    switch (entry.selectiveLogic) {
        case 1: return !hits.every(Boolean);
        case 2: return !hits.some(Boolean);
        case 3: return hits.every(Boolean);
        default: return hits.some(Boolean);
    }
}

function collectLore(directories, settings, character, card, metadata, history) {
    const worlds = worldSettings(settings, false);
    const extra = worlds.charLore?.find(link => link.name === character)?.extraBooks ?? [];
    const names = new Set([...(worlds.globalSelect ?? []), card.extensions?.world, ...extra, metadata.world_info]);
    const candidates = [];
    for (const name of names) {
        if (!name) continue;
        const record = readOptionalRecord(join(directories.worlds, filename(name, '.json')));
        if (!record) continue;
        for (const [id, entry] of Object.entries(loreEntries(decode(record.bytes)))) {
            if (loreMatches(entry, history, settings, character)) candidates.push({ book: name, id, entry });
        }
    }
    return candidates.sort((a, b) => (b.entry.order ?? 100) - (a.entry.order ?? 100));
}

export function buildChatPrompt(directories, { character, card, metadata, messages, text, userName }) {
    const data = card.data ?? card;
    const settings = directories.root ? readOptionalRecord(join(directories.root, 'settings.json')) : undefined;
    const savedSettings = settings ? decode(settings.bytes) : {};
    const expand = text => text.replace(/{{\s*(char|user)\s*}}/gi, (_, kind) => kind.toLowerCase() === 'char' ? data.name : userName);
    const history = messages.filter(row => !row.is_system && typeof row.mes === 'string' && row.mes.trim())
        .map(row => ({ role: row.is_user ? 'user' : 'assistant', content: row.mes }));
    if (!history.length && typeof data.first_mes === 'string' && data.first_mes.trim()) {
        history.push({ role: 'assistant', content: expand(data.first_mes).slice(0, 8_000) });
    }
    // Reserve room for the character instructions and matched lore before keeping recent turns.
    const recent = [];
    let remaining = promptLimit - 20_000 - text.length;
    for (let index = history.length - 1; index >= 0 && recent.length < 100; index--) {
        if (history[index].content.length > remaining) break;
        recent.unshift(history[index]);
        remaining -= history[index].content.length;
    }
    const conversation = [...recent, { role: 'user', content: text }];
    const before = [];
    const after = [];
    const matchedLore = [];
    let loreBudget = loreLimit;
    for (const { book, id, entry } of collectLore(directories, savedSettings, character, data, metadata, conversation)) {
        if (matchedLore.length === 64) break;
        const content = expand(entry.content);
        if (content.length > loreBudget) continue;
        loreBudget -= content.length;
        (entry.position === 1 ? after : before).push(content);
        matchedLore.push({ book, id });
    }
    const characterText = [
        data.description, data.personality, metadata.scenario ?? data.scenario, data.mes_example,
    ].filter(value => typeof value === 'string' && value.trim()).map(expand).join('\n\n').slice(0, 6_000);
    const instructions = typeof data.system_prompt === 'string' && data.system_prompt.trim()
        ? expand(data.system_prompt).slice(0, 4_000) : 'Reply in character as ' + data.name + '.';
    const post = typeof data.post_history_instructions === 'string' ? expand(data.post_history_instructions).slice(0, 1_000) : '';
    const system = [instructions, ...before, characterText, ...after].filter(Boolean).join('\n\n');
    return {
        messages: [{ role: 'system', content: system }, ...conversation, ...(post ? [{ role: 'system', content: post }] : [])],
        matchedLore,
    };
}

export function configuredChatCompletion(env = process.env) {
    const endpoint = env.SILLY_MCP_CHAT_COMPLETIONS_URL;
    const model = env.SILLY_MCP_CHAT_MODEL;
    const key = env.SILLY_MCP_CHAT_API_KEY;
    return async (messages, signal) => {
        if (!endpoint || !model) throw new Error('Set SILLY_MCP_CHAT_COMPLETIONS_URL and SILLY_MCP_CHAT_MODEL on the SillyTavern server to use chat_generate.');
        let url;
        try {
            url = new URL(endpoint);
        } catch {
            throw new Error('The configured chat completion URL is invalid.');
        }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
            throw new Error('The chat completion URL must use HTTP or HTTPS without embedded credentials.');
        }
        const timeout = AbortSignal.timeout(timeoutMs);
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...(key && { Authorization: 'Bearer ' + key }) },
                body: JSON.stringify({ model, messages, stream: false, max_tokens: 1024 }),
                redirect: 'error',
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
        } catch {
            throw new Error(timeout.aborted ? 'The chat completion timed out.' : 'The configured chat completion backend could not be reached.');
        }
        if (!response.ok) {
            await response.body?.cancel();
            throw new Error('The chat completion backend returned HTTP ' + response.status + '.');
        }
        let result;
        try {
            let bytes = 0;
            const chunks = [];
            for await (const chunk of response.body) {
                bytes += chunk.length;
                if (bytes > responseLimit) throw new Error('Response too large.');
                chunks.push(chunk);
            }
            result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
            throw new Error(timeout.aborted ? 'The chat completion timed out.' : 'The chat completion backend returned an invalid response.');
        }
        const reply = result?.choices?.[0]?.message?.content;
        if (typeof reply !== 'string' || !reply.trim() || reply.length > replyLimit) {
            throw new Error('The chat completion backend returned no usable text reply.');
        }
        return reply;
    };
}
