import { saveSettings } from '/script.js';
import {
    getScriptsByType, isPresetScriptsAllowed, isScopedScriptsAllowed, SCRIPT_TYPES,
} from '/scripts/extensions/regex/engine.js';
import { regexFromString } from '/scripts/utils.js';
import { context, getCard, persistedProfileSettings } from './tavern.js';
import { requireUnchanged } from './models.js';

export const REGEX_SCOPES = {
    global: 'Global',
    character: 'Active character',
    preset: 'Active preset',
};
export const REGEX_PLACEMENTS = {
    1: 'User input', 2: 'Assistant output', 3: 'Slash commands', 5: 'World Info', 6: 'Reasoning',
};

export function regexTarget(scope) {
    const st = context();
    if (scope === 'character') {
        const card = st.characters[st.characterId];
        return card ? { avatar: card.avatar, label: card.name, allowed: isScopedScriptsAllowed(card) } : null;
    }
    if (scope === 'preset') {
        const name = st.getPresetManager()?.getSelectedPresetName();
        return name ? { api: st.mainApi, name, label: name, allowed: isPresetScriptsAllowed(st.mainApi, name) } : null;
    }
    return { label: 'Global', allowed: true };
}

export async function inspectRegex(scope) {
    const target = regexTarget(scope);
    if (!target) return { target: null, rules: [] };
    const options = { allowedOnly: false };
    let rules;
    if (scope === 'character') {
        const card = await getCard(target.avatar);
        rules = card.data?.extensions?.regex_scripts;
    } else {
        const type = scope === 'preset' ? SCRIPT_TYPES.PRESET : SCRIPT_TYPES.GLOBAL;
        rules = getScriptsByType(type, options);
    }
    const saved = scope === 'global' ? (await persistedProfileSettings()).extension_settings?.regex ?? [] : undefined;
    requireUnchanged(target, regexTarget(scope), 'The Regex target');
    return { target, rules: structuredClone(Array.isArray(rules) ? rules : []), saved };
}

export async function saveRegex(scope, before, rules) {
    requireUnchanged(before, await inspectRegex(scope), 'This Regex list');
    if (scope === 'character') {
        const st = context();
        await st.writeExtensionField(st.characterId, 'regex_scripts', rules);
    } else if (scope === 'preset') {
        await context().getPresetManager().writePresetExtensionField({
            name: before.target.name, path: 'regex_scripts', value: rules,
        });
    } else {
        requireUnchanged(before.saved, before.rules, 'The saved global Regex rules');
        context().extensionSettings.regex = rules;
        await saveSettings();
    }
    const current = await inspectRegex(scope);
    requireUnchanged(rules, current.saved ?? current.rules, 'The saved Regex list');
}

export function regexFields(rule = {}) {
    return {
        scriptName: rule.scriptName ?? '',
        findRegex: rule.findRegex ?? '',
        replaceString: rule.replaceString ?? '',
        trimStrings: rule.trimStrings ?? [],
        placement: rule.placement ?? [],
        disabled: rule.disabled ?? true,
        markdownOnly: rule.markdownOnly ?? false,
        promptOnly: rule.promptOnly ?? false,
        runOnEdit: rule.runOnEdit ?? false,
        substituteRegex: Number(rule.substituteRegex ?? 0),
        minDepth: rule.minDepth ?? null,
        maxDepth: rule.maxDepth ?? null,
    };
}

export function validateRegex(rule) {
    if (!rule.scriptName.trim()) throw new Error('Enter a rule name.');
    if (rule.findRegex.length > 2000 || !regexFromString(rule.findRegex)) throw new Error('Enter a valid regular expression up to 2,000 characters.');
    if ([rule.minDepth, rule.maxDepth].some(depth => depth !== null && !Number.isInteger(depth))) {
        throw new Error('Regex depths must be whole numbers.');
    }
    if (rule.minDepth !== null && rule.maxDepth !== null && rule.minDepth > rule.maxDepth) {
        throw new Error('Minimum depth must be less than or equal to maximum depth.');
    }
    return rule;
}

export function importRegexRule(raw) {
    if (!raw || typeof raw.findRegex !== 'string' || typeof raw.scriptName !== 'string'
        || typeof raw.replaceString !== 'string') {
        throw new Error('Choose a native SillyTavern Regex rule JSON file.');
    }
    const rule = regexFields(raw);
    if (!Array.isArray(rule.trimStrings) || rule.trimStrings.some(item => typeof item !== 'string')
        || !Array.isArray(rule.placement) || rule.placement.some(item => !Number.isInteger(item))) {
        throw new Error('The rule contains invalid trim strings or placements.');
    }
    return { ...validateRegex(rule), id: context().uuidv4(), disabled: true };
}

export async function testRegex(rule, sample) {
    const { source, flags } = regexFromString(rule.findRegex) ?? {};
    if (source === undefined || rule.findRegex.length > 2000) throw new Error('Enter a valid regular expression up to 2,000 characters.');
    if (sample.length > 4000 || rule.replaceString.length > 4000) {
        throw new Error('Use up to 4,000 characters of sample and replacement text.');
    }
    const worker = new Worker(new URL('./regex-worker.js', import.meta.url), { type: 'module' });
    let timer;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => reject(new Error('The Regex test exceeded its time limit.')), 1200);
            worker.onmessage = event => {
                if (event.data.error) reject(new Error(event.data.error));
                else resolve(event.data.result);
            };
            worker.onerror = () => reject(new Error('The Regex tester could not start.'));
            worker.postMessage({ source, flags, sample, replacement: rule.replaceString, trims: rule.trimStrings });
        });
    } finally {
        clearTimeout(timer);
        worker.terminate();
    }
}
