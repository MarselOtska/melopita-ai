export type Reply = { started: true } | { queued: number } | { output: string } | { exit: number } | { error: string };
export type Send = (message: Reply) => Promise<void>;

/** One terminal tab. `run` claims the tab before its first await. */
export interface Slot {
    readonly idle: boolean;
    run(command: string, reply: Send, session?: string): Promise<void>;
    endSession(session: string): void;
    dispose(): void;
}

type Job = { command: string; reply: Send; session?: string; ended?: boolean };
const MAX_QUEUED = 32;

/**
 * The terminal tabs of one agent. A command takes the first idle tab, so
 * commands run one after another share the first tab with its directory and
 * variables. Commands beyond `limit()` running tabs wait in arrival order.
 */
export class TerminalPool {
    private readonly slots: Slot[] = [];
    private readonly waiting: Job[] = [];
    private disposed = false;

    /** `create` receives the tab index and a callback for when the user frees a tab. */
    constructor(private readonly create: (index: number, wake: () => void) => Slot, private readonly limit: () => number) {}

    async run(command: string, reply: Send, session?: string) {
        if (this.disposed) { await reply({ error: "Agent terminal closed" }); return; }
        const slot = this.waiting.length ? undefined : this.take();
        if (slot) return this.start(slot, { command, reply, session });
        if (this.waiting.length >= MAX_QUEUED) { await reply({ error: "Too many queued terminal commands" }); return; }
        this.waiting.push({ command, reply, session });
        await reply({ queued: this.waiting.length });
    }

    endSession(session: string) {
        for (const job of this.waiting) if (job.session === session) job.ended = true;
        for (const slot of this.slots) slot.endSession(session);
    }

    private take(): Slot | undefined {
        const limit = Math.max(1, Math.floor(this.limit()) || 1);
        // A lowered limit lets running commands finish and starts no new ones beyond it.
        if (this.slots.filter(slot => !slot.idle).length >= limit) return;
        const idle = this.slots.find(slot => slot.idle);
        if (idle) return idle;
        const slot = this.create(this.slots.length, () => this.next());
        this.slots.push(slot);
        return slot;
    }

    private async start(slot: Slot, job: Job) {
        try {
            const running = slot.run(job.command, job.reply, job.session);
            if (job.ended && job.session) slot.endSession(job.session);
            await running;
        }
        finally { this.next(); }
    }

    private next() {
        while (this.waiting.length && !this.disposed) {
            const slot = this.take();
            if (!slot) return;
            void this.start(slot, this.waiting.shift()!);
        }
    }

    dispose() {
        this.disposed = true;
        for (const job of this.waiting.splice(0)) void job.reply({ error: "Agent terminal closed" }).catch(() => undefined);
        this.slots.forEach(slot => slot.dispose());
    }
}
