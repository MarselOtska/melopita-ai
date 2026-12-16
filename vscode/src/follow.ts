export type Provider = Lowercase<string>;
/** The thread a session started with, as opposed to one of its subagents. */
export const MAIN = "main";
/**
 * `subagent` narrows a session to its main thread (MAIN) or to one subagent;
 * without it the whole session is followed, subagents included.
 */
export type FollowTarget = "off" | "auto" | { agent: Provider; session?: string; subagent?: string };
export type Origin = { agent?: Provider; session?: string; subagent?: string; sessionOnly?: boolean };
export const names: Record<string, "Codex" | "Claude Code" | "Gemini"> = {
    codex: "Codex", "claude-code": "Claude Code", gemini: "Gemini"
};

export function validProvider(value: unknown): value is Provider {
    return typeof value === "string" && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

export function providerName(agent: Provider) {
    return Object.hasOwn(names, agent) ? names[agent] : agent;
}

export function defaultFollow(value: unknown): FollowTarget {
    const id = typeof value === "string" && value.startsWith("agent:") ? value.slice(6) : undefined;
    return validProvider(id) ? { agent: id } : value === "auto" ? "auto" : "off";
}

export function projectFollow(saved: FollowTarget | "all" | undefined, legacy?: boolean): FollowTarget | undefined {
    if (saved !== undefined) return saved === "all" ? "auto" : saved;
    return legacy === undefined ? undefined : legacy ? "auto" : "off";
}

export type Activity = {
    agent: Provider; session: string; subagent: string;
    /** Subagent type, such as Explore. */
    kind?: string;
    /** Session title for the main thread, task description for a subagent. */
    title?: string;
    file?: string;
    seen: number;
    ended?: boolean;
    /** The agent gave its answer. Cleared when the next turn starts. */
    turnEnded?: boolean;
};
export type Details = { kind?: string; title?: string; file?: string; ended?: boolean };

/** An agent that acted this recently counts as active. */
export const ACTIVE_MS = 30_000;
/** Auto keeps following one agent until it has been quiet for this long. */
export const STICKY_MS = 10_000;
const MAX_ENTRIES = 64;
const SAVED_ENTRIES = 32;
const SAVED_MS = 24 * 60 * 60_000;

/** Nothing this activity edited is still being written. */
export const isFinished = (activity?: Activity) => !!activity?.ended || !!activity?.turnEnded;

const keyOf = (agent: Provider, session: string, subagent = MAIN) => agent + "/" + session + "/" + subagent;

export function matches(target: FollowTarget, agent?: Provider, session?: string, subagent?: string) {
    if (target === "off" || target === "auto") return false;
    return target.agent === agent && (target.session === undefined || target.session === session)
        && (target.subagent === undefined || target.subagent === (subagent ?? MAIN));
}

export function sameTarget(a: FollowTarget, b: FollowTarget) {
    if (typeof a !== "object" || typeof b !== "object") return a === b;
    return a.agent === b.agent && a.session === b.session && a.subagent === b.subagent;
}

export function ago(ms: number) {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 60) return s + "s";
    if (s < 3600) return Math.round(s / 60) + "m";
    if (s < 86400) return Math.round(s / 3600) + "h";
    return Math.round(s / 86400) + "d";
}

/**
 * Remembers the most recent agents with a bounded, insertion-ordered map: each
 * event is O(1) except the status count, which scans at most MAX_ENTRIES rows.
 */
export class Tracker {
    private readonly entries = new Map<string, Activity>();
    private lock?: { key: string; seen: number };

    target: FollowTarget;

    constructor(target: FollowTarget | "all", saved: unknown = [], now = Date.now()) {
        // Older workspaces stored "all" before Auto became the only multi-provider mode.
        this.target = target === "all" ? "auto" : target;
        if (!Array.isArray(saved)) return;
        const text = (value: unknown) => typeof value === "string" ? value : undefined;
        const rows = saved.filter(row => row && validProvider(row.agent)
            && typeof row.session === "string" && typeof row.subagent === "string"
            && typeof row.seen === "number" && now - row.seen < SAVED_MS);
        for (const row of rows.slice(-SAVED_ENTRIES)) {
            this.entries.set(keyOf(row.agent, row.session, row.subagent), {
                agent: row.agent, session: row.session, subagent: row.subagent, seen: row.seen,
                kind: text(row.kind), title: text(row.title), file: text(row.file), ended: row.ended === true
            });
        }
    }

    /** Records activity. Returns false when the event carries no agent and session. */
    observe(origin: Origin, details: Details = {}, now = Date.now()) {
        const { agent, session } = origin;
        if (!agent || !session || origin.sessionOnly) return false;
        const key = keyOf(agent, session, origin.subagent);
        // Queued edits hold this activity as their end signal. A new turn or a
        // reopened session must not revive replays that already received one.
        const previous = this.entries.get(key);
        const entry = previous && isFinished(previous) ? { ...previous, turnEnded: undefined } : previous ?? { agent, session, subagent: origin.subagent ?? MAIN, seen: now };
        this.entries.delete(key);
        entry.seen = now;
        entry.ended = details.ended;
        if (details.kind) entry.kind = details.kind;
        if (details.title) entry.title = details.title;
        if (details.file) entry.file = details.file;
        this.entries.set(key, entry);
        if (this.entries.size > MAX_ENTRIES) this.entries.delete(this.entries.keys().next().value!);
        if (details.ended && this.lock?.key === key) this.lock = undefined;
        return true;
    }

