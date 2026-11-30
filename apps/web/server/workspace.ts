// Finds the projects the hub can open under one start folder: an XNOR harness (workspace.yaml) and its repos/<name>,
// every folder with a .specify/ (monorepo packages, sibling repos), and the git worktrees of each.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { parseYaml, type YamlValue } from './yaml.ts';

export type ProjectKind = 'harness' | 'repo' | 'speckit' | 'worktree';

export interface Project {
    /** Path relative to the start folder, POSIX style; "." for the start folder itself. */
    id: string;
    name: string;
    path: string;
    kind: ProjectKind;
    /** The project a worktree was made from. */
    parent?: string;
    branch?: string;
    /** Has a .specify/ folder: Spec Kit can run here. */
    speckit: boolean;
    /** Has an intent/ folder: XNOR change records live here. */
    changes: boolean;
    /** Name of the workspace.yaml repo this project is, or is a worktree of. */
    repo?: string;
}

export interface WorkspaceRepo {
    name: string;
    commands: Record<string, string>;
}

export interface Workspace {
    root: string;
    /** Set when the start folder is an XNOR harness. */
    harness: { project: string | null; repos: WorkspaceRepo[]; error?: string } | null;
    projects: Project[];
}

const SKIP = new Set(['node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', 'vendor', 'target', '.next', '.turbo', 'coverage', '__pycache__']);
const SCAN_DEPTH = 3;
const SCAN_LIMIT = 4000;

const posix = (p: string) => p.split(sep).join('/') || '.';
const isDir = (p: string) => {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
};

function asMap(v: YamlValue | undefined): Record<string, YamlValue> {
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
}

export function readHarness(root: string): Workspace['harness'] {
    const file = join(root, 'workspace.yaml');
    if (!existsSync(file)) return null;
    try {
        const doc = asMap(parseYaml(readFileSync(file, 'utf8')));
        const repos: WorkspaceRepo[] = [];
        for (const entry of Array.isArray(doc.repos) ? doc.repos : []) {
            const repo = asMap(entry);
            if (typeof repo.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(repo.name)) continue;
            const commands: Record<string, string> = {};
            for (const [k, v] of Object.entries(asMap(asMap(repo.toolchain).commands))) if (typeof v === 'string' && v.trim()) commands[k] = v.trim();
            if (typeof repo.test_command === 'string' && !commands.test) commands.test = repo.test_command;
            repos.push({ name: repo.name, commands });
        }
        return { project: typeof doc.project === 'string' ? doc.project : null, repos };
    } catch (err) {
        return { project: null, repos: [], error: `workspace.yaml: ${(err as Error).message}` };
    }
}

/** Every folder under root (to a few levels) that holds a .specify/ folder. */
function scanSpeckit(root: string): string[] {
    const found: string[] = [];
    let seen = 0;
    const walk = (dir: string, depth: number) => {
        if (seen++ > SCAN_LIMIT) return;
        if (isDir(join(dir, '.specify'))) found.push(dir);
        if (depth >= SCAN_DEPTH) return;
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        for (const e of entries) {
            if (!e.isDirectory() || SKIP.has(e.name) || e.name.startsWith('.')) continue;
            walk(join(dir, e.name), depth + 1);
        }
    };
    walk(root, 0);
    return found;
}

export interface GitWorktree {
    path: string;
    branch?: string;
}

/** The linked worktrees of the repository at dir (not the main one). */
export function listWorktrees(dir: string, run = execFileSync): GitWorktree[] {
    let out: string;
    try {
        out = run('git', ['-C', dir, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) as unknown as string;
    } catch {
        return [];
    }
    const trees: GitWorktree[] = [];
    for (const block of out.split(/\n\n+/)) {
        const path = /^worktree (.+)$/m.exec(block)?.[1];
        if (!path) continue;
        const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
        trees.push({ path, branch });
    }
    return trees.slice(1).filter((t) => existsSync(t.path));
}

export function currentBranch(dir: string, run = execFileSync): string | undefined {
    try {
        const b = (run('git', ['-C', dir, 'branch', '--show-current'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }) as unknown as string).trim();
        return b || undefined;
    } catch {
        return undefined;
    }
}

export function discover(start: string, run = execFileSync): Workspace {
    const root = realpathSync(start);
    const harness = readHarness(root);
    const projects = new Map<string, Project>();
    const canonical = (p: string) => {
        try {
            return realpathSync(p);
        } catch {
            return p;
        }
    };
    const add = (path: string, kind: ProjectKind, extra: Partial<Project> = {}) => {
        const abs = canonical(path);
        if (projects.has(abs)) return projects.get(abs)!;
        const rel = relative(root, abs);
        const p: Project = {
            id: rel.startsWith('..') ? abs : posix(rel),
            name: extra.name ?? (rel ? rel.split(sep).slice(-2).join('/') : basename(root)),
            path: abs,
            kind,
            speckit: isDir(join(abs, '.specify')),
            changes: isDir(join(abs, 'intent')),
            branch: currentBranch(abs, run),
            ...extra,
        };
        projects.set(abs, p);
        return p;
    };

    if (harness) add(root, 'harness', { name: harness.project ?? basename(root) });
    for (const repo of harness?.repos ?? []) {
        const dir = join(root, 'repos', repo.name);
        if (isDir(dir)) add(dir, 'repo', { name: repo.name, repo: repo.name });
    }
    for (const dir of scanSpeckit(root)) add(dir, dir === root ? 'speckit' : 'speckit');

    for (const p of [...projects.values()]) {
        if (p.kind === 'worktree') continue;
        for (const tree of listWorktrees(p.path, run)) {
            add(tree.path, 'worktree', { parent: p.id, branch: tree.branch, repo: p.repo, name: `${p.name} · ${tree.branch ?? basename(tree.path)}` });
        }
    }
    return { root, harness, projects: [...projects.values()] };
}

/** The repos whose toolchain commands a run in this project may use: its own, or every repo when it is the harness or a harness worktree. */
export function reposFor(project: Project, ws: Workspace): WorkspaceRepo[] {
    const repos = ws.harness?.repos ?? [];
    if (project.repo) return repos.filter((r) => r.name === project.repo);
    const isHarness = project.kind === 'harness' || (project.kind === 'worktree' && ws.projects.find((p) => p.id === project.parent)?.kind === 'harness');
    return isHarness ? repos : [];
}
