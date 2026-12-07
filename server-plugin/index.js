import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { profileTools } from './profile.js';
import packageInfo from './package.json' with { type: 'json' };

export const info = {
    id: 'silly-mcp',
    name: 'SillyTavern Admin Toolbox MCP',
    description: 'MCP access to the signed-in SillyTavern profile',
};

const name = z.string().min(1).max(255);
const inputText = z.string().max(250000);
const keys = z.array(z.string().max(4000)).max(500);
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const updateArgs = { name, revision, apply: z.boolean().default(false) };
const readAnnotations = { readOnlyHint: true, openWorldHint: false };
const updateAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

function result(data) {
    return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }] };
}

function registerTools(mcp, tools, handle) {
    const register = (toolName, description, inputSchema, annotations, handler) => {
        mcp.registerTool(toolName, { description, inputSchema, annotations }, async input => {
            try {
                return result(await handler(input));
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
        register(prefix + '_list', `List ${label} by filename stem, with optional substring filtering and pagination.`, {
            query: z.string().max(255).optional(), offset: z.number().int().min(0).optional(),
            limit: z.number().int().min(1).max(100).optional(),
        }, readAnnotations, input => tools.list(kind, input));
        register(prefix + '_get', `Read a saved record from ${label} by name and return its revision for editing.`,
            { name }, readAnnotations, input => tools.get(kind, input.name));
    }

    register('character_update', 'Preview or apply changes to one existing card. Set apply=true to write, with the revision from character_get.', {
        ...updateArgs,
        fields: z.object({
            description: inputText.optional(), first_mes: inputText.optional(),
            alternate_greetings: z.array(inputText).max(50).optional(), world: name.or(z.literal('')).optional(),
        }).strict(),
    }, updateAnnotations, input => tools.updateCharacter(input));

    register('lore_entry_update', 'Preview or apply changes to one existing World Info entry. Set apply=true to write, with the revision from lorebook_get.', {
        ...updateArgs, id: z.number().int().min(0),
        fields: z.object({
            comment: inputText.optional(), content: inputText.optional(), key: keys.optional(), keysecondary: keys.optional(),
            disable: z.boolean().optional(), order: z.number().int().optional(), automationId: z.string().max(255).optional(),
        }).strict(),
    }, updateAnnotations, input => tools.updateLore(input));

    register('quick_reply_update', 'Preview or apply changes to one saved Quick Reply. Set apply=true to write, with the revision from quick_reply_set_get.', {
        ...updateArgs, id: z.number().int().min(0),
        fields: z.object({
            label: z.string().max(255).optional(), title: z.string().max(4000).optional(),
            message: inputText.optional(), automationId: z.string().max(255).optional(),
        }).strict(),
    }, updateAnnotations, input => tools.updateQuickReply(input));
}

function reject(response, status, message) {
    response.status(status).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });
}

// SillyTavern switches to its server directory before loading plugins.
const hostImport = path => import(pathToFileURL(resolve(process.cwd(), path)).href);

export async function init(router) {
    const [png, { TavernCardValidator }] = await Promise.all([
        hostImport('src/character-card-parser.js'),
        hostImport('src/validator/TavernCardValidator.js'),
    ]);

    // SillyTavern applies its login and CSRF middleware before mounting plugin routes.
    router.use((request, response, next) => {
        if (!request.user?.profile?.handle || !request.user?.directories) {
            return reject(response, 403, 'A SillyTavern session is required.');
        }
        next();
    });

    router.get('/status', (request, response) => {
        response.set('Cache-Control', 'no-store').json({
            profile: request.user.profile.handle,
            endpoint: request.baseUrl + '/mcp',
        });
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
        });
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
