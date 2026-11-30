// The hub: one page listing every project under the start folder (an XNOR harness, its repos, Spec Kit folders and their
// worktrees). Each project gets its own canvas board and its own runner when first opened, so projects run in parallel.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { execFileSync } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSpecServer, type SpecBoard, type SpecServerOptions } from '../../copilot-canvas/com.github.copilot/extensions/speckit-companion/server.mjs';
import { renderMarkdown } from '../../copilot-canvas/com.github.copilot/extensions/speckit-companion/vendor/viewer-markdown.mjs';
import { CHANGE_ACTIONS, changePrompt, isChangeAction, listChanges, readChangeDoc, requestPrompt } from './changes.ts';
import { runExtras } from './runExtras.ts';
import { PROVIDERS, Runner, type ProviderId, type RunSettings, type Spawner } from './runner.ts';
import { discover, type Project, type Workspace } from './workspace.ts';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const CANVAS = fileURLToPath(new URL('../../copilot-canvas/com.github.copilot/extensions/speckit-companion/', import.meta.url));
const ASSETS: Record<string, [string, string]> = {
    '/': [join(PUBLIC, 'hub.html'), 'text/html; charset=utf-8'],
    '/hub.js': [join(PUBLIC, 'hub.js'), 'text/javascript; charset=utf-8'],
    '/hub.css': [join(PUBLIC, 'hub.css'), 'text/css; charset=utf-8'],
    '/canvas.css': [join(CANVAS, 'public', 'styles.css'), 'text/css; charset=utf-8'],
    '/viewer.css': [join(CANVAS, 'vendor', 'viewer.css'), 'text/css; charset=utf-8'],
};
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-src http://127.0.0.1:*; img-src 'self' data:; base-uri 'none'; form-action 'none'";
const LOG_LIMIT = 256 * 1024;
const BODY_LIMIT = 16 * 1024;
const WORKTREE_NAME = /^[a-z0-9][a-z0-9._-]{0,59}$/;

export interface HubOptions {
    start: string;
    provider: ProviderId;
    settings: RunSettings;
    sandbox: boolean;
    port?: number;
    /** Every run-log line, with the project it belongs to. */
    echo?(project: Project, text: string): void;
    log?(message: string): void;
    createBoard?: (options: SpecServerOptions) => Promise<SpecBoard>;
    spawner?: Spawner;
    git?: typeof execFileSync;
}

interface Entry {
    project: Project;
    runner: Runner;
    board: SpecBoard | null;
    opening: Promise<SpecBoard> | null;
    cwd: string;
    running: string | null;
    log: string;
}

export interface Hub {
    url: string;
    port: number;
    token: string;
    workspace(): Workspace;
    close(): Promise<void>;
}

