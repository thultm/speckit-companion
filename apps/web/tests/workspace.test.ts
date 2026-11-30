import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseYaml } from '../server/yaml.ts';
import { discover, readHarness, reposFor } from '../server/workspace.ts';
import { claudeSettings, toolchainRules, DENY_RULES } from '../server/permissions.ts';
import { findHarnessRoot, reposAt, runExtras } from '../server/runExtras.ts';
import { changePrompt, listChanges, readChangeDoc, requestPrompt } from '../server/changes.ts';

const WORKSPACE = `# harness
project: acme
repos:
  - name: api
    url: git@example.com:acme/api.git
    default_branch: main
    toolchain:
      commands:
        test: npm test
        build: npm run build
        dev: npm run dev
        lint: "npm run lint && npm run format"
  - name: web
    stack: [react, "vite"]
    test_command: pnpm test
ports: { base: 4000, slots: 8 }
`;

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
const initRepo = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, '-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
};

describe('parseYaml', () => {
    it('reads the harness subset', () => {
        const doc = parseYaml(WORKSPACE) as any;
        assert.equal(doc.project, 'acme');
        assert.equal(doc.repos[0].toolchain.commands.test, 'npm test');
        assert.equal(doc.repos[0].toolchain.commands.lint, 'npm run lint && npm run format');
        assert.deepEqual(doc.repos[1].stack, ['react', 'vite']);
        assert.deepEqual(doc.ports, { base: 4000, slots: 8 });
    });

    it('refuses what it does not understand instead of guessing', () => {
        assert.throws(() => parseYaml('a:\n\tb: 1'), /tabs/);
        assert.throws(() => parseYaml('a: &x 1'), /anchors/);
        assert.throws(() => parseYaml('a: 1\na: 2'), /duplicate/);
        assert.throws(() => parseYaml('a: "open'), /unterminated/);
    });
});

