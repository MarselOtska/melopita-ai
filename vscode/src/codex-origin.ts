import * as path from "node:path";
import type { CodexConnection } from "./codex-client";
import type { Origin } from "./follow";

export type CodexThread = {
    id: string; sessionId?: string; parentThreadId?: string | null; originator?: string | null; updatedAt?: number;
    path?: string | null; agentRole?: string | null; agentNickname?: string | null; name?: string | null;
    cwd?: string; source?: string | { subAgent?: { thread_spawn?: { agent_path?: string | null } } | string };
};
type Attribution = Origin & { kind?: string; title?: string };
type Frame = {
    kind?: string; phase?: string; session_id?: string; thread_id?: string; agent_id?: string;
    agent_type?: string; turn_id?: string; transcript_path?: string;
};

function remember<T>(map: Map<string, T>, key: string, value: T) {
    map.delete(key);
    map.set(key, value);
    if (map.size > 256) map.delete(map.keys().next().value!);
}

function samePath(a: string, b?: string | null) {
    return !!b && path.relative(path.toNamespacedPath(a), path.toNamespacedPath(b)) === "";
}

export class CodexOrigins {
    private readonly threads = new Map<string, Attribution>();
    private readonly metadata = new Map<string, CodexThread>();
    private readonly turns = new Map<string, Attribution>();
    constructor(private readonly client: Pick<CodexConnection, "request">) {}

    fromThread(thread: CodexThread, knownSession?: string): Attribution {
        const parent = thread.parentThreadId;
        const session = knownSession || this.threads.get(thread.id)?.session ||
            (thread.sessionId !== thread.id && thread.sessionId) ||
            (parent && this.threads.get(parent)?.session) || parent || thread.id;
        const origin: Attribution = { agent: "codex", session };
        if (parent) {
            origin.subagent = thread.id;
            origin.kind = thread.agentRole || this.threads.get(thread.id)?.kind;
            const sub = typeof thread.source === "object" && thread.source?.subAgent;
            const task = typeof sub === "object" && sub?.thread_spawn?.agent_path;
            origin.title = (task && task.replace(/^\/root\//, "")) || thread.name || thread.agentNickname || undefined;
            remember(this.metadata, thread.id, thread);
        }
        remember(this.threads, thread.id, origin);
        return origin;
    }

    async child(id: string, session: string): Promise<Attribution | undefined> {
        const cached = this.metadata.get(id);
        const thread = cached ?? (await this.client.request<{ thread: CodexThread }>("thread/read", { threadId: id })
            .catch(() => undefined))?.thread;
        if (thread?.id === id && thread.parentThreadId) return this.fromThread(thread, session);
        return undefined;
    }

    childThread(id: string) {
        return this.metadata.get(id);
    }

    async frame(event: Frame): Promise<Attribution> {
        const session = event.session_id;
        const turn = session && event.turn_id && session + "/" + event.turn_id;
        if (session && event.agent_id) {
            const info = await this.child(event.agent_id, session);
            const origin: Attribution = { ...info, agent: "codex", session, subagent: event.agent_id, kind: event.agent_type || info?.kind };
            remember(this.threads, event.agent_id, origin);
            if (turn) remember(this.turns, turn, origin);
            return origin;
        }
        if (event.kind === "lifecycle") return { agent: "codex", session };
        if (turn && this.turns.has(turn)) return this.turns.get(turn)!;

        const preview = event.kind === "preview" || event.kind === "codexDraft";
        const threadId = preview ? event.thread_id || session : undefined;
        const cached = threadId && this.threads.get(threadId);
        if (cached) return cached;
        if (preview && event.thread_id && event.thread_id === session) return { agent: "codex", session };

        // The CLI sends its actual thread ID. Older hook payloads can lack agent_id.
        // Use the rollout filename only as a lookup hint, then verify the exact
        // stored path and session before trusting the metadata.
        const transcript = event.transcript_path;
        const hint = transcript && /-([\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})\.jsonl$/i.exec(path.basename(transcript))?.[1];
        const id = threadId || hint;
        if (id) {
            try {
                const { thread } = await this.client.request<{ thread: CodexThread }>("thread/read", { threadId: id });
                if (thread.id === id && (preview || ((session === thread.sessionId || session === thread.parentThreadId
                    || session === this.threads.get(id)?.session) && transcript && samePath(transcript, thread.path)))) {
                    const origin = this.fromThread(thread);
                    if (turn) remember(this.turns, turn, origin);
                    return origin;
                }
            } catch { /* Ephemeral or not yet persisted. The session can still be followed. */ }
        }
        return { agent: "codex", session: session || threadId, sessionOnly: true };
    }
}
