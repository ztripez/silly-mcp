import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { profileTools } from './profile.js';
import { nativeChatCompletion } from './generation.js';
import packageInfo from './package.json' with { type: 'json' };

export const info = {
    id: 'silly-mcp',
    name: 'SillyTavern MCP',
    description: 'MCP access to the signed-in SillyTavern profile',
};

const name = z.string().min(1).max(255);
const pngBase64 = z.string().max(28_000_000);
const document = z.record(z.unknown());
const displayName = name.trim().min(1).regex(/^[^\p{Cc}]+$/u);
const inputText = z.string().max(250000);
const keys = z.array(z.string().max(4000)).max(500);
const id = z.number().int().min(0).safe();
const tagId = z.union([name, id]);
const tagIds = z.array(tagId).max(100);
const scope = z.discriminatedUnion('type', [
    z.object({ type: z.literal('global') }).strict(),
    z.object({ type: z.literal('character'), name }).strict(),
    z.object({ type: z.literal('chat'), character: name, name }).strict(),
    z.object({ type: z.literal('group_chat'), name }).strict(),
]);
const chatOwner = z.discriminatedUnion('type', [
    z.object({ type: z.literal('character'), name }).strict(),
    z.object({ type: z.literal('group'), id: name }).strict(),
]);
const chatMessage = z.discriminatedUnion('role', [
    z.object({ role: z.literal('user'), name: displayName.optional(), text: inputText.min(1) }).strict(),
    z.object({ role: z.literal('assistant'), character: name.optional(), text: inputText.min(1) }).strict(),
]);
const color = z.string().max(100).regex(/^(?:[a-z]*|#[a-f0-9]{3,8}|rgba?\([\d.,%\s]+\))$/i);
const characterFields = {
    name: displayName.optional(), description: inputText.optional(), first_mes: inputText.optional(),
    alternate_greetings: z.array(inputText).max(50).optional(), world: name.or(z.literal('')).optional(),
    personality: inputText.optional(), scenario: inputText.optional(), mes_example: inputText.optional(),
    creator: z.string().max(255).optional(), character_version: z.string().max(255).optional(),
    creator_notes: inputText.optional(), system_prompt: inputText.optional(),
    post_history_instructions: inputText.optional(), tags: z.array(displayName).max(100).optional(),
};
const loreFields = {
    comment: inputText.optional(), content: inputText.optional(), key: keys.optional(), keysecondary: keys.optional(),
    disable: z.boolean().optional(), order: z.number().int().optional(), automationId: z.string().max(255).optional(),
    constant: z.boolean().optional(), selective: z.boolean().optional(), selectiveLogic: z.number().int().min(0).max(3).optional(),
    position: z.number().int().min(0).max(7).optional(), depth: z.number().int().min(0).optional(),
    role: z.number().int().min(0).max(2).optional(), outletName: z.string().max(255).optional(),
    probability: z.number().min(0).max(100).optional(), useProbability: z.boolean().optional(),
    ignoreBudget: z.boolean().optional(), excludeRecursion: z.boolean().optional(), preventRecursion: z.boolean().optional(),
    characterFilter: z.object({ names: z.array(name).max(100), tags: tagIds, isExclude: z.boolean() }).strict().nullable().optional(),
};
const replyFields = {
    label: z.string().max(255).optional(), title: z.string().max(4000).optional(),
    message: inputText.optional(), automationId: z.string().max(255).optional(),
    isHidden: z.boolean().optional(), preventAutoExecute: z.boolean().optional(),
    executeOnStartup: z.boolean().optional(), executeOnUser: z.boolean().optional(), executeOnAi: z.boolean().optional(),
    executeOnChatChange: z.boolean().optional(), executeOnGroupMemberDraft: z.boolean().optional(),
    executeOnNewChat: z.boolean().optional(), executeBeforeGeneration: z.boolean().optional(),
};
const replySetFields = z.object({
    disableSend: z.boolean().optional(), placeBeforeInput: z.boolean().optional(), injectInput: z.boolean().optional(),
    color: color.optional(), onlyBorderColor: z.boolean().optional(),
}).strict();
const tagFields = {
    name: displayName.optional(), folder_type: z.enum(['NONE', 'OPEN', 'CLOSED']).optional(),
    color: color.optional(), color2: color.optional(), is_hidden_on_character_card: z.boolean().optional(),
};
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const apply = z.boolean().default(false);
const updateArgs = { name, revision, apply };
const searchArgs = {
    query: z.string().max(255).optional(), offset: z.number().int().min(0).optional(),
    limit: z.number().int().min(1).max(100).optional(),
};
const readAnnotations = { readOnlyHint: true, openWorldHint: false };
const updateAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
const destructiveAnnotations = { ...updateAnnotations, destructiveHint: true };

function result(data) {
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function registerTools(mcp, tools, handle) {
    const register = (toolName, description, inputSchema, annotations, handler) => {
        mcp.registerTool(toolName, { description, inputSchema, annotations }, async (input, extra) => {
            try {
                return result(await handler(input, extra));
            } catch (error) {
                const message = error.code === 'ENOENT' ? 'Profile record not found.'
                    : error.code ? 'Could not access the profile record.' : error.message;
                return { isError: true, content: [{ type: 'text', text: message }] };
            }
        });
    };
    register('profile_info', 'Identify the configured SillyTavern profile.', {}, readAnnotations,
        () => ({ profile: handle, version: packageInfo.version }));
    for (const [prefix, kind, label] of [
        ['character', 'character', 'character cards'],
        ['lorebook', 'lorebook', 'World Info lorebooks'],
        ['quick_reply_set', 'quickReply', 'Quick Reply sets'],
    ]) {
        const character = kind === 'character';
        const description = character
            ? 'List characters. Query matches filename, display name, creator, and tags. Filter by all supplied library tag IDs from tag_list.'
            : `List ${label} by filename stem, with optional substring filtering and pagination.`;
        register(prefix + '_list', description, {
            ...searchArgs,
            ...(character && { tagIds: tagIds.optional(), includeDetails: z.boolean().optional() }),
        }, readAnnotations, input => tools.list(kind, input));
        register(prefix + '_get', `Read a saved record from ${label} by name and return its revision for editing.`,
            { name }, readAnnotations, input => tools.get(kind, input.name));
    }

    register('character_update', 'Preview or apply changes to one existing card. Set apply=true to write, with the revision from character_get.', {
        ...updateArgs, fields: z.object(characterFields).strict(),
    }, destructiveAnnotations, input => tools.updateCharacter(input));
    register('character_create', 'Preview or create a card. Supply an optional base64 PNG avatar. Use name for its filename stem and fields.name for its display name.', {
        name, apply, fields: z.object({ ...characterFields, name: displayName }).strict(), avatarPng: pngBase64.optional(),
    }, updateAnnotations, input => tools.createCharacter(input));
    register('character_import', 'Preview or import a JSON or base64 PNG card. A supplied world links an existing lorebook. Embedded lore stays in the card.', {
        name, apply, world: name.optional(),
        source: z.discriminatedUnion('format', [
            z.object({ format: z.literal('json'), data: document, avatarPng: pngBase64.optional() }).strict(),
            z.object({ format: z.literal('png'), base64: pngBase64 }).strict(),
        ]),
    }, updateAnnotations, input => tools.importCharacter(input));
    register('character_export', 'Export a card as shareable JSON or a base64 PNG, including its linked lore if available.', {
        name, format: z.enum(['json', 'png']).default('json'),
    }, readAnnotations, input => tools.exportCharacter(input));

    register('tag_list', 'List saved library tags and return the profile settings revision needed for tag edits.', searchArgs,
        readAnnotations, input => tools.listTags(input));
    register('tag_create', 'Preview or create a library tag. A saved tag ID is returned on apply. Use the revision from tag_list.', {
        revision, apply, fields: z.object({ ...tagFields, name: displayName }).strict(),
    }, updateAnnotations, input => tools.createTag(input));
    register('tag_update', 'Preview or apply a library tag rename or edit while keeping its assignments. Use the revision from tag_list.', {
        id: tagId, revision, apply, fields: z.object(tagFields).strict(),
    }, destructiveAnnotations, input => tools.updateTag(input));
    register('tag_delete', 'Preview or delete a library tag and remove its assignments. Use the revision from tag_list.', {
        id: tagId, revision, apply,
    }, destructiveAnnotations, input => tools.deleteTag(input));
    register('tag_references', 'List lore entries whose character filters reference this library tag ID.', {
        id: tagId, offset: searchArgs.offset, limit: searchArgs.limit,
    }, readAnnotations, input => tools.tagReferences(input));
    register('character_tags_update', 'Preview or add and remove library tag IDs on one character. Use the profile settings revision from tag_list.', {
        ...updateArgs, add: tagIds.optional(), remove: tagIds.optional(),
    }, destructiveAnnotations, input => tools.updateCharacterTags(input));

    register('bindings_get', 'Read settings or chat metadata bindings and the revision needed to edit them. A character scope shows extra lorebooks.', {
        scope,
    }, readAnnotations, input => tools.getBindings(input));
    register('lorebook_link', 'Preview or activate or remove global, extra character, or chat lore. Use the revision from bindings_get for the scope.', {
        ...updateArgs, scope, active: z.boolean(),
    }, destructiveAnnotations, input => tools.linkLorebook(input));
    register('quick_reply_set_link', 'Preview or activate or remove a Quick Reply set. Use the revision from bindings_get for the scope.', {
        ...updateArgs, scope, active: z.boolean(), isVisible: z.boolean().optional(),
    }, destructiveAnnotations, input => tools.linkQuickReplySet(input));
    register('quick_reply_enable', 'Preview or set profile-wide Quick Reply enablement. Use the global revision from bindings_get.', {
        enabled: z.boolean(), revision, apply,
    }, destructiveAnnotations, input => tools.enableQuickReplies(input));

    const chatAddress = { owner: chatOwner, name };
    const chatUpdate = { ...chatAddress, revision, apply };
    const archived = z.boolean().optional();
    register('chat_group_list', 'Find groups and their IDs for chat tools.', searchArgs,
        readAnnotations, input => tools.listChatGroups(input));
    register('chat_list', 'List saved chats, newest first. Omit owner for all characters and groups. Set archived=true to list archives.', {
        ...searchArgs, owner: chatOwner.optional(), archived,
    }, readAnnotations, input => tools.listChats(input));
    register('chat_search', 'Find saved conversations by name, owner, or message text. Return matching chat summaries and the first matching excerpt.', {
        ...searchArgs, query: searchArgs.query.unwrap().min(1), owner: chatOwner.optional(), archived,
    }, readAnnotations, input => tools.searchChats(input));
    register('chat_get', 'Read saved chat metadata, bindings, revisions, and a page of messages with zero-based indexes.', {
        ...chatAddress, archived, offset: searchArgs.offset, limit: searchArgs.limit,
    }, readAnnotations, input => tools.getChat(input));
    register('chat_create', 'Preview or create an empty saved chat and register it with its group when applicable.', {
        ...chatAddress, apply,
    }, updateAnnotations, input => tools.createChat(input));
    register('chat_message_append', 'Preview or append supplied text to a saved chat. Group assistant messages require a member character filename stem. Use the chat revision from chat_get.', {
        ...chatUpdate, message: chatMessage,
    }, updateAnnotations, input => tools.appendChatMessage(input));
    register('chat_generate', 'Send a one-on-one chat turn to the configured model. With save=true, save both turns together only if the chat revision still matches.', {
        owner: z.object({ type: z.literal('character'), name }).strict(), name, revision,
        message: z.string().trim().min(1).max(16_000), userName: displayName.optional(), save: z.boolean().default(false),
    }, { ...updateAnnotations, openWorldHint: true }, (input, extra) => tools.generateChat(input, extra.signal));
    register('chat_fork', 'Preview or copy a saved chat through an inclusive zero-based message index. Omit through to copy every message.', {
        ...chatUpdate, newName: name, through: id.optional(),
    }, updateAnnotations, input => tools.forkChat(input));
    register('chat_rename', 'Preview or rename a chat and update its saved owner pointer and group index as needed.', {
        ...chatUpdate, newName: name,
    }, destructiveAnnotations, input => tools.renameChat(input));
    register('chat_archive', 'Preview or archive a chat. Use the live revision from chat_get.', chatUpdate,
        destructiveAnnotations, input => tools.archiveChat(input));
    register('chat_restore', 'Preview or restore an archived chat. Use the archived revision from chat_list or chat_get.', chatUpdate,
        updateAnnotations, input => tools.restoreChat(input));
    register('chat_set_default', 'Preview or select a saved chat for the next time its owner is opened. Use ownerRevision from chat_get.', {
        ...chatAddress, ownerRevision: revision, apply,
    }, destructiveAnnotations, input => tools.setDefaultChat(input));

    register('lorebook_create', 'Preview or create an empty lorebook. Set apply=true to write.', { name, apply },
        updateAnnotations, input => tools.createLorebook(input));
    register('lorebook_import', 'Preview or import a native World Info JSON file or a portable character lorebook.', {
        name, apply, data: document,
    }, updateAnnotations, input => tools.importLorebook(input));
    register('lorebook_export', 'Export a lorebook as native World Info JSON or a portable character lorebook.', {
        name, format: z.enum(['native', 'portable']).default('native'),
    }, readAnnotations, input => tools.exportLorebook(input));
    register('lore_entry_search', 'Find lore entries by title or keyword. Omit name to search all lorebooks.', {
        name: name.optional(), includeContent: z.boolean().optional(), ...searchArgs,
    }, readAnnotations, input => tools.searchLore(input));
    register('lore_entry_get', 'Read an individual lore entry and return its parent lorebook revision.', { name, id },
        readAnnotations, input => tools.getLoreEntry(input));
    register('lore_entry_update', 'Preview or apply changes to one existing World Info entry. Set apply=true to write, with the revision from lorebook_get.', {
        ...updateArgs, id, fields: z.object(loreFields).strict(),
    }, destructiveAnnotations, input => tools.updateLore(input));

    register('lore_entry_create', 'Preview or add a new World Info entry to an existing lorebook. Returns the new entry ID. Set apply=true to write, with the revision from lorebook_get.', {
        ...updateArgs,
        fields: z.object({ ...loreFields, content: inputText }).strict(),
    }, updateAnnotations, input => tools.createLoreEntry(input));
    register('lore_entry_delete', 'Preview or delete an entry. Use the revision from lorebook_get or lore_entry_search.', {
        ...updateArgs, id,
    }, destructiveAnnotations, input => tools.deleteLoreEntry(input));

    register('quick_reply_set_create', 'Preview or create an empty Quick Reply set. Set apply=true to write.', {
        name, apply, fields: replySetFields.optional(),
    }, updateAnnotations, input => tools.createQuickReplySet(input));
    register('quick_reply_set_import', 'Preview or import a Quick Reply set from native JSON, including older set formats.', {
        name, apply, data: document,
    }, updateAnnotations, input => tools.importQuickReplySet(input));
    register('quick_reply_set_export', 'Export a Quick Reply set as native JSON.', { name },
        readAnnotations, input => tools.exportQuickReplySet(input));
    register('quick_reply_set_update', 'Preview or edit Quick Reply set behavior using the revision from quick_reply_set_get.', {
        ...updateArgs, fields: replySetFields,
    }, destructiveAnnotations, input => tools.updateQuickReplySet(input));
    register('quick_reply_search', 'Find replies by label or title. Omit name to search all sets.', {
        name: name.optional(), includeContent: z.boolean().optional(), ...searchArgs,
    }, readAnnotations, input => tools.searchQuickReplies(input));
    register('quick_reply_get', 'Read an individual Quick Reply and return its parent set revision.', { name, id },
        readAnnotations, input => tools.getQuickReply(input));
    register('quick_reply_create', 'Preview or create a Quick Reply using the revision from quick_reply_set_get or quick_reply_search.', {
        ...updateArgs, fields: z.object({ ...replyFields, label: displayName, message: inputText }).strict(),
    }, updateAnnotations, input => tools.createQuickReply(input));
    register('quick_reply_update', 'Preview or apply changes to one saved Quick Reply. Set apply=true to write, with the revision from quick_reply_set_get.', {
        ...updateArgs, id, fields: z.object(replyFields).strict(),
    }, destructiveAnnotations, input => tools.updateQuickReply(input));
    register('quick_reply_delete', 'Preview or delete a Quick Reply using the revision from quick_reply_set_get or quick_reply_search.', {
        ...updateArgs, id,
    }, destructiveAnnotations, input => tools.deleteQuickReply(input));

    for (const [prefix, kind] of [['lorebook', 'lorebook'], ['quick_reply_set', 'quickReply']]) {
        register(prefix + '_rename', 'Preview or rename the saved record. Set retarget=true to move saved references and pass the planRevision from its preview when applying.', {
            ...updateArgs, newName: name, retarget: z.boolean().optional(), planRevision: revision.optional(),
        }, destructiveAnnotations, input => tools.rename({ ...input, kind }));
    }

    const kind = z.enum(['character', 'lorebook', 'quick_reply_set']);
    const archiveOperation = operation => input => {
        const storageKind = input.kind === 'quick_reply_set' ? 'quickReply' : input.kind;
        return { ...operation({ ...input, kind: storageKind }), kind: input.kind };
    };
    register('record_references', 'List saved references that affect a rename or archive.', {
        kind, name, offset: searchArgs.offset, limit: searchArgs.limit,
    }, readAnnotations, archiveOperation(tools.listReferences));
    register('record_archive', 'Preview or archive a whole record. Active SillyTavern references block the write. Use its current revision.', {
        ...updateArgs, kind,
    }, destructiveAnnotations, archiveOperation(tools.archive));
    register('archive_list', 'List archived records with their revisions for restore.', {
        kind, offset: searchArgs.offset, limit: searchArgs.limit,
    }, readAnnotations, archiveOperation(tools.listArchives));
    register('record_restore', 'Preview or restore an archived record to its original name. Use the revision from archive_list.', {
        ...updateArgs, kind,
    }, updateAnnotations, archiveOperation(tools.restore));
}

function reject(response, status, message) {
    response.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

// SillyTavern switches to its server directory before loading plugins.
const hostImport = path => import(pathToFileURL(resolve(process.cwd(), path)).href);

export async function init(router) {
    const [png, { TavernCardValidator }, { DEFAULT_AVATAR_PATH }, { router: chatRouter }, { router: textRouter }] = await Promise.all([
        hostImport('src/character-card-parser.js'),
        hostImport('src/validator/TavernCardValidator.js'),
        hostImport('src/constants.js'),
        hostImport('src/endpoints/backends/chat-completions.js'),
        hostImport('src/endpoints/backends/text-completions.js'),
    ]);

    // SillyTavern applies its login and CSRF middleware before mounting plugin routes.
    router.use((request, response, next) => {
        if (!request.user?.profile?.handle || !request.user?.directories) {
            return reject(response, 403, 'A SillyTavern session is required.');
        }
        next();
    });

    router.all('/mcp', async (request, response) => {
        if (request.method !== 'POST') {
            response.set('Allow', 'POST');
            return reject(response, 405, 'Use POST for this stateless MCP endpoint.');
        }

        const { profile, directories } = request.user;
        const tools = profileTools(directories, png, card => {
            const validator = new TavernCardValidator(card);
            if (!validator.validate()) throw new Error('The modified character card did not pass SillyTavern validation.');
        }, () => readFileSync(DEFAULT_AVATAR_PATH), nativeChatCompletion({ chatRouter, textRouter, user: request.user }));
        const mcp = new McpServer({ name: info.id, version: packageInfo.version });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        response.once('close', () => void mcp.close().catch(error => console.warn('[silly-mcp] Close failed:', error)));
        registerTools(mcp, tools, profile.handle);

        try {
            await mcp.connect(transport);
            await transport.handleRequest(request, response, request.body);
        } catch (error) {
            console.error('[silly-mcp] Request failed:', error);
            if (!response.headersSent) reject(response, 500, 'MCP request failed.');
            else response.end();
        }
    });
}
