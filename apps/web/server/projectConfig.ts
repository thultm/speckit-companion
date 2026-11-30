// A project's own `.speckit-web.json`: the extra tool rules its runs may use, e.g. { "allowTools": ["Bash(npm test)"] }.
// The file comes with the repository, so it can only add narrow rules: a bare tool name or an all-wildcard rule is refused.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PROJECT_CONFIG = '.speckit-web.json';
const RULE = /^[A-Za-z][A-Za-z0-9_]*\((.+)\)$/;
const MAX_RULES = 50;

export interface ProjectRules {
    allowTools: string[];
    /** Why each refused entry was refused, for the run log. */
    refused: string[];
}

/** Rules that grant a whole tool, such as `Bash`, `Bash(*)` or `Bash(* *)`. */
function tooBroad(rule: string): boolean {
    const match = RULE.exec(rule);
    if (!match) return true;
    return /^[\s*:]*$/.test(match[1]);
}

export function readProjectRules(root: string): ProjectRules {
    let raw: string;
    try {
        raw = readFileSync(join(root, PROJECT_CONFIG), 'utf8');
    } catch {
        return { allowTools: [], refused: [] };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (err) {
        return { allowTools: [], refused: [`${PROJECT_CONFIG} is not valid JSON: ${(err as Error).message}`] };
    }
    const list = (parsed as { allowTools?: unknown })?.allowTools;
    if (list === undefined) return { allowTools: [], refused: [] };
    if (!Array.isArray(list)) return { allowTools: [], refused: [`${PROJECT_CONFIG}: "allowTools" must be a list of rules`] };
    const allowTools: string[] = [];
    const refused: string[] = [];
    for (const entry of list.slice(0, MAX_RULES)) {
        if (typeof entry !== 'string') refused.push(`${JSON.stringify(entry)} is not a string`);
        else if (/[,\n]/.test(entry)) refused.push(`${entry} contains a comma or newline`);
        else if (tooBroad(entry.trim())) refused.push(`${entry} is too broad: name a command, such as Bash(npm test)`);
        else allowTools.push(entry.trim());
    }
    if (list.length > MAX_RULES) refused.push(`only the first ${MAX_RULES} rules are read`);
    return { allowTools, refused };
}
