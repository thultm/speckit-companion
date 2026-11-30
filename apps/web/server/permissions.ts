// The permission set every headless Claude run gets: deny rules hold in every permission mode (auto and bypassPermissions
// included) and an "ask" rule cannot be answered under -p, so it blocks. Inside an XNOR harness the harness's own
// .claude/settings.json is the source; the lists below are the fallback for other projects, adapted from the harness
// template in xnor-marketplace (plugins/project-setup/skills/creating-harness/assets/template/.claude/settings.json).
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceRepo } from './workspace.ts';

export const DENY_RULES = [
    'Bash(*git *reset *--hard*)',
    'Bash(*git checkout .)', 'Bash(*git checkout . *)', 'Bash(*git checkout -- .)', 'Bash(*git checkout -- . *)',
    'Bash(*git restore *)', 'Bash(*git -C * restore *)',
    'Bash(*git *clean *-*f*)',
    'Bash(*git *stash *drop*)', 'Bash(*git *stash *clear*)',
    'Bash(*git *branch *-D*)', 'Bash(*git *branch *--force*)',
    'Bash(*git *worktree *remove *--force*)',
    'Bash(*git *push *--force*)', 'Bash(*git *push *-f)', 'Bash(*git *push *-f *)', 'Bash(*git *push *+*)',
    'Bash(* --no-verify*)',
    'Bash(*rm *.git)', 'Bash(*rm *.git/*)', 'Bash(*rm *.git *)',
    'Bash(*find *-delete*)',
    'Bash(* .env*)', 'Bash(*/.env*)',
    'Read(**/.env*)', 'Read(~/.ssh/**)', 'Read(~/.aws/**)', 'Read(~/.config/gcloud/**)', 'Read(~/.azure/**)', 'Read(~/.kube/**)',
    'Read(~/.config/gh/**)', 'Read(~/.docker/config.json)', 'Read(~/.netrc)', 'Read(~/.git-credentials)',
    'Edit(./.claude/settings.json)', 'Edit(~/.claude/settings.json)', 'Write(./.claude/settings.json)', 'Write(~/.claude/settings.json)',
];

/** Things only a person does: pushing and publishing. Under -p nobody can answer, so each of these is refused. */
export const ASK_RULES = [
    'Bash(*git push*)', 'Bash(*git -C * push*)',
    'Bash(*gh pr create*)', 'Bash(*gh pr comment*)', 'Bash(*gh pr merge*)', 'Bash(*gh pr review*)',
    'Bash(*gh issue create*)', 'Bash(*gh issue comment*)', 'Bash(*gh release *)', 'Bash(*gh api *)',
    'Bash(*npm publish*)', 'Bash(*twine upload*)', 'Bash(*mvn *deploy*)', 'Bash(*gradle* publish*)',
];

const SANDBOX_DOMAINS = ['registry.npmjs.org', 'registry.yarnpkg.com', 'pypi.org', 'files.pythonhosted.org', 'fonts.googleapis.com', 'fonts.gstatic.com'];

export interface ClaudeSettingsOptions {
    sandbox: boolean;
    extraDomains?: string[];
    /** The XNOR harness root the run belongs to; its .claude/settings.json then supplies the rules and the sandbox. */
    harnessRoot?: string | null;
}

export interface ClaudeSettings {
    json: Record<string, unknown>;
    /** Where the rules came from, for the run log. */
    source: string;
}

function harnessSettings(harnessRoot: string): Record<string, any> | null {
    const file = join(harnessRoot, '.claude', 'settings.json');
    if (!existsSync(file)) return null;
    try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
        return null;
    }
}

/** The JSON passed with --settings. It merges with the user's and the project's settings; deny and ask lists only grow. */
export function claudeSettings(opts: ClaudeSettingsOptions): ClaudeSettings {
    const harness = opts.harnessRoot ? harnessSettings(opts.harnessRoot) : null;
    if (harness) {
        const json: Record<string, unknown> = {};
        const perms = harness.permissions ?? {};
        json.permissions = {
            deny: Array.isArray(perms.deny) ? perms.deny : [],
            ask: Array.isArray(perms.ask) ? perms.ask : [],
            ...(perms.blockWritesOutsideWorkingDirectories ? { blockWritesOutsideWorkingDirectories: true } : {}),
        };
        if (opts.sandbox && harness.sandbox) json.sandbox = harness.sandbox;
        return { json, source: `${opts.harnessRoot}/.claude/settings.json` };
    }
    return { json: builtInSettings(opts), source: 'built-in rules' };
}

function builtInSettings(opts: ClaudeSettingsOptions): Record<string, unknown> {
    const settings: Record<string, unknown> = {
        permissions: { deny: DENY_RULES, ask: ASK_RULES, blockWritesOutsideWorkingDirectories: true },
    };
    if (opts.sandbox) {
        settings.sandbox = {
            enabled: true,
            failIfUnavailable: true,
            allowUnsandboxedCommands: false,
            autoAllowBashIfSandboxed: false,
            network: { allowLocalBinding: true, allowedDomains: [...SANDBOX_DOMAINS, ...(opts.extraDomains ?? [])] },
        };
    }
    return settings;
}

const SHELLS = /^(bash|sh|zsh|fish|pwsh|powershell|cmd|node|deno|bun|python3?|ruby|perl|php|npx|pnpx|bunx|env|sudo|eval|exec|xargs)$/;
const RUN_KINDS = ['setup', 'build', 'test', 'lint', 'format', 'typecheck', 'check'];

/** Allow rules for the commands a repo records in workspace.yaml toolchain.commands. `dev` is left out: it never ends. */
export function toolchainRules(repos: WorkspaceRepo[]): { rules: string[]; refused: string[] } {
    const rules = new Set<string>();
    const refused: string[] = [];
    for (const repo of repos) {
        for (const kind of RUN_KINDS) {
            const cmd = repo.commands[kind];
            if (!cmd) continue;
            if (/[`$;|&<>\n(),]/.test(cmd)) {
                refused.push(`${repo.name}.${kind} "${cmd}" has shell operators; allow it with --allow-tool`);
                continue;
            }
            const words = cmd.split(/\s+/);
            if (words.length === 1 && SHELLS.test(words[0])) {
                refused.push(`${repo.name}.${kind} "${cmd}" would allow a whole interpreter`);
                continue;
            }
            rules.add(`Bash(${cmd})`);
            rules.add(`Bash(${cmd} *)`);
        }
    }
    return { rules: [...rules], refused };
}
