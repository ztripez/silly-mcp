import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

export async function connectSillyTavern({ origin, handle, password = '', basicAuthorization }) {
    const base = new URL(origin);
    const cookies = new Map();
    let token;
    let refreshing;

    async function request(input, options = {}) {
        const url = new URL(input, base);
        if (url.origin !== base.origin) throw new Error('SillyTavern credentials are scoped to one origin.');
        const headers = new Headers(options.headers);
        if (basicAuthorization) headers.set('Authorization', basicAuthorization);
        if (cookies.size) headers.set('Cookie', [...cookies].map(([key, value]) => key + '=' + value).join('; '));
        if (token) headers.set('X-CSRF-Token', token);
        const response = await fetch(url, { ...options, headers, redirect: 'error' });
        for (const cookie of response.headers.getSetCookie()) {
            const [pair] = cookie.split(';', 1);
            const equals = pair.indexOf('=');
            if (equals < 1) continue;
            const key = pair.slice(0, equals);
            if (/;\s*max-age=0(?:;|$)/i.test(cookie)) cookies.delete(key);
            else cookies.set(key, pair.slice(equals + 1));
        }
        return response;
    }

    async function getToken() {
        const response = await request('/csrf-token');
        if (!response.ok) throw new Error('Could not get a SillyTavern CSRF token. HTTP ' + response.status);
        ({ token } = await response.json());
    }

    function signIn() {
        refreshing ??= (async () => {
            await getToken();
            if (handle) {
                const login = await request('/api/users/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ handle, password }),
                });
                if (!login.ok) throw new Error('SillyTavern login failed. HTTP ' + login.status);
                await login.body?.cancel();
                await getToken();
            }
        })().finally(() => { refreshing = undefined; });
        return refreshing;
    }

    await signIn();
    const client = new Client({ name: 'silly-mcp-example', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL('/api/plugins/silly-mcp/mcp', base), {
        fetch: async (url, options) => {
            const response = await request(url, options);
            if (response.status !== 403 || options?.method !== 'POST') return response;
            // Host authentication and CSRF checks run before the MCP handler.
            await response.body?.cancel();
            await signIn();
            return request(url, options);
        },
    });
    try {
        await client.connect(transport);
    } catch (error) {
        await client.close();
        throw error;
    }
    return { client, request, refresh: signIn };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
    const { client } = await connectSillyTavern({
        origin: process.env.SILLY_TAVERN_URL ?? 'http://127.0.0.1:8000',
        handle: process.env.SILLY_TAVERN_HANDLE,
        password: process.env.SILLY_TAVERN_PASSWORD,
        basicAuthorization: process.env.SILLY_TAVERN_AUTHORIZATION,
    });
    try {
        const result = await client.callTool({ name: 'profile_info' });
        if (result.isError) throw new Error('The MCP profile lookup failed.');
        console.log(result.structuredContent);
    } finally {
        await client.close();
    }
}
