import {
    SCRIPT_TRIGGERS, cardFields, changes, findName, inactiveScriptSet, loreFields,
    requireUnchanged, safeName, scriptFields, worldFromImport,
} from './models.js';
import * as st from './tavern.js';

const TABS = { characters: 'Characters', lore: 'World Info', scripts: 'Scripts' };
const CARD_LABELS = {
    description: 'Description', first_mes: 'First greeting',
    alternate_greetings: 'Alternate greetings', world: 'Primary lorebook',
};
const LORE_LABELS = {
    comment: 'Title', key: 'Keywords', keysecondary: 'Secondary keywords', selective: 'Require secondary keywords',
    constant: 'Always active', order: 'Priority', content: 'Content', disable: 'Disabled',
    automationId: 'Automation ID',
};
const SCRIPT_LABELS = {
    label: 'Label', message: 'STscript or reply text', title: 'Tooltip',
    automationId: 'Automation ID', ...SCRIPT_TRIGGERS,
};

function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) {
        if (value !== false && value != null) node.setAttribute(key, value === true ? '' : value);
    }
    node.append(...children);
    return node;
}

function download(name, data) {
    const blob = data instanceof Blob ? data : new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = element('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function field(name, label, value, { multiline = false, options, type = 'text', required = false } = {}) {
    const attributes = { name, required };
    let input;
    if (options) {
        input = element('select', attributes,
            ...options.map(([value, label]) => element('option', { value }, label)));
    } else {
        input = multiline ? element('textarea', { ...attributes, rows: 4 })
            : element('input', { ...attributes, type });
    }
    if (type === 'checkbox') input.checked = value;
    else input.value = value ?? '';
    return element('label', { class: type === 'checkbox' ? 'sat-check' : 'sat-field' },
        ...(type === 'checkbox' ? [input, label] : [label, input]));
}

function button(label, action, attrs = {}) {
    const node = element('button', { type: 'button', class: 'menu_button', ...attrs }, label);
    node.addEventListener('click', action);
    return node;
}

function preview(title, items, { backup, apply = 'Apply', message } = {}) {
    const dialog = element('dialog', { class: 'sat-dialog sat-preview', 'aria-label': title });
    const body = element('div', { class: 'sat-preview-body' });
    if (message) body.append(element('p', {}, message));
    if (items.length) {
        const table = element('table', {},
            element('thead', {}, element('tr', {},
                ...['Field or item', 'Before', 'After'].map(text => element('th', { scope: 'col' }, text)))),
            element('tbody', {}, ...items.map(item => element('tr', {},
                element('th', { scope: 'row' }, item.label),
                element('td', {}, display(item.before)), element('td', {}, display(item.after))))));
        body.append(table);
    }
    const bar = element('div', { class: 'sat-actions' }, button('Cancel', () => dialog.close()));
    if (backup) bar.append(button('Download backup', backup));
    bar.append(button(apply, () => dialog.close('apply')));
    dialog.append(element('h3', {}, title), body, bar);
    document.body.append(dialog);
    return new Promise(resolve => {
        dialog.addEventListener('close', () => {
            resolve(dialog.returnValue === 'apply');
            dialog.remove();
        }, { once: true });
        dialog.showModal();
    });
}

function display(value) {
    if (value === undefined || value === null || value === '') return '—';
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function searchable(query, ...values) {
    const text = values.flat(Infinity).filter(value => value != null).join(' ').toLowerCase();
    return query.toLowerCase().trim().split(/\s+/).every(term => text.includes(term));
}

const readJson = async file => JSON.parse(await file.text());
const fileStem = name => name.replace(/\.[^.]+$/, '');
const lines = value => String(value).split('\n').map(line => line.trim()).filter(Boolean);
const text = (form, key) => String(form.get(key) ?? '');

class Toolbox {
    tab = 'characters';
    cards = [];
    worlds = [];
    sets = [];
    indexedLore = new Map();
    selectedCards = new Set();
    selectedLore = new Set();
    busy = false;

    constructor(dialog) {
        this.dialog = dialog;
        this.status = element('div', { class: 'sat-status', role: 'status' });
        this.nav = element('nav', { class: 'sat-actions', 'aria-label': 'Toolbox sections' });
        this.tools = element('div', { class: 'sat-actions sat-tools' });
        this.list = element('div', { class: 'sat-list' });
        this.detail = element('div', { class: 'sat-detail' });
        this.search = element('input', { type: 'search', 'aria-label': 'Search inventory' });
        this.search.addEventListener('input', () => this.renderList());
        const main = element('div', { class: 'sat-main' },
            element('aside', { class: 'sat-sidebar' }, this.search, this.list), this.detail);
        this.content = element('div', { class: 'sat-content' }, this.nav, this.tools, main);
        this.dialog.append(
            element('header', {}, element('h2', {}, 'Admin Toolbox'),
                button('Close', () => this.dialog.close(), { 'aria-label': 'Close toolbox' })),
            this.content, this.status);
        this.dialog.addEventListener('cancel', event => { if (this.busy) event.preventDefault(); });
        this.dialog.addEventListener('close', () => this.dialog.remove());
    }

    async refresh() {
        [this.cards, this.worlds] = await Promise.all([st.getCards(), st.getWorldNames()]);
        this.sets = st.getSets();
        this.indexedLore.clear();
    }

    async run(work) {
        if (this.busy) return;
        this.busy = true;
        this.content.inert = true;
        this.dialog.querySelector('header button').disabled = true;
        this.report('Working…');
        try {
            await work();
            if (this.status.textContent === 'Working…') this.report('');
        } catch (error) {
            this.report(error.message || String(error), true);
            console.error('[Admin Toolbox]', error);
        } finally {
            this.busy = false;
            this.content.inert = false;
            this.dialog.querySelector('header button').disabled = false;
        }
    }

    report(message, error = false) {
        this.status.textContent = message;
        this.status.classList.toggle('sat-error', error);
    }

    action(label, work, attrs) {
        return button(label, () => this.run(work), attrs);
    }

    async show(tab, key, subkey) {
        if (tab !== this.tab) this.search.value = '';
        this.tab = tab;
        this.key = key;
        this.subkey = subkey;
        this.card = null;
        this.world = null;
        this.script = null;
        this.selectedLore.clear();
        this.detail.replaceChildren();
        switch (tab) {
            case 'characters':
                if (key) this.card = await st.getCard(key);
                this.renderCharacter();
                break;
            case 'lore':
                if (key) {
                    this.world = await st.getWorld(key);
                    if (this.indexedLore.has(key)) this.indexedLore.set(key, this.world);
                }
                this.renderWorld();
                break;
            case 'scripts':
                if (key) {
                    const state = await st.inspectSet(key);
                    if (!state.live) throw new Error('Refresh the Quick Reply sets and try again.');
                    this.script = state;
                }
                this.renderScript();
                break;
        }
        this.renderTools();
        this.renderList();
    }

    renderTools() {
        this.nav.replaceChildren(...Object.entries(TABS).map(([id, label]) =>
            this.action(label, () => this.show(id), { 'aria-pressed': id === this.tab ? 'true' : 'false' })));

        const refresh = this.action('Refresh', async () => {
            const { tab, key, subkey } = this;
            await this.refresh();
            const exists = tab === 'characters' ? this.cards.some(card => card.avatar === key)
                : tab === 'lore' ? this.worlds.includes(key)
                    : this.sets.some(set => set.name === key);
            await this.show(tab, exists ? key : undefined, exists ? subkey : undefined);
        });
        const tools = [refresh];
        if (this.tab === 'characters') {
            tools.push(this.action('Import card', () => this.pickFile('.png,.json', file => this.importCharacter(file))),
                this.action('Tag selected cards', () => this.bulkTags()));
        } else if (this.tab === 'lore') {
            tools.push(this.action('New lorebook', () => this.createWorld()),
                this.action('Import lorebook', () => this.pickFile('.json', file => this.importWorld(file))),
                this.action('Index all lore for search', () => this.indexLore()));
        } else {
            tools.push(this.action('New set', () => this.createSet(), { disabled: !st.quickReplies() }),
                this.action('Import set', () => this.pickFile('.json', file => this.createSet(file)), { disabled: !st.quickReplies() }));
        }
        this.tools.replaceChildren(...tools);
    }

    renderList() {
        const query = this.search.value;
        const options = [];
        const row = (title, id, subkey, selection) => {
            const active = this.key === id && this.subkey === subkey;
            const item = this.action(title, () => {
                if (this.tab === 'lore' && this.key === id && subkey !== undefined) {
                    this.subkey = subkey;
                    this.renderWorld();
                    this.renderList();
                    return;
                }
                return this.show(this.tab, id, subkey);
            }, { 'aria-current': active ? 'true' : null });
            const container = element('div', { class: subkey === undefined ? 'sat-row' : 'sat-row sat-subrow' }, item);
            if (selection) {
                const checkbox = element('input', { type: 'checkbox', 'aria-label': `Select ${title}` });
                checkbox.checked = selection.has(subkey ?? id);
                checkbox.addEventListener('change', () => {
                    if (checkbox.checked) selection.add(subkey ?? id);
                    else selection.delete(subkey ?? id);
                });
                container.prepend(checkbox);
            }
            return container;
        };

        if (this.tab === 'characters') {
            this.search.placeholder = 'Search cards and tags';
            for (const card of this.cards) {
                if (searchable(query, card.name, card.avatar, st.cardTags(card))) {
                    options.push(row(card.name, card.avatar, undefined, this.selectedCards));
                }
            }
        } else if (this.tab === 'lore') {
            const filter = query.trim();
            this.search.placeholder = this.indexedLore.size ? 'Search lorebooks and entries' : 'Search books and open entries';
            for (const name of this.worlds) {
                const open = this.key === name;
                const data = open ? this.world : filter ? this.indexedLore.get(name) : undefined;
                const matches = Object.entries(data?.entries ?? {}).filter(([id, entry]) =>
                    searchable(query, name, entry.comment || `Entry #${id}`, entry.key, entry.keysecondary, entry.content));
                if (searchable(query, name) || open || matches.length) options.push(row(name, name));
                for (const [id, entry] of matches) {
                    const label = entry.comment || `Entry #${id}`;
                    options.push(row(label, name, id, open ? this.selectedLore : undefined));
                }
            }
        } else {
            this.search.placeholder = 'Search sets and replies';
            for (const set of this.sets) {
                const replies = set.qrList.filter(reply => searchable(query, set.name, reply.label, reply.message, reply.automationId));
                if (searchable(query, set.name) || replies.length) options.push(row(set.name, set.name));
                if (query || this.key === set.name) {
                    for (const reply of replies) {
                        options.push(row(reply.label || `Reply #${reply.id}`, set.name, reply.id));
                    }
                }
            }
        }
        this.list.replaceChildren(...(options.length ? options : [element('p', {}, 'No matches.')]));
    }

    async indexLore() {
        const names = await st.getWorldNames();
        const indexed = new Map();
        const failed = [];
        for (const name of names) {
            try {
                indexed.set(name, await st.getWorld(name));
            } catch {
                failed.push(name);
            }
        }
        this.worlds = names;
        this.indexedLore = indexed;
        this.renderList();
        const message = `Indexed ${indexed.size} lorebooks.`;
        this.report(failed.length ? message + ` Could not index ${failed.join(', ')}.` : message, failed.length > 0);
    }

    async pickFile(accept, consume) {
        const input = element('input', { type: 'file', accept, hidden: true });
        this.dialog.append(input);
        input.addEventListener('change', () => {
            const file = input.files[0];
            input.remove();
            if (file) this.run(() => consume(file));
        }, { once: true });
        input.addEventListener('cancel', () => input.remove(), { once: true });
        input.click();
    }

    form(fields, label, submit) {
        const form = element('form', { class: 'sat-form' }, ...fields,
            element('div', { class: 'sat-actions' },
                element('button', { type: 'submit', class: 'menu_button' }, label)));
        form.addEventListener('submit', event => {
            event.preventDefault();
            const values = new FormData(form);
            this.run(() => submit(values));
        });
        return form;
    }

    renderCharacter() {
        const card = this.card;
        if (!card) {
            this.detail.replaceChildren(element('p', {}, 'Select a character to edit its card and inspect linked lore.'));
            return;
        }
        const { avatar } = card;
        const before = cardFields(card);
        const tags = st.cardTags(card);
        const books = st.booksForCard(card);
        const bookOptions = [['', 'None'], ...this.worlds.map(name => [name, name])];
        if (before.world && !this.worlds.includes(before.world)) bookOptions.push([before.world, `${before.world} (missing)`]);

        const form = this.form([
            field('description', CARD_LABELS.description, before.description, { multiline: true }),
            field('first_mes', CARD_LABELS.first_mes, before.first_mes, { multiline: true }),
            field('alternate_greetings', 'Alternate greetings (JSON list)', JSON.stringify(before.alternate_greetings, null, 2), { multiline: true }),
            field('world', CARD_LABELS.world, before.world, { options: bookOptions }),
        ], 'Review changes', async data => {
            const greetings = JSON.parse(text(data, 'alternate_greetings'));
            if (!Array.isArray(greetings) || greetings.some(item => typeof item !== 'string')) {
                throw new Error('Alternate greetings must be a JSON list of strings.');
            }
            const after = {
                description: text(data, 'description'), first_mes: text(data, 'first_mes'),
                alternate_greetings: greetings, world: text(data, 'world'),
            };
            const diff = changes(before, after, CARD_LABELS);
            if (!diff.length) return this.report('No changes to save.');
            if (!await preview('Review character changes', diff)) return;
            await st.saveCard(avatar, before, after);
            await this.show('characters', avatar);
            this.report('Character saved.');
        });
        this.detail.replaceChildren(
            element('h3', {}, card.name),
            element('div', { class: 'sat-actions' },
                ...['png', 'json'].map(format => this.action(`Export ${format.toUpperCase()}`, async () => {
                    download(`${fileStem(avatar)}.${format}`, await st.exportCard(avatar, format));
                })),
                this.action('Duplicate', async () => {
                    const copy = await st.duplicateCard(avatar);
                    await this.refresh();
                    await this.show('characters', copy);
                    this.report('Character duplicated.');
                })),
            element('p', {}, tags.length ? `Tags: ${tags.join(', ')}` : 'No tags assigned.'),
            element('div', { class: 'sat-actions', 'aria-label': 'Linked lorebooks' },
                ...books.map(name => this.worlds.includes(name)
                    ? this.action(name, () => this.show('lore', name))
                    : element('span', { class: 'sat-error' }, `Missing lorebook: ${name}`))),
            form);
    }

    async importCharacter(file) {
        const format = file.name.split('.').at(-1).toLowerCase();
        if (!['png', 'json'].includes(format)) throw new Error('Choose a PNG or JSON character card.');
        const incoming = format === 'json' ? await readJson(file) : undefined;
        const name = incoming?.data?.name ?? incoming?.name ?? fileStem(file.name);
        const overlaps = (await st.getCards()).filter(card =>
            findName([card.name], String(name)) || findName([fileStem(card.avatar)], fileStem(file.name)));
        const message = overlaps.length ? `Matching cards: ${overlaps.map(item => item.name).join(', ')}. Import creates a new card with its own filename.`
            : `Import ${file.name} as a new card?`;
        if (!await preview('Import character card', [], { message, apply: 'Import card' })) return;
        const avatar = await st.importCard(file);
        await this.refresh();
        await this.show('characters', avatar);
        this.report('Character imported.');
    }

    async bulkTags() {
        const avatars = [...this.selectedCards];
        if (!avatars.length) return this.report('Select one or more characters.');
        const { tags, tagMap } = st.context();
        if (!tags.length) return this.report('Create a tag in SillyTavern before applying it to cards.');
        const dialog = element('dialog', { class: 'sat-dialog sat-preview', 'aria-label': 'Choose tag' });
        const pick = field('tag', 'SillyTavern tag', tags[0].id, { options: tags.map(tag => [tag.id, tag.name]) });
        dialog.append(element('h3', {}, 'Choose tag'), pick,
            element('div', { class: 'sat-actions' }, button('Cancel', () => dialog.close()),
                button('Review', () => dialog.close('review'))));
        document.body.append(dialog);
        const tag = await new Promise(resolve => {
            dialog.addEventListener('close', () => {
                resolve(dialog.returnValue === 'review' && tags.find(item => item.id === pick.querySelector('select').value));
                dialog.remove();
            }, { once: true });
            dialog.showModal();
        });
        if (!tag) return;
        const reviewed = new Set(avatars.filter(avatar => !(tagMap[avatar] ?? []).includes(tag.id)));
        if (!reviewed.size) return this.report('All selected cards already have this tag.');
        const items = avatars.map(avatar => ({
            label: this.cards.find(card => card.avatar === avatar)?.name ?? avatar,
            before: reviewed.has(avatar) ? 'Unassigned' : tag.name, after: tag.name,
        }));
        if (!await preview('Review tag changes', items)) return;

        const results = await st.tagCards(avatars, tag, reviewed);
        this.selectedCards.clear();
        await this.refresh();
        await this.show('characters', this.key);
        this.report(results.map(([name, result]) => `${name}: ${result}`).join('\n'));
    }

    renderWorld() {
        const data = this.world;
        if (!data) {
            this.detail.replaceChildren(element('p', {}, 'Select a lorebook to edit its entries and see where it is used.'));
            return;
        }

        const name = this.key;
        const id = this.subkey;
        const entry = data.entries[id];
        const uses = st.worldUses(name, this.cards);
        const tools = element('div', { class: 'sat-actions' },
            this.action('Export JSON', () => download(`${name}.json`, data)),
            this.action('New entry', () => {
                this.subkey = null;
                this.renderWorld();
                this.renderList();
            }),
            this.action('Enable selected', () => this.bulkLore(false)),
            this.action('Disable selected', () => this.bulkLore(true)));
        this.detail.replaceChildren(element('h3', {}, name), tools,
            element('div', { class: 'sat-actions', 'aria-label': 'Lorebook references' },
                ...uses.labels.map(label => element('span', {}, label)),
                ...uses.cards.map(card => this.action(card.name, () => this.show('characters', card.avatar))),
                ...(!uses.labels.length && !uses.cards.length
                    ? [element('span', {}, 'No links found in profiles, cards, or the active chat.')] : [])));

        if (id === undefined) {
            this.detail.append(element('p', {}, `${Object.keys(data.entries).length} entries`));
            return;
        }
        if (id !== null && !entry) {
            this.detail.append(element('p', {}, 'This entry no longer exists.'));
            return;
        }

        const before = loreFields(entry);
        const matches = st.matchingScripts(before.automationId);
        if (before.automationId) {
            this.detail.append(element('div', { class: 'sat-actions', 'aria-label': 'Matching Quick Replies' },
                ...matches.map(reply => this.action(`${reply.name} / ${reply.label}`, () => this.show('scripts', reply.name, reply.id))),
                ...(!matches.length ? [element('span', {}, 'No matching Quick Reply was found.')] : [])));
        }

        this.detail.append(this.form([
            field('comment', LORE_LABELS.comment, before.comment),
            field('key', 'Keywords (one per line)', before.key.join('\n'), { multiline: true }),
            field('keysecondary', 'Secondary keywords (one per line)', before.keysecondary.join('\n'), { multiline: true }),
            field('selective', LORE_LABELS.selective, before.selective, { type: 'checkbox' }),
            field('constant', LORE_LABELS.constant, before.constant, { type: 'checkbox' }),
            field('order', LORE_LABELS.order, before.order, { type: 'number', required: true }),
            field('content', LORE_LABELS.content, before.content, { multiline: true }),
            field('disable', LORE_LABELS.disable, before.disable, { type: 'checkbox' }),
            field('automationId', LORE_LABELS.automationId, before.automationId),
        ], 'Review entry', async values => {
            const after = {
                comment: text(values, 'comment'), key: lines(values.get('key')),
                keysecondary: lines(values.get('keysecondary')), selective: values.has('selective'),
                constant: values.has('constant'), order: Number(values.get('order')),
                content: text(values, 'content'), disable: values.has('disable'),
                automationId: text(values, 'automationId').trim(),
            };
            const diff = changes(before, after, LORE_LABELS);
            if (!diff.length && id !== null) return this.report('No changes to save.');
            if (!await preview(id === null ? 'Create lore entry' : 'Review lore changes', diff)) return;

            const fresh = await st.currentWorld(name, data);
            const patch = id === null ? after : Object.fromEntries(
                Object.entries(after).filter(([key]) => diff.some(item => item.label === LORE_LABELS[key])));
            const saved = st.patchLore(fresh, id, patch);
            await st.saveWorld(name, fresh);
            await this.show('lore', name, saved);
            this.report('Lore entry saved.');
        }));

        if (entry) {
            this.detail.append(this.action('Delete entry', async () => {
                if (!await preview('Delete lore entry', [
                    { label: 'Entry', before: before.comment || `#${id}`, after: 'Deleted' },
                ], { backup: () => download(`${name}.json`, data), apply: 'Delete entry' })) return;
                const fresh = await st.currentWorld(name, data);
                st.removeLore(fresh, id);
                await st.saveWorld(name, fresh);
                await this.show('lore', name);
                this.report('Lore entry deleted.');
            }));
        }
    }

    async bulkLore(disable) {
        const name = this.key;
        const data = this.world;
        const ids = [...this.selectedLore];
        if (!ids.length) return this.report('Select one or more entries in this lorebook.');
        const changed = st.bulkLoreChanges(data, ids, disable);
        if (!changed.length) return this.report('No entries need to change.');
        const status = disable ? 'Disabled' : 'Enabled';
        const list = changed.map(id => ({
            label: data.entries[id].comment || `Entry #${id}`,
            before: disable ? 'Enabled' : 'Disabled', after: status,
        }));
        if (!await preview('Review lore entry changes', list, { backup: () => download(`${name}.json`, data) })) return;
        const fresh = await st.currentWorld(name, data);
        changed.forEach(id => st.patchLore(fresh, id, { disable }));
        await st.saveWorld(name, fresh);
        await this.show('lore', name, this.subkey);
        this.report(ids.map(id => {
            const label = data.entries[id].comment || `Entry #${id}`;
            return `${label}: ${changed.includes(id) ? status : 'Already ' + status.toLowerCase()}`;
        }).join('\n'));
    }

    async askName(title, initial = '') {
        const dialog = element('dialog', { class: 'sat-dialog sat-preview', 'aria-label': title });
        const form = element('form', { method: 'dialog', class: 'sat-form' },
            field('name', 'Name', initial, { required: true }),
            element('div', { class: 'sat-actions' }, button('Cancel', () => dialog.close()),
                element('button', { type: 'submit', class: 'menu_button', value: 'continue' }, 'Continue')));
        dialog.append(element('h3', {}, title), form);
        document.body.append(dialog);
        const name = await new Promise(resolve => {
            dialog.addEventListener('close', () => {
                resolve(dialog.returnValue === 'continue' ? form.elements.namedItem('name').value : undefined);
                dialog.remove();
            }, { once: true });
            dialog.showModal();
        });
        return name === undefined ? null : safeName(name);
    }

    async createWorld() {
        const name = await this.askName('New lorebook');
        if (!name) return;
        if (findName(await st.getWorldNames(), name)) throw new Error('A lorebook with that name already exists.');
        await st.saveWorld(name, { entries: {} }, { refreshList: true });
        await this.refresh();
        await this.show('lore', name);
        this.report('Lorebook created.');
    }

    async importWorld(file) {
        const incoming = worldFromImport(await readJson(file));
        const name = await this.askName('Name imported lorebook', fileStem(file.name));
        if (!name) return;
        const existing = findName(await st.getWorldNames(), name);
        const original = existing ? await st.getWorld(existing) : undefined;
        const count = Object.values(incoming.entries).filter(entry => entry.automationId).length;
        const items = [{ label: 'Entry count', before: original ? Object.keys(original.entries).length : 0,
            after: Object.keys(incoming.entries).length }];
        const message = (existing ? `Replace all entries in ${existing}?` : `Import ${name}?`)
            + (count ? ` ${count} imported entries have an automation ID that can trigger existing scripts when the lore is active.` : '');
        if (!await preview('Review lorebook import', items, {
            message, apply: existing ? 'Replace lorebook' : 'Import lorebook',
            backup: original ? () => download(`${existing}.json`, original) : null,
        })) return;

        if (existing) await st.currentWorld(existing, original);
        else if (findName(await st.getWorldNames(), name)) throw new Error('A lorebook with that name now exists.');
        await st.saveWorld(existing ?? name, incoming, { refreshList: true });
        await this.refresh();
        await this.show('lore', existing ?? name);
        this.report('Lorebook imported.');
    }

    renderScript() {
        if (!st.quickReplies()) {
            this.detail.replaceChildren(element('p', {}, 'Enable SillyTavern’s Quick Replies extension, then refresh.'));
            return;
        }
        if (!this.script) {
            this.detail.replaceChildren(element('p', {}, 'Select a Quick Reply set or script.'));
            return;
        }

        const state = this.script;
        const name = this.key;
        const id = this.subkey;
        const reply = state.live.qrList.find(item => item.id === id);
        const assignments = st.scriptAssignments(name);
        this.detail.replaceChildren(element('h3', {}, name),
            element('div', { class: 'sat-actions' },
                this.action('Export set', () => download(`${name}.json`, state.live)),
                this.action('New reply', () => {
                    this.subkey = null;
                    this.renderScript();
                    this.renderList();
                })),
            element('p', {}, assignments.length ? `Assigned to ${assignments.join(', ')}.` : 'Unassigned set.'));
        if (id === undefined) {
            this.detail.append(element('p', {}, `${state.live.qrList.length} replies`));
            return;
        }
        if (id !== null && !reply) {
            this.detail.append(element('p', {}, 'This reply no longer exists.'));
            return;
        }

        const before = scriptFields(reply);
        const fields = [
            field('label', SCRIPT_LABELS.label, before.label, { required: true }),
            field('message', SCRIPT_LABELS.message, before.message, { multiline: true }),
            field('title', SCRIPT_LABELS.title, before.title),
            field('automationId', SCRIPT_LABELS.automationId, before.automationId),
            element('fieldset', {},
                element('legend', {}, 'Run automatically'),
                ...Object.entries(SCRIPT_TRIGGERS).map(([fieldName, label]) =>
                    field(fieldName, label, before[fieldName], { type: 'checkbox' }))),
        ];
        this.detail.append(this.form(fields, 'Review reply', async data => {
            const after = {
                label: text(data, 'label').trim(), message: text(data, 'message'),
                title: text(data, 'title'), automationId: text(data, 'automationId').trim(),
                ...Object.fromEntries(Object.keys(SCRIPT_TRIGGERS).map(key => [key, data.has(key)])),
            };
            if (!after.label) throw new Error('Enter a reply label.');
            const diff = changes(before, after, SCRIPT_LABELS);
            if (!diff.length && id !== null) return this.report('No changes to save.');
            if (!await preview('Review Quick Reply changes', diff)) return;
            const saved = await st.saveReply(name, id, state, after);
            await this.refresh();
            await this.show('scripts', name, saved);
            this.report('Quick Reply saved.');
        }));

        if (before.automationId) {
            const list = element('ul', { 'aria-label': 'Matching lore entries' });
            this.detail.append(this.action('Find matching lore entries', async () => {
                const results = [];
                const failed = [];
                for (const book of await st.getWorldNames()) {
                    try {
                        const lore = await st.getWorld(book);
                        for (const [uid, entry] of Object.entries(lore.entries)) {
                            if (entry.automationId === before.automationId) {
                                results.push(element('li', {}, this.action(
                                    `${book} / ${entry.comment || 'Entry #' + uid}`,
                                    () => this.show('lore', book, uid))));
                            }
                        }
                    } catch {
                        failed.push(book);
                    }
                }
                list.replaceChildren(...(results.length ? results : [element('li', {}, 'No matches found.')]));
                if (failed.length) this.report(`Could not search: ${failed.join(', ')}.`, true);
            }), list);
        }
        if (before.message.trim().startsWith('/')) {
            this.detail.append(this.action('Run saved script', async () => {
                const chat = this.chatTarget();
                if (!chat) throw new Error('Open a SillyTavern chat before running a script.');
                if (!await preview('Run saved STscript', [
                    { label: 'Script', before: `${name} / ${before.label}`, after: before.message },
                ], { apply: 'Run script', message: `Run in ${chat.name}? The script can change chat state.` })) return;
                requireUnchanged(chat, this.chatTarget(), 'The active chat');
                await st.assertCurrentSet(name, state);
                requireUnchanged(chat, this.chatTarget(), 'The active chat');
                const result = await st.quickReplies().executeQuickReply(name, id);
                this.report(typeof result === 'string' && result ? `Script finished. Output: ${result}` : 'Script finished.');
            }));
        }
    }

    chatTarget() {
        const { getCurrentChatId, groupId, characterId, characters, groups } = st.context();
        const id = getCurrentChatId();
        if (!id) return null;
        return { id, owner: groupId ?? characters[characterId]?.avatar,
            name: groupId ? groups.find(group => group.id === groupId)?.name ?? id
                : characters[characterId]?.name ?? id };
    }

    async createSet(file) {
        const source = file ? await readJson(file) : { version: 2, qrList: [] };
        const proposed = file ? String(source?.name || fileStem(file.name)) : '';
        const name = await this.askName(file ? 'Name imported Quick Reply set' : 'New Quick Reply set', proposed);
        if (!name) return;
        const data = inactiveScriptSet(source, name);
        if (file && !await preview('Import Quick Reply set', [], {
            message: `Import ${data.qrList.length} replies as an unassigned set with automatic triggers turned off?`,
            apply: 'Import set',
        })) return;
        await st.installSet(data);
        await this.refresh();
        await this.show('scripts', name);
        this.report(file ? 'Quick Reply set imported.' : 'Quick Reply set created.');
    }
}

function registerToolbox() {
    const host = document.querySelector('#extensions_settings2') ?? document.querySelector('#extensions_settings');
    if (!host || document.querySelector('#sat-launch')) return;
    host.append(button('Open Admin Toolbox', () => {
        if (document.querySelector('#sat-toolbox')) return;
        const dialog = element('dialog', { class: 'sat-dialog', id: 'sat-toolbox', 'aria-label': 'Admin Toolbox' });
        const app = new Toolbox(dialog);
        document.body.append(dialog);
        dialog.showModal();
        app.run(async () => {
            await app.refresh();
            await app.show('characters');
        });
    }, { id: 'sat-launch' }));
}

registerToolbox();
