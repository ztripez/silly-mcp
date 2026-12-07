import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { listenerSettings, validateListenerSettings } from './listener-settings.js';
import { profileTools } from './profile.js';
import packageInfo from './package.json' with { type: 'json' };

export const info = {
    id: 'silly-mcp',
    name: 'SillyTavern Admin Toolbox MCP',
    description: 'Authenticated MCP access to one configured SillyTavern profile',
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

let server;

const hash = value => createHash('sha256').update(value).digest();

function reject(response, status, message) {
    response.writeHead(status, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

// SillyTavern switches to its server directory before loading plugins.
const hostImport = path => import(pathToFileURL(resolve(process.cwd(), path)).href);

export async function init(router) {
    const users = await hostImport('src/users.js');
    const config = listenerSettings(resolve(globalThis.DATA_ROOT, 'silly-mcp-settings.json'));
    let active;
    const status = () => ({ ...config.read(), active: server?.listening ? active : null });

    router.get('/settings', users.requireAdminMiddleware, (_request, response) => {
        response.set('Cache-Control', 'no-store').json(status());
    });
    router.post('/settings', users.requireAdminMiddleware, (request, response) => {
        if (!request.is('application/json')) {
            return response.status(415).json({ error: 'Send settings as JSON.' });
        }
        try {
            config.save(request.body);
        } catch (error) {
            if (error instanceof TypeError) return response.status(400).json({ error: error.message });
            throw error;
        }
        response.set('Cache-Control', 'no-store').json(status());
    });

    try {
        active = config.read().settings;
        await startListener(active, users);
    } catch (error) {
        // Keep the SillyTavern settings routes available when the MCP listener cannot start.
        console.error('[silly-mcp] MCP listener could not start:', error.message);
    }
}

async function startListener({ bind, port }, users) {
    const { SILLY_MCP_TOKEN_FILE: tokenFile, SILLY_MCP_PROFILE: handle } = process.env;
    validateListenerSettings({ bind, port });
    const family = isIP(bind);
    if (!tokenFile || !handle || !/^[a-z0-9][a-z0-9-]*$/.test(handle)) {
        throw new Error('Set SILLY_MCP_TOKEN_FILE and SILLY_MCP_PROFILE for the MCP server.');
    }
    const token = (await readFile(tokenFile, 'utf8')).trim();
    if (!/^[\w-]{32,256}$/.test(token)) throw new Error('The MCP token must contain 32–256 random URL-safe characters.');
    const expected = hash('Bearer ' + token);
    const wildcard = bind === '0.0.0.0' || (family === 6 && new URL(`http://[${bind}]`).hostname === '[::]');
    const addresses = wildcard
        ? Object.values(networkInterfaces()).flat().map(({ address }) => address)
            .filter(address => isIP(address) === family && !address.includes('%'))
        : [bind];
    const formatHost = address => isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;
    const names = new Set(addresses.map(formatHost));
    if (names.has('127.0.0.1') || names.has('[::1]')) names.add('localhost');
    const hosts = new Set(Array.from(names, name => `${name}:${port}`));
    if (port === 80) for (const name of names) hosts.add(name);
    const origins = new Set(Array.from(names, name => new URL(`http://${name}:${port}`).origin));

    const [png, { TavernCardValidator }, { DEFAULT_USER }, { getConfigValue }] = await Promise.all([
        hostImport('src/character-card-parser.js'),
        hostImport('src/validator/TavernCardValidator.js'),
        hostImport('src/constants.js'), hostImport('src/util.js'),
    ]);
    const accounts = getConfigValue('enableUserAccounts', false, 'boolean');
    const isEnabled = async () => accounts
        ? (await users.getAllEnabledUsers()).some(user => user.handle === handle)
        : handle === DEFAULT_USER.handle;
    if (!await isEnabled()) {
        throw new Error('SILLY_MCP_PROFILE must name an enabled SillyTavern profile.');
    }

    const tools = profileTools(users.getUserDirectories(handle), png, card => {
        const validator = new TavernCardValidator(card);
        if (!validator.validate()) throw new Error('The modified character card did not pass SillyTavern validation.');
    });

    server = createServer(async (request, response) => {
        try {
            if (!hosts.has(request.headers.host) || (request.headers.origin && !origins.has(request.headers.origin))) {
                return reject(response, 403, 'Invalid host or origin.');
            }
            if (request.url !== '/mcp') return reject(response, 404, 'Unknown endpoint.');
            if (!timingSafeEqual(hash(request.headers.authorization ?? ''), expected)) {
                response.setHeader('WWW-Authenticate', 'Bearer');
                return reject(response, 401, 'A valid MCP bearer token is required.');
            }
            if (request.method !== 'POST') {
                response.setHeader('Allow', 'POST');
                return reject(response, 405, 'Use POST for this stateless MCP endpoint.');
            }
            if (!await isEnabled()) {
                return reject(response, 403, 'The configured profile is disabled.');
            }

            const mcp = new McpServer({ name: info.id, version: packageInfo.version });
            const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
            response.once('close', () => void mcp.close().catch(error => console.warn('[silly-mcp] Close failed:', error)));
            registerTools(mcp, tools, handle);
            await mcp.connect(transport);
            await transport.handleRequest(request, response);
        } catch (error) {
            console.error('[silly-mcp] Request failed:', error);
            if (!response.headersSent) reject(response, 500, 'MCP request failed.');
            else response.end();
        }
    });
    server.requestTimeout = 15000;
    server.headersTimeout = 10000;
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen({ port, host: bind, ipv6Only: family === 6 }, () => {
            server.removeListener('error', reject);
            server.on('error', error => console.error('[silly-mcp] Listener failed:', error));
            resolve();
        });
    });
    console.log(`[silly-mcp] MCP listener: http://${formatHost(bind)}:${port}/mcp (profile: ${handle})`);
}

export async function exit() {
    if (!server?.listening) return;
    await new Promise(resolve => {
        server.close(resolve);
        server.closeAllConnections();
    });
}
