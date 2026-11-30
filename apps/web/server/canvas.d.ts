// The slice of the Copilot canvas server this host uses; the canvas is plain JavaScript.
declare module '*/speckit-companion/server.mjs' {
    export interface SpecBoard {
        url: string;
        port: number;
        began(content: string): void;
        settle(at?: Date): void;
        output(chunk: string): void;
        agentStatus(running: string | null): void;
        close(): Promise<void>;
    }
    export interface SpecServerOptions {
        root: string;
        manual?: boolean;
        send?: (prompt: string) => Promise<boolean>;
        log?: (message: string) => void;
        agent?: { name: string };
        stop?: () => Promise<boolean>;
        reply?: (text: string) => Promise<boolean>;
        saveRoot?: (root: string, source?: unknown) => void;
        clearRoot?: () => void;
    }
    export function createSpecServer(options: SpecServerOptions): Promise<SpecBoard>;
}

declare module '*/speckit-companion/vendor/viewer-markdown.mjs' {
    export function renderMarkdown(markdown: string): string;
}
