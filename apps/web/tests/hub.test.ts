import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createHub, type Hub } from '../server/hub.ts';
import type { SpecServerOptions } from '../../copilot-canvas/com.github.copilot/extensions/speckit-companion/server.mjs';

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });

describe('the hub', () => {
    let root: string;
    let hub: Hub;
    const boards: SpecServerOptions[] = [];
    const runs: { argv: string[]; cwd: string; child: ChildProcess & { stdout: PassThrough } }[] = [];

    const call = async (path: string, body?: unknown, headers: Record<string, string> = { 'x-speckit-token': hub.token }) => {
        const res = await fetch(`http://127.0.0.1:${hub.port}${path}`, { method: body ? 'POST' : 'GET', headers: { ...headers, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
        return { status: res.status, body: (await res.json().catch(() => null)) as any };
    };

    before(async () => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'speckit-web-hub-')));
        writeFileSync(join(root, 'workspace.yaml'), 'project: acme\nrepos:\n  - name: api\n');
        mkdirSync(join(root, 'intent', 'feat-a'), { recursive: true });
        writeFileSync(join(root, 'intent', 'feat-a', 'intent.md'), '# Intent\n\n<script>alert(1)</script>\n');
        const app = join(root, 'apps', 'shop');
        mkdirSync(join(app, '.specify'), { recursive: true });
        git(app, 'init', '-q', '-b', 'main');
        git(app, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
        hub = await createHub({
            start: root,
            provider: 'claude',
            settings: { permissionMode: 'acceptEdits', allowTools: [] },
            sandbox: false,
            createBoard: async (options) => {
                boards.push(options);
                return { url: `http://127.0.0.1:1/?token=board${boards.length}`, port: 1, began() {}, settle() {}, output() {}, agentStatus() {}, close: async () => {} };
            },
            spawner: (_bin, argv, opts) => {
                const child = new EventEmitter() as ChildProcess & { stdout: PassThrough };
                Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
                runs.push({ argv, cwd: opts.cwd, child });
                return child;
            },
        });
    });
    after(async () => {
        await hub.close();
        rmSync(root, { recursive: true, force: true });
    });

    it('refuses calls without the token or from another origin', async () => {
        assert.equal((await call('/api/workspace', undefined, {})).status, 403);
        assert.equal((await call('/api/workspace', undefined, { 'x-speckit-token': hub.token, origin: 'http://evil.example' })).status, 403);
    });

    it('lists the harness and the spec kit folder under it', async () => {
        const { body } = await call('/api/workspace');
        assert.equal(body.harness.project, 'acme');
        assert.deepEqual(body.projects.map((p: any) => [p.id, p.kind]), [['.', 'harness'], ['apps/shop', 'speckit']]);
        assert.ok(body.actions.some((a: any) => a.skill === 'planning-a-change'));
    });

    it('opens one board per project, once, in that project', async () => {
        const first = await call('/api/open', { id: 'apps/shop' });
        const again = await call('/api/open', { id: 'apps/shop' });
        assert.equal(first.body.url, again.body.url);
        assert.equal(boards.length, 1);
        assert.equal(boards[0].root, join(root, 'apps', 'shop'));
        assert.ok(boards[0].reply);
        assert.equal((await call('/api/open', { id: '../etc' })).status, 404);
    });

    it('renders change documents as escaped markup and runs a change step in the harness', async () => {
        const { body } = await call('/api/change?id=.&change=feat-a&doc=intent');
        assert.doesNotMatch(body.html, /<script>/);
        assert.equal((await call('/api/change?id=.&change=feat-a&doc=../../workspace')).status, 404);
        assert.deepEqual((await call('/api/change/run', { id: '.', change: 'feat-a', action: 'plan' })).body, { sent: true });
        const run = runs.at(-1)!;
        assert.equal(run.cwd, root);
        assert.equal(run.argv[1], '/change-workflow:planning-a-change feat-a');
        assert.equal((await call('/api/change/run', { id: '.', change: 'feat-a', action: 'merge' })).status, 400);
        assert.equal((await call('/api/change/run', { id: '.', change: 'nope', action: 'plan' })).status, 404);
        run.child.stdout.write(`${JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1', model: 'm' })}\n`);
        run.child.stdout.end();
        run.child.emit('close', 0, null);
        assert.match((await call('/api/log?id=.')).body.log, /planning-a-change feat-a[\s\S]*exited 0/);
        assert.deepEqual((await call('/api/reply', { id: '.', text: 'yes' })).body, { sent: true });
        assert.deepEqual(runs.at(-1)!.argv.slice(0, 4), ['-p', 'yes', '--resume', 's-1']);
    });

    it('makes a worktree for a spec kit repo, not for the harness', async () => {
        assert.equal((await call('/api/worktree', { id: '.', name: 'x' })).status, 400);
        assert.equal((await call('/api/worktree', { id: 'apps/shop', name: 'Bad Name' })).status, 400);
        const made = await call('/api/worktree', { id: 'apps/shop', name: 'try-1' });
        assert.equal(made.status, 200);
        assert.equal(made.body.project.kind, 'worktree');
        assert.equal(made.body.project.branch, 'try-1');
        assert.equal(made.body.project.path, join(root, 'apps', 'shop', '.claude', 'worktrees', 'try-1'));
        assert.equal((await call('/api/worktree', { id: 'apps/shop', name: 'try-1' })).status, 409);
    });
});
