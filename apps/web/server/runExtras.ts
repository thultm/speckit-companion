// What one Claude run gets on top of the host's flags, worked out from the folder it runs in: the deny and ask rules
// (the harness's when the folder sits in an XNOR harness), the sandbox, the workspace.yaml toolchain commands, and the
// project's own .speckit-web.json rules.
import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { claudeSettings, toolchainRules } from './permissions.ts';
import { PROJECT_CONFIG, readProjectRules } from './projectConfig.ts';
import type { RunExtras } from './runner.ts';
import { readHarness, type WorkspaceRepo } from './workspace.ts';

/** The nearest folder at or above dir holding a workspace.yaml. */
export function findHarnessRoot(dir: string): string | null {
    for (let at = dir; ; at = dirname(at)) {
        if (existsSync(join(at, 'workspace.yaml'))) return at;
        if (dirname(at) === at) return null;
    }
}

/** The repos a run in dir may use the toolchain of: the one under repos/<name> it sits in, or every repo at the harness level. */
export function reposAt(dir: string, harnessRoot: string, repos: WorkspaceRepo[]): WorkspaceRepo[] {
    const parts = relative(harnessRoot, dir).split(sep).filter(Boolean);
    if (parts[0] === 'repos' && parts[1]) return repos.filter((r) => r.name === parts[1]);
    return repos;
}

export interface ExtrasOptions {
    sandbox: boolean;
    extraDomains?: string[];
}

export function runExtras(cwd: string, opts: ExtrasOptions): RunExtras {
    const notes: string[] = [];
    const allowTools: string[] = [];
    const harnessRoot = findHarnessRoot(cwd);
    const settings = claudeSettings({ sandbox: opts.sandbox, extraDomains: opts.extraDomains, harnessRoot });
    notes.push(`· deny and ask rules: ${settings.source}${opts.sandbox ? (settings.json.sandbox ? ' · sandbox on' : ' · sandbox requested, but the harness defines none') : ''}`);

    if (harnessRoot) {
        const harness = readHarness(harnessRoot);
        if (harness?.error) notes.push(`! ${harness.error}`);
        const tool = toolchainRules(reposAt(cwd, harnessRoot, harness?.repos ?? []));
        if (tool.rules.length) {
            allowTools.push(...tool.rules);
            notes.push(`· workspace.yaml allows ${tool.rules.filter((r) => !r.endsWith(' *)')).join(', ')}`);
        }
        for (const why of tool.refused) notes.push(`! ${why}`);
    }

    const project = readProjectRules(cwd);
    if (project.allowTools.length) {
        allowTools.push(...project.allowTools);
        notes.push(`· project allows ${project.allowTools.join(', ')}`);
    }
    for (const why of project.refused) notes.push(`! ${PROJECT_CONFIG}: ${why}`);
    return { allowTools, notes, settingsJson: settings.json };
}
