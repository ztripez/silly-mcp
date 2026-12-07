import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import {
    access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile,
} from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const source = dirname(fileURLToPath(import.meta.url));
const uiFiles = ['manifest.json', 'index.js', 'models.js', 'tavern.js', 'library.js', 'regex.js', 'regex-worker.js', 'style.css'];
const pluginFiles = ['index.js', 'profile.js', 'package.json', 'package-lock.json'];
const help = `Usage: node install.mjs <SillyTavern directory> [--config FILE] [--data-root DIR] [--profile HANDLE] [--server-only]
Run as the SillyTavern server user, then restart SillyTavern.`;
const isCodeStorage = path => /^\/mnt\/(?:fast-)?code(?:\/|$)/.test(path);

async function readOptional(path) {
    try {
        return await readFile(path, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        return undefined;
    }
}

async function runtimeDirectory(path) {
    // Resolve existing ancestors before creating anything through a symlink.
    let parent = path;
    for (;;) {
        try {
            const actual = resolve(await realpath(parent), relative(parent, path));
            if (isCodeStorage(actual)) {
                throw new Error(`The installation needs writable runtime storage outside /mnt/code: ${path}`);
            }
            await mkdir(actual, { recursive: true });
            return actual;
        } catch (error) {
            if (error.code !== 'ENOENT' || parent === dirname(parent)) throw error;
            parent = dirname(parent);
        }
    }
}

async function stageFiles(parent, from, files) {
    const stage = await mkdtemp(join(parent, '.silly-mcp-install-'));
    const next = join(stage, 'next');
    try {
        await mkdir(next);
        await Promise.all(files.map(file => copyFile(join(from, file), join(next, file))));
        return { stage, next, previous: join(stage, 'previous'), destination: join(parent, 'silly-mcp') };
    } catch (error) {
        await rm(stage, { recursive: true, force: true });
        throw error;
    }
}

async function activate(entry) {
    try {
        await rename(entry.destination, entry.previous);
        entry.backedUp = true;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    await rename(entry.next, entry.destination);
    entry.installed = true;
}

async function checkExisting(directory, file, key, expected) {
    try {
        await stat(directory);
    } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
    }
    const contents = await readOptional(join(directory, file));
    if (!contents || JSON.parse(contents)?.[key] !== expected) {
        throw new Error(`The installation directory belongs to another application: ${directory}`);
    }
}

async function install(root, options) {
    if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('Use Node.js 22 or later.');
    const configPath = await realpath(resolve(options.config ?? join(root, 'config.yaml')));
    await access(join(root, 'server.js'), constants.R_OK);
    const require = createRequire(join(root, 'package.json'));
    const { parseDocument } = require('yaml');
    const config = parseDocument(await readFile(configPath, 'utf8'));
    if (config.errors.length) throw config.errors[0];

    const pluginOverride = process.env.SILLYTAVERN_ENABLESERVERPLUGINS;
    if (pluginOverride === '' || pluginOverride?.trim().toLowerCase() === 'false') {
        throw new Error('Set SILLYTAVERN_ENABLESERVERPLUGINS=true in the SillyTavern environment before installing.');
    }
    const pluginsEnabled = config.get('enableServerPlugins');
    const configure = pluginOverride === undefined && pluginsEnabled !== true
        && String(pluginsEnabled).trim().toLowerCase() !== 'true';
    if (configure) {
        // Check before staging or replacing installations. Already enabled read-only mounts work.
        if (isCodeStorage(configPath)) {
            throw new Error('Use a SillyTavern runtime config outside /mnt/code or enable server plugins through the environment.');
        }
        await access(configPath, constants.W_OK);
        config.set('enableServerPlugins', true);
    }

    const plugins = await runtimeDirectory(join(root, 'plugins'));
    await checkExisting(join(plugins, 'silly-mcp'), 'package.json', 'name', 'silly-mcp-server-plugin');

    let extensions;
    if (!options['server-only']) {
        const data = await runtimeDirectory(options['data-root'] ? resolve(options['data-root'])
            : resolve(root, process.env.SILLYTAVERN_DATAROOT ?? config.get('dataRoot') ?? 'data'));
        const profile = options.profile ?? 'default-user';
        if (!/^[a-z0-9][a-z0-9-]*$/.test(profile)) throw new Error('Enter a valid SillyTavern profile handle.');
        const local = join(data, profile, 'extensions');
        const global = join(root, 'public', 'scripts', 'extensions', 'third-party');
        const localManifest = await readOptional(join(local, 'silly-mcp', 'manifest.json'));
        const globalManifest = await readOptional(join(global, 'silly-mcp', 'manifest.json'));
        extensions = await runtimeDirectory(!localManifest && globalManifest ? global : local);
        await checkExisting(join(extensions, 'silly-mcp'), 'manifest.json', 'homePage', 'https://github.com/ztripez/silly-mcp');
    }

    const copies = [];
    let configStage;
    try {
        copies.push(await stageFiles(plugins, join(source, 'server-plugin'), pluginFiles));
        const dependencies = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', [
            'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund',
        ], { cwd: copies[0].next, stdio: 'inherit', shell: process.platform === 'win32' });
        if (dependencies.error) throw dependencies.error;
        if (dependencies.status !== 0) throw new Error('npm ci failed while installing MCP dependencies.');

        if (extensions) copies.push(await stageFiles(extensions, source, uiFiles));
        if (configure) {
            configStage = await mkdtemp(join(dirname(configPath), '.silly-mcp-config-'));
            const nextConfig = join(configStage, basename(configPath));
            const mode = (await stat(configPath)).mode & 0o777;
            await writeFile(nextConfig, config.toString(), { mode });
            await chmod(nextConfig, mode);
        }
        for (const entry of copies) await activate(entry);
        if (configure) await rename(join(configStage, basename(configPath)), configPath);
    } catch (error) {
        for (const entry of copies.toReversed()) {
            if (entry.installed) await rename(entry.destination, entry.next);
            if (entry.backedUp) {
                await rename(entry.previous, entry.destination);
                entry.backedUp = false;
            }
        }
        throw error;
    } finally {
        if (configStage) await rm(configStage, { recursive: true, force: true });
        for (const entry of copies) {
            if (!entry.backedUp) await rm(entry.stage, { recursive: true, force: true });
        }
    }

    for (const entry of copies) {
        if (entry.backedUp) console.log(`Previous installation saved at ${entry.previous}`);
    }
    console.log(extensions ? 'Installed Admin Toolbox and the MCP server plugin.' : 'Installed the MCP server plugin.');
    console.log('Restart SillyTavern to load /api/plugins/silly-mcp/mcp.');
}

try {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            config: { type: 'string' }, 'data-root': { type: 'string' },
            profile: { type: 'string' }, 'server-only': { type: 'boolean' }, help: { type: 'boolean' },
        },
    });
    if (values.help) console.log(help);
    else if (positionals.length !== 1) throw new Error(help);
    else await install(await realpath(resolve(positionals[0])), values);
} catch (error) {
    console.error(`SillyTavern Admin Toolbox install failed: ${error.message}`);
    process.exitCode = 1;
}
