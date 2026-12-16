import { CodexReplays, CodexReport } from "./codex-replays";
import type { Waiting } from "./playback-clock";

/** Resolve incoming edits in order while the editor plays the previous one.
 * Only distinct edits waiting behind the current replay affect its pace. */
export class ReplayQueue<T> {
    private preparing = Promise.resolve();
    private playing = Promise.resolve();
    private readonly pending = new CodexReplays<true>();
    private readonly completed = new CodexReplays<T>();
    private readonly backlog = { files: 0, steps: 0 };
    /** Live totals, read by the replay on every frame. */
    readonly waiting: Waiting = this.backlog;

    constructor(private readonly warn: (error: unknown) => void) {}

    prepare(task: () => Promise<void> | undefined) {
        this.preparing = this.preparing.then(task).catch(this.warn);
    }

    // Previews and cleanup share editor ordering but never count as edits.
    append(task: () => Promise<void>) {
        this.playing = this.playing.then(task).catch(this.warn);
        return this.playing;
    }

    known(doc: { version: number }, report?: CodexReport) {
        return !!report && (this.pending.match(doc, report) || this.completed.match(doc, report) !== undefined);
    }

    edit(doc: { version: number }, report: CodexReport | undefined, steps: number, show: (previous?: T) => Promise<T | undefined>) {
        const duplicate = this.known(doc, report);
        const release = report && !duplicate ? this.pending.record(doc, report, true) : undefined;
        if (duplicate) steps = 0;
        else this.backlog.files++;
        this.backlog.steps += steps;
        return this.append(async () => {
            if (!duplicate) this.backlog.files--;
            this.backlog.steps -= steps;
            try {
                // Still process a duplicate for its title, or as a fallback if
                // the first reveal was cancelled before it could be recorded.
                const previous = report && this.completed.match(doc, report);
                const result = await show(previous);
                if (report && result !== undefined) this.completed.record(doc, report, result);
            } finally {
                release?.();
            }
        });
    }
}
