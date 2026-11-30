import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { readProjectRules } from '../server/projectConfig.ts';
import { Runner } from '../server/runner.ts';
import { runExtras } from '../server/runExtras.ts';

describe('.speckit-web.json', () => {
    let root: string;
    const write = (data: unknown) => writeFileSync(join(root, '.speckit-web.json'), typeof data === 'string' ? data : JSON.stringify(data));

    before(() => { root = mkdtempSync(join(tmpdir(), 'speckit-web-cfg-')); });
    after(() => rmSync(root, { recursive: true, force: true }));

    it('is optional', () => {
        assert.deepEqual(readProjectRules(join(root, 'missing')), { allowTools: [], refused: [] });
    });

    it('keeps named commands and refuses rules that grant a whole tool', () => {
        write({ allowTools: ['Bash(npm test)', 'Bash(npm run build*)', 'Bash', 'Bash(*)', 'Bash( * )', 'Bash(:*)', 'WebFetch', 'Bash(a),Bash(*)', 42] });
        const rules = readProjectRules(root);
        assert.deepEqual(rules.allowTools, ['Bash(npm test)', 'Bash(npm run build*)']);
        assert.equal(rules.refused.length, 7);
        assert.match(rules.refused.join('\n'), /Bash\(\*\) is too broad/);
        assert.match(rules.refused.join('\n'), /comma/);
    });

    it('reports a broken file instead of failing the run', () => {
        write('{ not json');
        assert.match(readProjectRules(root).refused[0], /not valid JSON/);
        write({ allowTools: 'Bash(npm test)' });
        assert.match(readProjectRules(root).refused[0], /must be a list/);
    });

    it('adds the project rules to a run in that project and says so in the log', () => {
        write({ allowTools: ['Bash(npm test)'] });
        const argv: string[][] = [];
        let log = '';
        const runner = new Runner({
            provider: 'claude',
            settings: { permissionMode: 'acceptEdits', allowTools: ['Bash(git status*)'] },
            cwd: () => root,
            extras: (cwd) => runExtras(cwd, { sandbox: false }),
            hooks: () => ({ began() {}, settle() {}, output: (c) => { log += c; }, agentStatus() {} }),
            spawner: (_bin, args) => {
                argv.push(args);
                const child = new EventEmitter() as ChildProcess;
                Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
                return child;
            },
        });
        runner.send('/speckit-implement');
        assert.equal(argv[0][argv[0].indexOf('--allowedTools') + 1], 'Bash(git status*),Bash(npm test)');
        assert.match(log, /project allows Bash\(npm test\)/);
    });
});
