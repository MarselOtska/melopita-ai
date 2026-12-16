import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** What one change group did to the project structure. */
export interface StructureChange {
    /** Snapshot taken before the group's first edit. */
    before?: string;
    /** Snapshot taken after the group's latest edit. */
    after?: string;
    summary?: string;
    lines?: string[];
    /** Another group changed files in the same interval: its changes may be included. */
    parallel?: boolean;
    error?: string;
}

/** Takes and compares structure snapshots, identified by the hash of their contents. */
export interface MapRunner {
    snapshot(): Promise<string>;
    diff(before: string, after: string): Promise<{ summary: string; lines: string[] }>;
}

type Timers = {
    set(callback: () => void, ms: number): unknown;
    clear(handle: unknown): void;
};
const realTimers: Timers = { set: (callback, ms) => setTimeout(callback, ms), clear: handle => clearTimeout(handle as NodeJS.Timeout) };

/**
 * Snapshots the structure of one workspace folder around agent edits.
 *
 * A group's "before" is the latest snapshot when its first edit arrives (the
 * hook fires after the write, so the snapshot taken then would already contain
 * it). Its "after" is taken once edits have been quiet for `quietMs`. Snapshots
 * run one at a time, in the extension: nothing reaches the agent.
 */
export class StructureTracker {
    private latest?: Promise<string | undefined>;
    private readonly pending = new Map<string, Promise<string | undefined>>();
    private readonly parallel = new Set<string>();
    private timer: unknown;
    private chain: Promise<void> = Promise.resolve();
    private disabled = false;
    private disposed = false;
    latestId?: string;
    /** Called after every snapshot, with its id. */
    onSnapshot?: (id: string) => void;

    constructor(
        private readonly runner: MapRunner,
        private readonly onChange: (group: string, change: StructureChange) => void,
        private readonly log: (message: string) => void,
        private readonly quietMs = 2000,
        private readonly timers: Timers = realTimers
    ) {}

    /** Takes the snapshot the first group will be compared with. */
    start() {
        this.latest = this.take();
        return this.latest;
    }

    /** An agent edit was recorded in `group`; `before` is the group's existing baseline, if any. */
    edit(group: string, before?: string) {
        if (this.disabled || this.disposed) return;
        if (!this.pending.has(group)) {
            this.pending.set(group, before ? Promise.resolve(before) : (this.latest ?? this.start()));
        }
        if (this.pending.size > 1) this.pending.forEach((_, id) => this.parallel.add(id));
        this.arm();
    }

    /** The user saved a file: refresh the baseline unless a group is waiting for its snapshot. */
    userSave() {
        if (this.disabled || this.disposed || this.pending.size) return;
        this.arm();
    }

    /** Snapshots now instead of waiting for the quiet period. */
    flush() {
        this.timers.clear(this.timer);
        this.timer = undefined;
        const groups = new Map(this.pending);
        const parallel = new Set(this.parallel);
        this.pending.clear();
        this.parallel.clear();
        const after = this.take();
        this.latest = after;
        const done = this.chain.then(async () => {
            const id = await after;
            for (const [group, before] of groups) {
                const base = await before;
                const shared = parallel.has(group) || undefined;
                if (this.disposed) return;
                if (!base || !id) {
                    this.onChange(group, { before: base, after: id, parallel: shared, error: "The structure could not be read." });
                } else if (base === id) {
                    this.onChange(group, { before: base, after: id, summary: "no structural change", lines: [], parallel: shared });
                } else {
                    try {
                        const { summary, lines } = await this.runner.diff(base, id);
                        if (!this.disposed) this.onChange(group, { before: base, after: id, summary, lines, parallel: shared });
                    } catch (error) {
                        this.log("melopita map diff: " + String(error));
                    }
                }
            }
        });
        this.chain = done.catch(() => undefined);
        return done;
    }

    dispose() {
        this.disposed = true;
        this.timers.clear(this.timer);
    }

    private arm() {
        this.timers.clear(this.timer);
        this.timer = this.timers.set(() => { this.timer = undefined; void this.flush(); }, this.quietMs);
    }

    /** Queues one snapshot after the ones already running. */
    private take(): Promise<string | undefined> {
        const result = this.chain.then(async () => {
            if (this.disabled || this.disposed) return undefined;
            try {
                const id = await this.runner.snapshot();
                this.latestId = id;
                this.onSnapshot?.(id);
                return id;
            } catch (error) {
                // An melopita build without `map`, or a folder it cannot read: stop trying.
                this.disabled = true;
                this.log("Structure snapshots disabled: " + String(error));
                return undefined;
            }
        });
        this.chain = result.then(() => undefined);
        return result;
    }
}

/** Runs `melopita map` for `root` and keeps snapshots in `dir`, named by content hash. */
export function melopitaRunner(exe: string, root: string, dir: string, timeoutMs = 60_000): MapRunner {
    const options = { windowsHide: true, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" as const };
    const file = (id: string) => path.join(dir, id + ".json");
    return {
        async snapshot() {
            await mkdir(dir, { recursive: true });
            const temporary = path.join(dir, `.${process.pid}-${Date.now()}.tmp`);
            try {
                await execute(exe, ["map", root, "--out", temporary], options);
                const id = createHash("sha256").update(await readFile(temporary)).digest("hex").slice(0, 32);
                await rename(temporary, file(id));
                return id;
            } finally {
                await rm(temporary, { force: true });
            }
        },
        async diff(before, after) {
            const { stdout } = await execute(exe, ["map", "diff", file(before), file(after), "--format", "text"], options);
            return parseDiff(stdout);
        }
    };
}

export function parseDiff(text: string) {
    const lines = text.split(/\r?\n/).filter(Boolean);
    const summaryLine = lines.findIndex(line => line.startsWith("Summary: "));
    const summary = summaryLine >= 0 ? lines[summaryLine].slice("Summary: ".length) : "";
    return { summary, lines: lines.filter((_, index) => index !== summaryLine) };
}

/** Deletes the snapshots in `dir` that no group refers to any more. */
export async function pruneSnapshots(dir: string, keep: Set<string>) {
    const names = await readdir(dir).catch(() => [] as string[]);
    await Promise.all(names
        .filter(name => name.endsWith(".json") && !keep.has(name.slice(0, -5)))
        .map(name => rm(path.join(dir, name), { force: true })));
}
