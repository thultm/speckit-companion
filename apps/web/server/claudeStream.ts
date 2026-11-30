// Turns `claude -p --output-format stream-json --verbose` lines into a readable run log, and collects the tools it was denied.

export interface Denial {
    tool: string;
    detail: string;
}

interface ContentBlock {
    type?: string;
    text?: string;
    name?: string;
    input?: Record<string, unknown>;
    content?: unknown;
    is_error?: boolean;
}

const clip = (text: string, max = 160) => {
    const one = text.replace(/\s+/g, ' ').trim();
    return one.length > max ? `${one.slice(0, max - 1)}…` : one;
};

/** The one argument that says what a tool call does. */
function toolSummary(input: Record<string, unknown> = {}): string {
    const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? input.description ?? input.prompt;
    return typeof pick === 'string' ? clip(pick) : '';
}

function resultText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((c) => (typeof c?.text === 'string' ? c.text : '')).join(' ');
    return '';
}

/** The `--allowedTools` rule that would let a denied call through. */
export function ruleFor(denial: Denial): string {
    if (denial.tool === 'Bash' && denial.detail) return `Bash(${denial.detail.split(/\s+/)[0]} *)`;
    return denial.tool;
}

export class ClaudeStream {
    private buffer = '';
    readonly denials: Denial[] = [];
    /** The run's Claude session, so a reply can resume it. */
    sessionId: string | null = null;
    private readonly write: (text: string) => void;

    constructor(write: (text: string) => void) {
        this.write = write;
    }

    push(chunk: string): void {
        this.buffer += chunk;
        let newline: number;
        while ((newline = this.buffer.indexOf('\n')) >= 0) {
            this.line(this.buffer.slice(0, newline));
            this.buffer = this.buffer.slice(newline + 1);
        }
    }

    end(): void {
        if (this.buffer.trim()) this.line(this.buffer);
        this.buffer = '';
    }

    private line(raw: string): void {
        if (!raw.trim()) return;
        let event: Record<string, any>;
        try {
            event = JSON.parse(raw);
        } catch {
            this.write(`${raw}\n`);
            return;
        }
        if (typeof event.session_id === 'string') this.sessionId = event.session_id;
        switch (event.type) {
            case 'system':
                if (event.subtype === 'init') this.write(`· ${event.model ?? 'claude'} · permission mode ${event.permissionMode ?? 'default'}\n`);
                return;
            case 'assistant':
                for (const block of (event.message?.content ?? []) as ContentBlock[]) {
                    if (block.type === 'text' && block.text?.trim()) this.write(`${block.text.trim()}\n`);
                    else if (block.type === 'tool_use') this.write(`▸ ${block.name}${toolSummary(block.input) ? `  ${toolSummary(block.input)}` : ''}\n`);
                }
                return;
            case 'user':
                for (const block of (event.message?.content ?? []) as ContentBlock[]) {
                    if (block.type === 'tool_result' && block.is_error) this.write(`  ✗ ${clip(resultText(block.content), 300)}\n`);
                }
                return;
            case 'result': {
                for (const d of (event.permission_denials ?? []) as { tool_name?: string; tool_input?: Record<string, unknown> }[]) {
                    this.denials.push({ tool: d.tool_name ?? 'unknown', detail: toolSummary(d.tool_input) });
                }
                const secs = typeof event.duration_ms === 'number' ? `${Math.round(event.duration_ms / 1000)}s` : '';
                const cost = typeof event.total_cost_usd === 'number' ? `$${event.total_cost_usd.toFixed(2)}` : '';
                this.write(`· ${event.is_error ? 'failed' : 'done'}${event.subtype && event.subtype !== 'success' ? ` (${event.subtype})` : ''} · ${[secs, cost, event.num_turns ? `${event.num_turns} turns` : ''].filter(Boolean).join(' · ')}\n`);
                if (this.denials.length) {
                    this.write(`! ${this.denials.length} tool call${this.denials.length === 1 ? ' was' : 's were'} denied:\n`);
                    for (const d of this.denials) this.write(`    ${d.tool}${d.detail ? `  ${d.detail}` : ''}\n`);
                    const rules = [...new Set(this.denials.map(ruleFor))];
                    this.write(`  Allow them with ${rules.map((r) => `--allow-tool '${r}'`).join(' ')}, or start with --permission-mode auto.\n`);
                }
                return;
            }
        }
    }
}