describe('a harness workspace', () => {
    let root: string;

    before(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), 'speckit-web-ws-')));
        initRepo(root);
        writeFileSync(join(root, 'workspace.yaml'), WORKSPACE);
        mkdirSync(join(root, '.claude'));
        writeFileSync(join(root, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Bash(rm -rf *)'], ask: ['Bash(git push*)'], allow: ['Bash(*)'] }, sandbox: { enabled: true } }));
        initRepo(join(root, 'repos', 'api'));
        mkdirSync(join(root, 'repos', 'api', '.specify'));
        mkdirSync(join(root, 'intent', 'feat-login', 'handoffs'), { recursive: true });
        writeFileSync(join(root, 'intent', 'feat-login', 'plan.md'), '# Plan\n');
        writeFileSync(join(root, 'intent', 'feat-login', 'intent.md'), '# Intent\n\nLet people <b>log in</b>.\n');
        writeFileSync(join(root, 'intent', 'feat-login', 'handoffs', '2026-11-30.md'), '# Handoff\n');
        mkdirSync(join(root, 'intent', 'empty'));
        git(join(root, 'repos', 'api'), 'worktree', 'add', '-q', '-b', 'feat-x', join(root, 'repos', 'api-feat-x'));
    });
    after(() => rmSync(root, { recursive: true, force: true }));

    it('reads repos and their toolchain commands', () => {
        const h = readHarness(root)!;
        assert.equal(h.project, 'acme');
        assert.deepEqual(h.repos.map((r) => r.name), ['api', 'web']);
        assert.equal(h.repos[1].commands.test, 'pnpm test');
    });

    it('finds the harness, its repos and their worktrees', () => {
        const ws = discover(root);
        const byId = Object.fromEntries(ws.projects.map((p) => [p.id, p]));
        assert.equal(byId['.'].kind, 'harness');
        assert.equal(byId['.'].changes, true);
        assert.equal(byId['repos/api'].kind, 'repo');
        assert.equal(byId['repos/api'].speckit, true);
        assert.equal(byId['repos/api-feat-x'].kind, 'worktree');
        assert.equal(byId['repos/api-feat-x'].parent, 'repos/api');
        assert.equal(byId['repos/api-feat-x'].branch, 'feat-x');
        assert.deepEqual(reposFor(byId['repos/api'], ws).map((r) => r.name), ['api']);
        assert.deepEqual(reposFor(byId['.'], ws).map((r) => r.name), ['api', 'web']);
    });

    it('turns named toolchain commands into allow rules and refuses the rest', () => {
        const { rules, refused } = toolchainRules(readHarness(root)!.repos);
        assert.deepEqual(rules, ['Bash(npm run build)', 'Bash(npm run build *)', 'Bash(npm test)', 'Bash(npm test *)', 'Bash(pnpm test)', 'Bash(pnpm test *)']);
        assert.match(refused.join('\n'), /api\.lint .* shell operators/);
        assert.deepEqual(toolchainRules([{ name: 'x', commands: { test: 'bash' } }]).refused.length, 1);
    });

    it('takes deny and ask rules from the harness, never its allow rules', () => {
        const s = claudeSettings({ sandbox: true, harnessRoot: root });
        assert.deepEqual(s.json, { permissions: { deny: ['Bash(rm -rf *)'], ask: ['Bash(git push*)'] }, sandbox: { enabled: true } });
        assert.match(s.source, /\.claude\/settings\.json$/);
        assert.equal(claudeSettings({ sandbox: false, harnessRoot: root }).json.sandbox, undefined);
        const built = claudeSettings({ sandbox: false, harnessRoot: null });
        assert.equal(built.source, 'built-in rules');
        assert.deepEqual((built.json.permissions as any).deny, DENY_RULES);
    });

    it('gives a run in a repo that repo\'s commands, and the harness every repo\'s', () => {
        const repos = readHarness(root)!.repos;
        assert.equal(findHarnessRoot(join(root, 'repos', 'api')), root);
        assert.deepEqual(reposAt(join(root, 'repos', 'api'), root, repos).map((r) => r.name), ['api']);
        assert.deepEqual(reposAt(root, root, repos).map((r) => r.name), ['api', 'web']);
        const extras = runExtras(join(root, 'repos', 'api'), { sandbox: false });
        assert.ok(extras.allowTools.includes('Bash(npm test)'));
        assert.ok(!extras.allowTools.includes('Bash(pnpm test)'));
        assert.match(extras.notes.join('\n'), /deny and ask rules: .*settings\.json/);
        assert.match(extras.notes.join('\n'), /shell operators/);
    });

    it('lists change records and reads only the documents it listed', () => {
        const [change, ...rest] = listChanges(root);
        assert.equal(rest.length, 0);
        assert.deepEqual(change, { ...change, name: 'feat-login', docs: ['intent', 'plan', 'handoffs/2026-11-30'] });
        assert.match(readChangeDoc(root, 'feat-login', 'intent'), /log in/);
        assert.throws(() => readChangeDoc(root, 'feat-login', '../../workspace'), /No such document/);
        assert.throws(() => readChangeDoc(root, '..', 'intent'), /No such document/);
        assert.equal(changePrompt('plan', 'feat-login'), '/change-workflow:planning-a-change feat-login');
        assert.throws(() => changePrompt('plan', 'feat login; rm'), /Not a change name/);
        assert.equal(requestPrompt('  add SSO '), '/change-workflow:choosing-a-workflow add SSO');
        assert.throws(() => requestPrompt(' '), /Describe/);
    });
});

describe('outside a harness', () => {
    it('uses the built-in rules and no toolchain', () => {
        const dir = mkdtempSync(join(tmpdir(), 'speckit-web-plain-'));
        try {
            const extras = runExtras(dir, { sandbox: true });
            assert.equal(extras.allowTools.length, 0);
            assert.equal((extras.settingsJson!.sandbox as any).enabled, true);
            assert.match(extras.notes[0], /built-in rules · sandbox on/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
