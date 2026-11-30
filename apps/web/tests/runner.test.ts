import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Runner, isProvider, mcpArgs, runLabel, speckitAllowList, type ProviderId, type Spawner } from '../server/runner.ts';

function fakeChild() {
    const child = new EventEmitter() as ChildProcess & { finish(code: number | null, signal?: string): void; stdout: PassThrough };
    const kills: string[] = [];
    Object.assign(child, {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kills,
        kill: (sig: string) => {
            kills.push(sig);
            return true;
        },
    });
    child.finish = (code, signal) => child.emit('close', code, signal ?? null);
    return child;
}

function setup(provider: ProviderId = 'claude') {
    const children: ReturnType<typeof fakeChild>[] = [];
    const calls: { bin: string; argv: string[]; cwd: string }[] = [];
    const events: string[] = [];
    let log = '';
    const spawner: Spawner = (bin, argv, opts) => {
        calls.push({ bin, argv, cwd: opts.cwd });
        const child = fakeChild();
        children.push(child);
        return child;
    };
    let cwd = '/project-a';
    const runner = new Runner({
        provider,
        settings: { permissionMode: 'acceptEdits', allowTools: ['Bash(git status*)', 'Bash(.specify/scripts/*)'] },
        cwd: () => cwd,
        hooks: () => ({
            began: (p) => events.push(`began ${p}`),
            settle: () => events.push('settle'),
            output: (chunk) => { log += chunk; },
            agentStatus: (running) => events.push(`status ${running}`),
        }),
        spawner,
    });
    return { runner, children, calls, events, log: () => log, setCwd: (next: string) => { cwd = next; } };
}

describe('Runner', () => {
    it('runs Claude headless with streamed JSON, the permission mode and the allowed tools', () => {
        const { runner, calls } = setup();
        runner.send('/speckit-plan specs/001\n\nRead the run instructions.');
        assert.equal(calls[0].bin, 'claude');
        assert.deepEqual(calls[0].argv, [
            '-p', '/speckit-plan specs/001\n\nRead the run instructions.',
            '--output-format', 'stream-json', '--verbose',
            '--permission-mode', 'acceptEdits',
            '--allowedTools', 'Bash(git status*),Bash(.specify/scripts/*)',
            '--strict-mcp-config',
        ]);
        assert.equal(calls[0].cwd, '/project-a');
    });

    it('loads only project and local Claude settings in strict mode', () => {
        const calls: string[][] = [];
        const runner = new Runner({
            provider: 'claude',
            settings: { permissionMode: 'auto', allowTools: [], strict: true },
            cwd: () => '/p',
            hooks: () => null,
            spawner: (_bin, argv) => { calls.push(argv); return fakeChild(); },
        });
        runner.send('/speckit-plan');
        assert.deepEqual(calls[0].slice(-5), ['--permission-mode', 'auto', '--setting-sources', 'project,local', '--strict-mcp-config']);
        assert.ok(!calls[0].includes('--allowedTools'));
    });

    it('reports the turn and the running label to the board', () => {
        const { runner, children, events } = setup();
        runner.send('/speckit-plan specs/001\n\nmore');
        assert.deepEqual(events, ['status /speckit-plan specs/001', 'began /speckit-plan specs/001\n\nmore']);
        children[0].finish(0);
        assert.deepEqual(events.slice(2), ['status null', 'settle']);
        assert.equal(runner.busy, false);
    });

    it('formats Claude stream-json into the run log', () => {
        const { runner, children, log } = setup();
        runner.send('/speckit-plan');
        const lines = [
            { type: 'system', subtype: 'init', model: 'claude-x', permissionMode: 'acceptEdits' },
            { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
            { type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied' }] } },
            { type: 'assistant', message: { content: [{ type: 'text', text: 'Wrote plan.md' }] } },
            { type: 'result', subtype: 'success', is_error: false, duration_ms: 4100, total_cost_usd: 0.12, num_turns: 3, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'npm test' } }] },
        ];
        const raw = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
        children[0].stdout.write(raw.slice(0, 40));
        children[0].stdout.write(raw.slice(40));
        children[0].finish(0);
        const text = log();
        assert.match(text, /claude-x · permission mode acceptEdits/);
        assert.match(text, /▸ Bash {2}npm test/);
        assert.match(text, /✗ Permission denied/);
        assert.match(text, /Wrote plan\.md/);
        assert.match(text, /done · 4s · \$0\.12 · 3 turns/);
        assert.match(text, /1 tool call was denied/);
        assert.match(text, /--allow-tool 'Bash\(npm \*\)'/);
        assert.doesNotMatch(text, /"type"/);
    });

    it('passes other providers\' output through as is', () => {
        const { runner, children, calls, log } = setup('codex');
        runner.send('/speckit-tasks');
        assert.deepEqual(calls[0].argv, ['exec', '/speckit-tasks']);
        children[0].stdout.write('plain text\n');
        assert.match(log(), /plain text/);
    });

    it('runs one prompt at a time, in order, in the folder chosen at its start', () => {
        const { runner, children, calls, events, setCwd } = setup();
        runner.send('first');
        runner.send('second');
        assert.equal(calls.length, 1);
        setCwd('/project-b');
        children[0].finish(0);
        assert.equal(calls.length, 2);
        assert.equal(calls[1].argv[1], 'second');
        assert.equal(calls[1].cwd, '/project-b');
        children[1].finish(1);
        assert.deepEqual(events.filter((e) => !e.startsWith('status')), ['began first', 'settle', 'began second', 'settle']);
    });

    it('stop kills the run, drops the queue and still settles once', () => {
        const { runner, children, calls, events, log } = setup();
        runner.send('first');
        runner.send('second');
        assert.equal(runner.stop(), true);
        assert.deepEqual((children[0] as unknown as { kills: string[] }).kills, ['SIGTERM']);
        children[0].finish(null, 'SIGTERM');
        assert.equal(calls.length, 1);
        assert.equal(events.filter((e) => e === 'settle').length, 1);
        assert.match(log(), /dropped 1 queued run/);
        assert.match(log(), /━━ stopped/);
        assert.equal(runner.stop(), false);
    });

    it('settles once and says how to fix a missing CLI', () => {
        const { runner, children, events, log } = setup();
        runner.send('x');
        children[0].emit('error', Object.assign(new Error('spawn claude ENOENT'), { code: 'ENOENT' }));
        children[0].finish(-2);
        assert.equal(events.filter((e) => e === 'settle').length, 1);
        assert.match(log(), /is claude installed and on PATH\?/);
    });
});

