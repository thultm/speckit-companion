// Plays the part the Copilot chat plays for the canvas: takes the board's prompts one at a time, runs each through an AI CLI
// (no shell, the prompt is one argv entry), and reports the turn's start and end so the board can time and record the step.
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ClaudeStream } from './claudeStream.ts';

export type ProviderId = 'claude' | 'codex' | 'gemini';

export const CLAUDE_PERMISSION_MODES = ['acceptEdits', 'auto', 'dontAsk', 'plan', 'bypassPermissions'] as const;
export type ClaudePermissionMode = (typeof CLAUDE_PERMISSION_MODES)[number];

export interface RunSettings {
    permissionMode: ClaudePermissionMode;
    allowTools: string[];
    /** Load only the project's Claude settings, so the user's own defaults (such as `defaultMode: auto`) cannot widen what a run may do. */
    strict?: boolean;
    /** Also load the user's own and claude.ai MCP servers; by default a run gets only the project's `.mcp.json`. */
    userMcp?: boolean;
}

/** What the host adds to one run, worked out from the folder it runs in. */
export interface RunExtras {
    allowTools: string[];
    /** Lines for the run log: where rules came from, what was refused. */
    notes: string[];
    /** JSON for --settings: deny and ask rules, the sandbox. */
    settingsJson?: Record<string, unknown>;
    env?: Record<string, string>;
}

/** The project's MCP servers only: `--strict-mcp-config` drops the user's and claude.ai's, `--mcp-config` adds `.mcp.json` back. */
export function mcpArgs(cwd: string, settings: RunSettings): string[] {
    if (settings.userMcp) return [];
    const projectMcp = join(cwd, '.mcp.json');
    return ['--strict-mcp-config', ...(existsSync(projectMcp) ? ['--mcp-config', projectMcp] : [])];
}

interface Formatter {
    push(chunk: string): void;
    end(): void;
    sessionId?: string | null;
}

interface ArgvInput {
    prompt: string;
    settings: RunSettings;
    cwd: string;
    settingsJson?: Record<string, unknown>;
    resume?: string;
}

interface Provider {
    label: string;
    bin: string;
    argv(input: ArgvInput): string[];
    /** Turns the CLI's raw stdout into run-log text; raw output passes through when absent. */
    formatter?(write: (text: string) => void): Formatter;
    /** Can continue an earlier run's session with a reply. */
    resumable?: boolean;
}

export const PROVIDERS: Record<ProviderId, Provider> = {
    claude: {
        label: 'Claude Code',
        bin: 'claude',
        resumable: true,
        argv: ({ prompt, settings: s, cwd, settingsJson, resume }) => [
            '-p', prompt,
            ...(resume ? ['--resume', resume] : []),
            '--output-format', 'stream-json', '--verbose',
            '--permission-mode', s.permissionMode,
            ...(s.allowTools.length ? ['--allowedTools', s.allowTools.join(',')] : []),
            ...(settingsJson ? ['--settings', JSON.stringify(settingsJson)] : []),
            ...(s.strict ? ['--setting-sources', 'project,local'] : []),
            ...mcpArgs(cwd, s),
        ],
        formatter: (write) => new ClaudeStream(write),
    },
    codex: { label: 'Codex CLI', bin: 'codex', argv: ({ prompt }) => ['exec', prompt] },
    gemini: { label: 'Gemini CLI', bin: 'gemini', argv: ({ prompt }) => ['-p', prompt] },
};

/**
 * What a SpecKit step runs in the shell beyond file edits: the spec-kit scripts, the Companion context writer and local git.
 * Pushing and publishing are refused by the deny and ask rules in permissions.ts, whatever this list says.
 */
export function speckitAllowList(checkoutWriter: string | null): string[] {
    const rules = [
        'Bash(.specify/scripts/*)',
        'Bash(bash .specify/scripts/*)',
        'Bash(sh .specify/scripts/*)',
        'Bash(pwsh .specify/scripts/*)',
        'Bash(python3 .specify/*)',
        'Bash(git status*)', 'Bash(git diff*)', 'Bash(git log*)', 'Bash(git rev-parse*)', 'Bash(git branch*)',
        'Bash(git checkout *)', 'Bash(git switch *)', 'Bash(git fetch*)', 'Bash(git add *)', 'Bash(git commit *)',
    ];
    if (checkoutWriter) rules.push(`Bash(python3 ${checkoutWriter} *)`);
    return rules;
}

export function isProvider(value: unknown): value is ProviderId {
    return typeof value === 'string' && Object.hasOwn(PROVIDERS, value);
}

export interface TurnHooks {
    began(prompt: string): void;
    settle(): void;
    output(chunk: string): void;
    agentStatus(running: string | null): void;
}

export type Spawner = (bin: string, argv: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }) => ChildProcess;

