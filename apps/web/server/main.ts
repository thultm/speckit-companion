// `node server/main.ts [--root <folder>] [--board] [--provider claude|codex|gemini] [--permission-mode …] [--allow-tool <rule>]…`
// The hub (every project under the folder, one board each) or, with --board, a single canvas board; steps run through a local AI CLI.
import { parseArgs } from 'node:util';
import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createSpecServer, type SpecBoard } from '../../copilot-canvas/com.github.copilot/extensions/speckit-companion/server.mjs';
import { createHub } from './hub.ts';
import { runExtras } from './runExtras.ts';
import { CLAUDE_PERMISSION_MODES, PROVIDERS, Runner, isProvider, speckitAllowList, type ClaudePermissionMode, type RunSettings } from './runner.ts';

const { values } = parseArgs({
    options: {
        root: { type: 'string' },
        board: { type: 'boolean', default: false },
        port: { type: 'string' },
        provider: { type: 'string', default: 'claude' },
        'permission-mode': { type: 'string', default: 'acceptEdits' },
        'allow-tool': { type: 'string', multiple: true, default: [] },
        'no-speckit-allowlist': { type: 'boolean', default: false },
        'strict-permissions': { type: 'boolean', default: false },
        'user-mcp': { type: 'boolean', default: false },
        sandbox: { type: 'boolean', default: false },
        quiet: { type: 'boolean', default: false },
    },
});

function fail(message: string): never {
    console.error(message);
    process.exit(2);
}

if (!isProvider(values.provider)) fail(`Unknown provider "${values.provider}". Use one of: ${Object.keys(PROVIDERS).join(', ')}.`);
const provider = values.provider;
const permissionMode = values['permission-mode'] as ClaudePermissionMode;
if (!CLAUDE_PERMISSION_MODES.includes(permissionMode)) fail(`Unknown permission mode "${permissionMode}". Use one of: ${CLAUDE_PERMISSION_MODES.join(', ')}.`);
const port = values.port === undefined ? undefined : Number(values.port);
if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) fail(`--port must be a port number, not "${values.port}".`);

const checkoutWriter = fileURLToPath(new URL('../../speckit-extension/scripts/write-context.py', import.meta.url));
const allowTools = [...(values['no-speckit-allowlist'] ? [] : speckitAllowList(existsSync(checkoutWriter) ? checkoutWriter : null)), ...values['allow-tool']];
const settings: RunSettings = { permissionMode, allowTools, strict: values['strict-permissions'], userMcp: values['user-mcp'] };
const startRoot = realpathSync(values.root ?? process.env.SPECKIT_ROOT ?? process.env.INIT_CWD ?? process.cwd());
const write = values.quiet ? undefined : (text: string) => process.stdout.write(text);

let url: string;
let close: () => Promise<void>;
let stopRuns = () => {};

if (values.board) {
    let root = startRoot;
    let board: SpecBoard | null = null;
    const runner = new Runner({
        provider,
        settings,
        cwd: () => root,
        hooks: () => board,
        extras: provider === 'claude' ? (cwd) => runExtras(cwd, { sandbox: values.sandbox }) : undefined,
        echo: write,
    });
    board = await createSpecServer({
        root,
        manual: Boolean(values.root),
        agent: { name: PROVIDERS[provider].label },
        send: async (prompt) => runner.send(prompt),
        stop: async () => runner.stop(),
        reply: async (text) => runner.reply(text),
        log: (message) => console.error(message),
        saveRoot: (next) => { root = next; },
        clearRoot: () => { root = startRoot; },
    });
    url = board.url;
    close = () => board!.close();
    stopRuns = () => runner.stop();
} else {
    const hub = await createHub({
        start: startRoot,
        provider,
        settings,
        sandbox: values.sandbox,
        port,
        echo: write && ((p, text) => write(text.replace(/^(?=.)/gm, `[${p.name}] `))),
        log: (message) => console.error(message),
    });
    const ws = hub.workspace();
    console.log(`${ws.harness ? `XNOR harness ${ws.harness.project ?? ''}` : 'Folder'} · ${ws.projects.length} project${ws.projects.length === 1 ? '' : 's'} found`);
    if (ws.harness?.error) console.log(`! ${ws.harness.error}`);
    url = hub.url;
    close = () => hub.close();
}

console.log(`SpecKit Companion web · ${PROVIDERS[provider].label} · ${startRoot}`);
if (provider === 'claude') {
    console.log(`Claude permissions: --permission-mode ${permissionMode}${allowTools.length ? `, ${allowTools.length} allowed tool rules` : ''}${permissionMode === 'bypassPermissions' ? ' (every tool runs unchecked)' : ''}; deny and ask rules from the harness's .claude/settings.json, else built in`);
    console.log(values.sandbox ? 'Claude sandbox: on (shell commands run sandboxed; a host without sandbox support fails the run).' : 'Claude sandbox: off. Pass --sandbox to run shell commands sandboxed.');
    console.log(values['user-mcp'] ? 'Claude MCP servers: yours, claude.ai\'s and the project\'s.' : 'Claude MCP servers: the project\'s .mcp.json only. Pass --user-mcp to add yours.');
    console.log(values['strict-permissions'] ? 'Claude settings: project and local only.' : 'Claude settings: yours apply too (~/.claude/settings.json can widen these, e.g. defaultMode). Pass --strict-permissions to ignore them.');
}
console.log(`Open: ${url}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, async () => {
        stopRuns();
        await close();
        process.exit(0);
    });
}