describe('mcpArgs', () => {
    it('keeps only the project\'s .mcp.json unless the user\'s servers are asked for', () => {
        const dir = mkdtempSync(join(tmpdir(), 'speckit-web-mcp-'));
        try {
            const base = { permissionMode: 'acceptEdits' as const, allowTools: [] };
            assert.deepEqual(mcpArgs(dir, base), ['--strict-mcp-config']);
            writeFileSync(join(dir, '.mcp.json'), '{"mcpServers":{}}');
            assert.deepEqual(mcpArgs(dir, base), ['--strict-mcp-config', '--mcp-config', join(dir, '.mcp.json')]);
            assert.deepEqual(mcpArgs(dir, { ...base, userMcp: true }), []);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('speckitAllowList', () => {
    it('allows the spec-kit scripts, the writer and local git, never git push', () => {
        const rules = speckitAllowList('/checkout/write-context.py');
        assert.ok(rules.includes('Bash(.specify/scripts/*)'));
        assert.ok(rules.includes('Bash(python3 /checkout/write-context.py *)'));
        assert.ok(rules.includes('Bash(git commit *)'));
        assert.ok(!rules.some((r) => /push|Bash\(\*\)|^Bash$/.test(r)));
    });
});

describe('helpers', () => {
    it('labels a run by its first line', () => {
        assert.equal(runLabel('/speckit-plan specs/001\n\nmore'), '/speckit-plan specs/001');
        assert.equal(runLabel('x'.repeat(100)).length, 80);
    });

    it('accepts only the listed providers', () => {
        assert.ok(isProvider('codex'));
        assert.ok(!isProvider('__proto__'));
        assert.ok(!isProvider('bash'));
    });
});
