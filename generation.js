import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { worldSettings } from './links.js';
import { loreEntries } from './lore.js';
import { decode, filename, readOptionalRecord } from './records.js';

const promptLimit = 48_000;
const loreLimit = 8_000;
const replyLimit = 250_000;
const timeoutMs = 60_000;
const textProviderUrls = {
    featherless: 'https://api.featherless.ai/v1',
    mancer: 'https://neuro.mancer.tech',
    togetherai: 'https://api.together.xyz',
    infermaticai: 'https://api.totalgpt.ai',
    dreamgen: 'https://dreamgen.com',
    openrouter: 'https://openrouter.ai/api',
};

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

function pick(source, keys) {
    return Object.fromEntries(keys.filter(key => source[key] !== undefined).map(key => [key, source[key]]));
}

function chatCompletion(settings, messages) {
    const source = settings.chat_completion_source ?? 'openai';
    const model = settings[source === 'makersuite' ? 'google_model' : source + '_model'];
    if (!model && !['custom', 'azure_openai'].includes(source)) {
        throw new Error('Select a model in your SillyTavern API Connections settings.');
    }
    const body = {
        ...pick(settings, [
            'custom_url', 'custom_include_body', 'custom_exclude_body', 'custom_include_headers',
            'custom_prompt_post_processing', 'azure_base_url', 'azure_deployment_name', 'azure_api_version',
            'assistant_prefill', 'use_sysprompt', 'vertexai_auth_mode', 'vertexai_region', 'vertexai_express_project_id',
            'nanogpt_provider', 'nanogpt_payg_override', 'zai_endpoint', 'minimax_endpoint', 'siliconflow_endpoint',
            'pollinations_endpoint', 'workers_ai_account_id', 'enable_web_search', 'reasoning_effort', 'verbosity',
        ]),
        chat_completion_source: source,
        model: source === 'openrouter' && model === 'OR_Website' ? null : model,
        messages, stream: false, max_tokens: settings.openai_max_tokens ?? 1024,
        temperature: settings.temp_openai, top_p: settings.top_p_openai,
        frequency_penalty: settings.freq_pen_openai, presence_penalty: settings.pres_pen_openai,
    };
    if (['claude', 'openai', 'mistralai', 'makersuite', 'vertexai', 'deepseek', 'xai', 'zai', 'moonshot'].includes(source)) {
        Object.assign(body, pick(settings, ['reverse_proxy', 'proxy_password']));
    }
    if (['claude', 'makersuite', 'vertexai', 'openrouter', 'cohere', 'chutes', 'nanogpt', 'electronhub'].includes(source)) {
        body.top_k = settings.top_k_openai;
    }
    if (['openrouter', 'chutes', 'nanogpt'].includes(source)) {
        Object.assign(body, { min_p: settings.min_p_openai, top_a: settings.top_a_openai, repetition_penalty: settings.repetition_penalty_openai });
    }
    if (source === 'openrouter') {
        Object.assign(body, {
            use_fallback: settings.openrouter_use_fallback, middleout: settings.openrouter_middleout,
            provider: settings.openrouter_providers, quantizations: settings.openrouter_quantizations,
            allow_fallbacks: settings.openrouter_allow_fallbacks,
        });
    }
    if ((['openai', 'azure_openai'].includes(source) && /^(o[134]|gpt-5)/.test(model))
        || (source === 'openrouter' && /^openai\/(o[134]|gpt-5)/.test(model))) {
        body.max_completion_tokens = body.max_tokens;
        delete body.max_tokens;
        if (!/chat-latest/.test(model)) {
            for (const key of ['temperature', 'top_p', 'frequency_penalty', 'presence_penalty']) delete body[key];
        }
    }
    return body;
}

