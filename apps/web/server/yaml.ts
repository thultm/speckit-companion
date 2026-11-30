// Reads the small YAML subset XNOR harness files keep to: block maps and lists, lists of maps, flow lists and maps,
// quoted or bare scalars and comments, with no anchors. Anything outside it throws, so a bad file is reported, not guessed.

export type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
    indent: number;
    text: string;
    no: number;
}

function stripComment(raw: string): string {
    let quote: string | null = null;
    for (let i = 0; i < raw.length; i++) {
        const c = raw[i];
        if (quote) {
            if (c === quote) quote = null;
        } else if (c === '"' || c === "'") {
            quote = c;
        } else if (c === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
            return raw.slice(0, i);
        }
    }
    return raw;
}

function splitFlow(body: string, no: number): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let start = 0;
    for (let i = 0; i < body.length; i++) {
        const c = body[i];
        if (quote) {
            if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '[' || c === '{') depth++;
        else if (c === ']' || c === '}') depth--;
        else if (c === ',' && depth === 0) {
            parts.push(body.slice(start, i));
            start = i + 1;
        }
    }
    if (quote || depth !== 0) throw new Error(`line ${no}: unbalanced flow value`);
    const last = body.slice(start);
    if (last.trim() || parts.length) parts.push(last);
    return parts.map((p) => p.trim()).filter((p, i, all) => p !== '' || i < all.length - 1);
}

function splitKey(text: string): [string, string] | null {
    const quoted = /^("([^"]*)"|'([^']*)')\s*:(\s|$)/.exec(text);
    if (quoted) return [quoted[2] ?? quoted[3], text.slice(quoted[0].length).trim()];
    const bare = /^([^\s"'{}[\],:#][^:#]*?)\s*:(\s|$)/.exec(text);
    if (bare) return [bare[1].trim(), text.slice(bare[0].length).trim()];
    return null;
}

export function parseScalar(text: string, no = 0): YamlValue {
    const t = text.trim();
    if (t === '' || t === '~' || t === 'null') return null;
    if (t.startsWith('"')) {
        if (!t.endsWith('"') || t.length < 2) throw new Error(`line ${no}: unterminated string`);
        return JSON.parse(t);
    }
    if (t.startsWith("'")) {
        if (!t.endsWith("'") || t.length < 2) throw new Error(`line ${no}: unterminated string`);
        return t.slice(1, -1).replace(/''/g, "'");
    }
    if (t.startsWith('[')) {
        if (!t.endsWith(']')) throw new Error(`line ${no}: unterminated flow list`);
        return splitFlow(t.slice(1, -1), no).map((p) => parseScalar(p, no));
    }
    if (t.startsWith('{')) {
        if (!t.endsWith('}')) throw new Error(`line ${no}: unterminated flow map`);
        const out: Record<string, YamlValue> = {};
        for (const part of splitFlow(t.slice(1, -1), no)) {
            const kv = splitKey(part);
            if (!kv) throw new Error(`line ${no}: expected key: value in flow map`);
            out[kv[0]] = parseScalar(kv[1], no);
        }
        return out;
    }
    if (/^[&*!|>]/.test(t)) throw new Error(`line ${no}: anchors, tags and block scalars are not supported`);
    if (t === 'true') return true;
    if (t === 'false') return false;
    if (/^-?\d+$/.test(t)) return Number(t);
    return t;
}

export function parseYaml(source: string): YamlValue {
    const lines: Line[] = [];
    source.split(/\r?\n/).forEach((raw, i) => {
        if (raw.includes('\t')) throw new Error(`line ${i + 1}: tabs are not allowed`);
        const text = stripComment(raw).trimEnd();
        if (!text.trim()) return;
        lines.push({ indent: text.length - text.trimStart().length, text: text.trim(), no: i + 1 });
    });
    if (!lines.length) return null;
    let pos = 0;

    const isItem = (l: Line) => l.text === '-' || l.text.startsWith('- ');

    function block(indent: number): YamlValue {
        const first = lines[pos];
        return isItem(first) ? list(indent) : map(indent);
    }

    function valueAfter(rest: string, line: Line, indent: number): YamlValue {
        if (rest !== '') return parseScalar(rest, line.no);
        const next = lines[pos];
        if (next && (next.indent > indent || (next.indent === indent && isItem(next)))) return block(next.indent);
        return null;
    }

    function map(indent: number, seed?: { line: Line; text: string }): Record<string, YamlValue> {
        const out: Record<string, YamlValue> = {};
        const take = (line: Line, text: string) => {
            const kv = splitKey(text);
            if (!kv) throw new Error(`line ${line.no}: expected "key: value"`);
            if (Object.hasOwn(out, kv[0])) throw new Error(`line ${line.no}: duplicate key "${kv[0]}"`);
            out[kv[0]] = valueAfter(kv[1], line, indent);
        };
        if (seed) take(seed.line, seed.text);
        while (pos < lines.length && lines[pos].indent === indent && !isItem(lines[pos])) {
            const line = lines[pos++];
            take(line, line.text);
        }
        if (pos < lines.length && lines[pos].indent > indent) throw new Error(`line ${lines[pos].no}: unexpected indentation`);
        return out;
    }

    function list(indent: number): YamlValue[] {
        const out: YamlValue[] = [];
        while (pos < lines.length && lines[pos].indent === indent && isItem(lines[pos])) {
            const line = lines[pos++];
            const rest = line.text === '-' ? '' : line.text.slice(2).trim();
            if (rest === '') {
                const next = lines[pos];
                out.push(next && next.indent > indent ? block(next.indent) : null);
            } else if (splitKey(rest) && !/^["'[{]/.test(rest)) {
                out.push(map(indent + 2 + (line.text.slice(1).length - line.text.slice(1).trimStart().length) - 1, { line, text: rest }));
            } else {
                out.push(parseScalar(rest, line.no));
            }
        }
        return out;
    }

    const root = block(lines[0].indent);
    if (pos < lines.length) throw new Error(`line ${lines[pos].no}: unexpected indentation`);
    return root;
}