const defaultSpawner: Spawner = (bin, argv, opts) => spawn(bin, argv, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });

export interface RunnerOptions {
    provider: ProviderId;
    settings: RunSettings;
    /** The folder runs happen in; read at each run so a folder switch takes effect. */
    cwd(): string;
    hooks(): TurnHooks | null;
    /** Rules, settings and env for one run in this folder. */
    extras?(cwd: string): RunExtras;
    /** Also gets every line of the run log, e.g. the server's terminal or the hub. */
    echo?(text: string): void;
    /** Told when the runner starts or stops running something. */
    onStatus?(running: string | null): void;
    spawner?: Spawner;
}

/** The prompt's first line, short enough for a status line. */
export const runLabel = (prompt: string) => {
    const first = prompt.split('\n')[0].trim();
    return first.length > 80 ? `${first.slice(0, 79)}…` : first;
};

interface Job {
    prompt: string;
    resume?: string;
}

export class Runner {
    private readonly queue: Job[] = [];
    private current: ChildProcess | null = null;
    private stopping = false;
    private lastSession: string | null = null;
    private readonly opts: RunnerOptions;

    constructor(opts: RunnerOptions) {
        this.opts = opts;
    }

    get busy(): boolean {
        return this.current !== null;
    }

    /** Whether there is an earlier session a reply would continue. */
    get canReply(): boolean {
        return Boolean(PROVIDERS[this.opts.provider].resumable && this.lastSession);
    }

    /** The board's `send`: queue the prompt behind any run in progress. */
    send(prompt: string): boolean {
        this.enqueue({ prompt });
        return true;
    }

    /** Continues the last run's session with the person's answer, for a run that stopped on a question. */
    reply(text: string): boolean {
        if (!text.trim() || !this.canReply) return false;
        this.enqueue({ prompt: text.trim(), resume: this.lastSession! });
        return true;
    }

    private enqueue(job: Job): void {
        this.queue.push(job);
        if (!this.current) this.next();
        else this.log(`[queued] ${runLabel(job.prompt)}\n`);
    }

    private log(text: string): void {
        this.opts.hooks()?.output(text);
        this.opts.echo?.(text);
    }

    private next(): void {
        const job = this.queue.shift();
        if (!job) return;
        const provider = PROVIDERS[this.opts.provider];
        const label = job.resume ? `reply: ${runLabel(job.prompt)}` : runLabel(job.prompt);
        this.log(`\n━━ ${provider.label} · ${label}\n`);
        const cwd = this.opts.cwd();
        const extras = this.opts.extras?.(cwd) ?? { allowTools: [], notes: [] };
        for (const note of extras.notes) this.log(`${note}\n`);
        const settings = { ...this.opts.settings, allowTools: [...new Set([...this.opts.settings.allowTools, ...extras.allowTools])] };
        const argv = provider.argv({ prompt: job.prompt, settings, cwd, settingsJson: extras.settingsJson, resume: job.resume });
        const env = extras.env ? { ...process.env, ...extras.env } : undefined;
        const child = (this.opts.spawner ?? defaultSpawner)(provider.bin, argv, env ? { cwd, env } : { cwd });
        this.current = child;
        this.stopping = false;
        const hooks = this.opts.hooks();
        hooks?.agentStatus(label);
        this.opts.onStatus?.(label);
        hooks?.began(job.prompt);
        const formatter = provider.formatter?.((text) => this.log(text));
        child.stdout?.on('data', (buf: Buffer) => (formatter ? formatter.push(buf.toString('utf8')) : this.log(buf.toString('utf8'))));
        child.stderr?.on('data', (buf: Buffer) => this.log(buf.toString('utf8')));
        let done = false;
        const finish = (note: string) => {
            if (done) return;
            done = true;
            formatter?.end();
            if (formatter?.sessionId) this.lastSession = formatter.sessionId;
            this.log(`━━ ${note}${this.canReply ? ' · reply to continue this session' : ''}\n`);
            this.current = null;
            const after = this.opts.hooks();
            after?.agentStatus(null);
            this.opts.onStatus?.(null);
            after?.settle();
            this.next();
        };
        child.on('error', (err) => finish(`${provider.bin} failed: ${err.message}${(err as NodeJS.ErrnoException).code === 'ENOENT' ? ` (is ${provider.bin} installed and on PATH?)` : ''}`));
        child.on('close', (code, signal) => finish(this.stopping ? 'stopped' : signal ? `ended by ${signal}` : `exited ${code}`));
    }

    /** Stops the run in progress and drops the queue. */
    stop(): boolean {
        const dropped = this.queue.length;
        this.queue.length = 0;
        if (dropped) this.log(`[dropped ${dropped} queued run${dropped === 1 ? '' : 's'}]\n`);
        if (!this.current) return dropped > 0;
        this.stopping = true;
        return this.current.kill('SIGTERM');
    }
}
