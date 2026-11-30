// XNOR change records: intent/<change>/ holds intent.md, spec.md (lanes M and L), plan.md and handoffs/.
// The hub lists them, renders their documents and runs the change-workflow skill that moves one forward.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface ChangeRecord {
    name: string;
    /** Document names without .md, the record's own first: intent, spec, plan, then the rest A to Z, then handoffs/<name>. */
    docs: string[];
    updatedAt: string;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const ORDER = ['intent', 'spec', 'plan'];

/** What the hub's buttons run. checking-in and closing-a-unit are user-invoked skills, which a prompt that names them is. */
export const CHANGE_ACTIONS = {
    spec: { skill: 'writing-a-spec', label: 'Write spec' },
    review: { skill: 'reviewing-a-spec', label: 'Review spec' },
    plan: { skill: 'planning-a-change', label: 'Plan' },
    checkin: { skill: 'checking-in', label: 'Check in' },
    close: { skill: 'closing-a-unit', label: 'Close unit' },
} as const;
export type ChangeAction = keyof typeof CHANGE_ACTIONS;

export const isChangeAction = (value: unknown): value is ChangeAction => typeof value === 'string' && Object.hasOwn(CHANGE_ACTIONS, value);

export function changePrompt(action: ChangeAction, change: string): string {
    if (!NAME.test(change)) throw new Error('Not a change name.');
    return `/change-workflow:${CHANGE_ACTIONS[action].skill} ${change}`;
}

/** A new request goes to choosing-a-workflow, which picks the lane and starts capturing-intent. */
export function requestPrompt(text: string): string {
    const request = text.trim();
    if (!request) throw new Error('Describe the request first.');
    if (request.length > 4000) throw new Error('Keep the request under 4000 characters.');
    return `/change-workflow:choosing-a-workflow ${request}`;
}

const mdNames = (dir: string) => {
    try {
        return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name.slice(0, -3)).filter((n) => NAME.test(n));
    } catch {
        return [];
    }
};

export function listChanges(projectPath: string): ChangeRecord[] {
    const base = join(projectPath, 'intent');
    let entries;
    try {
        entries = readdirSync(base, { withFileTypes: true });
    } catch {
        return [];
    }
    const records: ChangeRecord[] = [];
    for (const e of entries) {
        if (!e.isDirectory() || !NAME.test(e.name)) continue;
        const dir = join(base, e.name);
        const own = mdNames(dir).sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
        const handoffs = mdNames(join(dir, 'handoffs')).sort().reverse().map((n) => `handoffs/${n}`);
        if (!own.length && !handoffs.length) continue;
        records.push({ name: e.name, docs: [...own, ...handoffs], updatedAt: statSync(dir).mtime.toISOString() });
    }
    return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** One document's Markdown, only by a name listChanges returned. */
export function readChangeDoc(projectPath: string, change: string, doc: string): string {
    const record = listChanges(projectPath).find((r) => r.name === change);
    if (!record || !record.docs.includes(doc)) throw Object.assign(new Error('No such document.'), { status: 404 });
    return readFileSync(join(projectPath, 'intent', change, `${doc}.md`), 'utf8');
}