function textCompletion(profile, messages, names) {
    const settings = profile.textgenerationwebui_settings ?? {};
    const type = settings.type;
    const endpoint = settings.server_urls?.[type] || (Object.hasOwn(textProviderUrls, type) ? textProviderUrls[type] : settings.api_server_textgenerationwebui);
    if (!type || !endpoint) throw new Error('Set the Text Completion API type and server in SillyTavern.');
    const model = type === 'huggingface' ? 'tgi' : settings[type + '_model']
        ?? (['generic', 'ooba'].includes(type) ? settings.custom_model : undefined);
    if (type === 'ollama' && !model) throw new Error('Select an Ollama model in SillyTavern.');
    const prompt = [...messages.map(row => {
        if (row.role === 'system') return row.content;
        return (row.role === 'user' ? names.user : names.character) + ': ' + row.content;
    }), names.character + ':'].join('\n\n');
    const tokens = profile.amount_gen ?? 1024;
    return {
        ...pick(settings, ['top_p', 'top_k', 'min_p', 'top_a', 'add_bos_token', 'skip_special_tokens', 'ban_eos_token']),
        ...(type === 'openrouter' && {
            provider: settings.openrouter_providers,
            quantizations: settings.openrouter_quantizations,
            allow_fallbacks: settings.openrouter_allow_fallbacks,
        }),
        api_server: endpoint, api_type: type, model, prompt, stream: false,
        temperature: settings.temp, repetition_penalty: settings.rep_pen, num_predict: tokens, n_predict: tokens,
        max_new_tokens: tokens, max_tokens: tokens, truncation_length: profile.max_context,
    };
}

// These are SillyTavern's own non-streaming generation handlers. Give them the
// authenticated user and an isolated socket event source for cancellation.
function runNative(router, user, body, signal) {
    return new Promise((resolve, reject) => {
        const socket = new EventEmitter();
        const headers = {};
        let timer;
        const finish = (error, value) => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            if (error) reject(error);
            else resolve(value);
        };
        const abort = () => {
            finish(new Error('The SillyTavern generation was cancelled.'));
            socket.emit('close');
        };
        if (signal?.aborted) return abort();
        timer = setTimeout(() => {
            finish(new Error('The SillyTavern generation timed out.'));
            socket.emit('close');
        }, timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        const response = {
            statusCode: 200, writableEnded: false, headersSent: false,
            status(code) { this.statusCode = code; return this; },
            setHeader(key, value) { headers[key.toLowerCase()] = value; return this; },
            getHeader(key) { return headers[key.toLowerCase()]; },
            sendStatus(code) { return this.status(code).send(); },
            json(value) { return this.send(value); },
            end(value) { return this.send(value); },
            send(value) {
                this.headersSent = this.writableEnded = true;
                if (this.statusCode >= 400 || value?.error) {
                    const status = Number(value?.status) || this.statusCode;
                    finish(new Error(status >= 400 ? 'SillyTavern generation failed (HTTP ' + status + ').'
                        : 'SillyTavern generation failed. Check the server log.'));
                } else finish(null, value);
                return this;
            },
        };
        try {
            router.handle({ method: 'POST', url: '/generate', body, user, socket, headers: {}, query: {} }, response, () => {
                finish(new Error('SillyTavern generation route is unavailable.'));
            });
        } catch {
            finish(new Error('The SillyTavern generation route failed.'));
        }
    });
}

export function nativeChatCompletion({ chatRouter, textRouter, user }) {
    return async (messages, signal, names) => {
        const record = readOptionalRecord(join(user.directories.root, 'settings.json'));
        const settings = record ? decode(record.bytes) : {};
        let result;
        if (settings.main_api === 'textgenerationwebui') {
            result = await runNative(textRouter, user, textCompletion(settings, messages, names), signal);
        } else if (settings.main_api === 'openai' || (!settings.main_api && settings.oai_settings)) {
            result = await runNative(chatRouter, user, chatCompletion(settings.oai_settings ?? settings, messages), signal);
        } else {
            throw new Error('chat_generate supports SillyTavern Chat Completion and Text Completion connections. Select one in API Connections.');
        }
        const reply = result?.choices?.[0]?.message?.content ?? result?.choices?.[0]?.text ?? result?.content ?? result?.response;
        if (typeof reply !== 'string' || !reply.trim() || reply.length > replyLimit) {
            throw new Error('SillyTavern returned no usable text reply.');
        }
        return reply;
    };
}