class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
        super(message);
        this.status = status;
    }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > BODY_LIMIT) throw new HttpError(413, 'Request too large.');
        chunks.push(chunk);
    }
    if (!chunks.length) return {};
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export async function createHub(opts: HubOptions): Promise<Hub> {
    const token = randomBytes(24).toString('base64url');
    const git = opts.git ?? execFileSync;
    const createBoard = opts.createBoard ?? createSpecServer;
    const provider = PROVIDERS[opts.provider];
    let ws = discover(opts.start, git);
    const entries = new Map<string, Entry>();
    const clients = new Set<ServerResponse>();
    let host = '';
    let origin = '';

    const emit = (event: string, data: unknown) => {
        const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const client of clients) client.write(payload);
    };

    const project = (id: unknown): Project => {
        const found = ws.projects.find((p) => p.id === id);
        if (!found) throw new HttpError(404, 'No such project.');
        return found;
    };

    function entry(p: Project): Entry {
        const known = entries.get(p.id);
        if (known) return known;
        const e: Entry = { project: p, board: null, opening: null, cwd: p.path, running: null, log: '', runner: null as unknown as Runner };
        e.runner = new Runner({
            provider: opts.provider,
            settings: opts.settings,
            cwd: () => e.cwd,
            hooks: () => e.board,
            extras: opts.provider === 'claude' ? (cwd) => runExtras(cwd, { sandbox: opts.sandbox }) : undefined,
            echo: (text) => {
                e.log = (e.log + text).slice(-LOG_LIMIT);
                emit('output', { id: p.id, chunk: text });
                opts.echo?.(p, text);
            },
            onStatus: (running) => {
                e.running = running;
                emit('status', { id: p.id, running, canReply: e.runner.canReply });
            },
            spawner: opts.spawner,
        });
        entries.set(p.id, e);
        return e;
    }

    async function open(p: Project): Promise<SpecBoard> {
        const e = entry(p);
        if (e.board) return e.board;
        e.opening ??= createBoard({
            root: p.path,
            manual: true,
            agent: { name: provider.label },
            send: async (prompt) => e.runner.send(prompt),
            stop: async () => e.runner.stop(),
            reply: async (text) => e.runner.reply(text),
            log: (message) => opts.log?.(`[${p.name}] ${message}`),
            saveRoot: (next) => { e.cwd = next; },
            clearRoot: () => { e.cwd = p.path; },
        }).then((board) => {
            e.board = board;
            emit('status', { id: p.id, running: e.running, open: true });
            return board;
        }).finally(() => { e.opening = null; });
        return e.opening;
    }

    const view = (p: Project) => {
        const e = entries.get(p.id);
        return { ...p, running: e?.running ?? null, open: Boolean(e?.board), canReply: Boolean(e?.runner.canReply) };
    };

    const workspaceView = () => ({
        root: ws.root,
        agent: provider.label,
        harness: ws.harness ? { project: ws.harness.project, repos: ws.harness.repos.map((r) => r.name), error: ws.harness.error ?? null } : null,
        projects: ws.projects.map(view),
        actions: Object.entries(CHANGE_ACTIONS).map(([id, a]) => ({ id, label: a.label, skill: a.skill })),
    });

    function rescan() {
        ws = discover(opts.start, git);
        for (const [id, e] of entries) {
            const now = ws.projects.find((p) => p.id === id);
            if (now) e.project = now;
        }
        emit('workspace', workspaceView());
    }

    function addWorktree(p: Project, name: string) {
        if (p.kind !== 'speckit') throw new HttpError(400, p.kind === 'worktree' ? 'Make worktrees from the main checkout.' : 'In an XNOR harness, start a change with claude -w <type-name>; the harness hook makes the worktrees.');
        if (!WORKTREE_NAME.test(name)) throw new HttpError(400, 'Use lowercase letters, digits, dots, dashes or underscores.');
        const dir = join(p.path, '.claude', 'worktrees', name);
        if (existsSync(dir)) throw new HttpError(409, `${dir} already exists.`);
        mkdirSync(join(p.path, '.claude', 'worktrees'), { recursive: true });
        try {
            git('git', ['-C', p.path, 'worktree', 'add', '-b', name, dir], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (err) {
            const stderr = (err as { stderr?: string }).stderr;
            throw new HttpError(400, `git worktree add failed: ${(stderr || (err as Error).message).trim()}`);
        }
        rescan();
        return ws.projects.find((q) => q.path === dir || q.path.endsWith(`/.claude/worktrees/${name}`)) ?? null;
    }

    function authorized(req: IncomingMessage, url: URL): boolean {
        if (req.headers.host !== host) return false;
        if (req.headers.origin && req.headers.origin !== origin) return false;
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') return false;
        const given = Buffer.from(String(req.headers['x-speckit-token'] ?? url.searchParams.get('token') ?? ''));
        const want = Buffer.from(token);
        return given.length === want.length && timingSafeEqual(given, want);
    }

    async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
        if (!authorized(req, url)) return sendJson(res, 403, { error: 'Forbidden' });
        const q = url.searchParams;
        const path = url.pathname;
        if (req.method === 'GET') {
            if (path === '/api/workspace') return sendJson(res, 200, workspaceView());
            if (path === '/api/log') {
                const e = entries.get(project(q.get('id')).id);
                return sendJson(res, 200, { log: e?.log ?? '', running: e?.running ?? null });
            }
            if (path === '/api/changes') return sendJson(res, 200, { changes: listChanges(project(q.get('id')).path) });
            if (path === '/api/change') {
                const markdown = readChangeDoc(project(q.get('id')).path, str(q.get('change')), str(q.get('doc')));
                return sendJson(res, 200, { html: renderMarkdown(markdown) });
            }
            if (path === '/api/events') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
                clients.add(res);
                res.write(`event: workspace\ndata: ${JSON.stringify(workspaceView())}\n\n`);
                const ping = setInterval(() => res.write(': ping\n\n'), 25000);
                req.on('close', () => {
                    clearInterval(ping);
                    clients.delete(res);
                });
                return;
            }
        }
        if (req.method === 'POST') {
            const body = await readJson(req);
            if (path === '/api/rescan') {
                rescan();
                return sendJson(res, 200, workspaceView());
            }
            const p = project(body.id);
            if (path === '/api/open') return sendJson(res, 200, { url: (await open(p)).url });
            if (path === '/api/worktree') return sendJson(res, 200, { project: addWorktree(p, str(body.name)) });
            if (path === '/api/change/run') {
                if (!p.changes) throw new HttpError(400, 'This project has no intent/ folder.');
                if (!isChangeAction(body.action)) throw new HttpError(400, 'Unknown action.');
                if (!listChanges(p.path).some((c) => c.name === body.change)) throw new HttpError(404, 'No such change.');
                return sendJson(res, 200, { sent: entry(p).runner.send(changePrompt(body.action, str(body.change))) });
            }
            if (path === '/api/request') {
                if (!ws.harness || !(p.kind === 'harness' || p.changes)) throw new HttpError(400, 'Requests go to an XNOR harness.');
                return sendJson(res, 200, { sent: entry(p).runner.send(requestPrompt(str(body.text))) });
            }
            if (path === '/api/stop') return sendJson(res, 200, { stopped: entries.get(p.id)?.runner.stop() ?? false });
            if (path === '/api/reply') return sendJson(res, 200, { sent: entries.get(p.id)?.runner.reply(str(body.text)) ?? false });
        }
        return sendJson(res, 404, { error: 'Not found' });
    }

    const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        try {
            if (url.pathname.startsWith('/api/')) return await api(req, res, url);
            if (req.headers.host !== host) return sendJson(res, 403, { error: 'Forbidden' });
            const asset = ASSETS[url.pathname];
            if (!asset || req.method !== 'GET') return sendJson(res, 404, { error: 'Not found' });
            res.writeHead(200, { 'Content-Type': asset[1], 'Cache-Control': 'no-store', 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
            res.end(await readFile(asset[0]));
        } catch (err) {
            const status = err instanceof HttpError ? err.status : (err as { status?: number }).status ?? 400;
            sendJson(res, status, { error: (err as Error).message });
        }
    });
    await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
    });
    const port = (server.address() as { port: number }).port;
    host = `127.0.0.1:${port}`;
    origin = `http://${host}`;

    return {
        url: `${origin}/?token=${encodeURIComponent(token)}`,
        port,
        token,
        workspace: () => ws,
        async close() {
            for (const e of entries.values()) {
                e.runner.stop();
                await e.board?.close();
            }
            for (const client of clients) client.end();
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}