    /** The main thread finished its response. The session stays open, and
     * subagents still running in the background keep their replays. */
    endTurn(agent: Provider, session: string) {
        const entry = this.entry(agent, session);
        if (entry) entry.turnEnded = true;
    }

    /** A session ended: none of its threads is active any longer. */
    endSession(agent: Provider, session: string) {
        for (const entry of this.entries.values()) if (entry.agent === agent && entry.session === session) entry.ended = true;
        if (this.lock?.key.startsWith(agent + "/" + session + "/")) this.lock = undefined;
    }

    /** Whether an event from this origin should be shown. Auto claims a quiet or free lock. */
    accept(origin: Origin, now = Date.now()) {
        // A session-level event cannot select a thread or claim Auto's thread lock.
        if (origin.sessionOnly && (this.target === "auto" || (typeof this.target === "object" && this.target.subagent !== undefined))) return false;
        if (this.target !== "auto") return matches(this.target, origin.agent, origin.session, origin.subagent);
        const free = !this.lock || now - this.lock.seen >= STICKY_MS;
        // An unattributed event cannot hold the lock, but may be shown while no agent does.
        if (!origin.agent || !origin.session) return free;
        const key = keyOf(origin.agent, origin.session, origin.subagent);
        if (!free && this.lock!.key !== key) return false;
        this.lock = { key, seen: now };
        return true;
    }

    setTarget(target: FollowTarget) {
        this.target = target;
        this.lock = undefined;
    }

    private active(entry: Activity, now: number) {
        return !entry.ended && now - entry.seen < ACTIVE_MS;
    }

    /** The agent Auto currently follows, while it still holds the lock. */
    locked(now = Date.now()) {
        if (this.target !== "auto" || !this.lock || now - this.lock.seen >= STICKY_MS) return undefined;
        return this.entries.get(this.lock.key);
    }

    /** Active agents whose events the current target hides. */
    hidden(now = Date.now()) {
        const lock = this.locked(now);
        const rows: Activity[] = [];
        for (const entry of this.entries.values()) {
            if (!this.active(entry, now)) continue;
            if (this.target === "auto" ? lock && lock !== entry : !matches(this.target, entry.agent, entry.session, entry.subagent)) rows.push(entry);
        }
        return rows;
    }

    /** Milliseconds until the status may change without a new event, if it can. */
    nextChange(now = Date.now()) {
        let next = Infinity;
        const lock = this.locked(now);
        if (lock) next = this.lock!.seen + STICKY_MS - now;
        for (const entry of this.entries.values()) {
            if (this.active(entry, now)) next = Math.min(next, entry.seen + ACTIVE_MS - now);
        }
        return next === Infinity ? undefined : Math.max(next, 0) + 50;
    }

    entry(agent: Provider, session: string, subagent?: string) {
        return this.entries.get(keyOf(agent, session, subagent));
    }

    /** Sessions with their threads, most recently active first. */
    sessions() {
        const sessions = new Map<string, { agent: Provider; session: string; seen: number; threads: Activity[] }>();
        for (const entry of this.entries.values()) {
            const key = entry.agent + "/" + entry.session;
            const row = sessions.get(key) ?? { agent: entry.agent, session: entry.session, seen: 0, threads: [] };
            row.threads.push(entry);
            row.seen = Math.max(row.seen, entry.seen);
            sessions.set(key, row);
        }
        const rows = [...sessions.values()].sort((a, b) => b.seen - a.seen);
        for (const row of rows) row.threads.sort((a, b) => (a.subagent === MAIN ? -1 : b.subagent === MAIN ? 1 : b.seen - a.seen));
        return rows;
    }

    isActive(entry: Activity, now = Date.now()) {
        return this.active(entry, now);
    }

    threadName(entry: Activity) {
        if (entry.subagent === MAIN) return "Main thread";
        if (entry.agent === "codex" && entry.title) return entry.title;
        // Codex UUIDv7 prefixes are shared by workers spawned at the same time.
        const id = entry.agent === "codex" ? entry.subagent.slice(-8) : entry.subagent.slice(0, 8);
        return (entry.kind || "Subagent") + " · " + id;
    }

    cursorLabel(origin: Origin) {
        const { agent, session, subagent } = origin;
        if (!agent) return undefined;
        const provider = providerName(agent);
        if (!session || !subagent || subagent === MAIN || origin.sessionOnly) return provider;
        const entry = this.entry(agent, session, subagent);
        const name = entry && (agent === "claude-code" ? entry.kind || entry.title : entry.title);
        return (name || (entry ? this.threadName(entry) : subagent)) + " (" + provider + ")";
    }

    sessionName(agent: Provider, session: string) {
        const title = this.entries.get(keyOf(agent, session))?.title;
        return providerName(agent) + " · " + (title || session.slice(0, 8));
    }

    describe(target: FollowTarget) {
        if (target === "off") return "Off";
        if (target === "auto") return "Auto";
        if (!target.session) return providerName(target.agent);
        const session = this.sessionName(target.agent, target.session);
        if (target.subagent === undefined) return session;
        const entry = this.entries.get(keyOf(target.agent, target.session, target.subagent));
        return target.subagent === MAIN ? session + " › Main"
            : providerName(target.agent) + " › " + (entry ? this.threadName(entry) : target.subagent.slice(0, 8));
    }

    /** The newest rows, for workspace state. */
    saved(): Activity[] {
        return [...this.entries.values()].slice(-SAVED_ENTRIES);
    }
}
