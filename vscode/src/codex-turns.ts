import type { CodexConnection } from "./codex-client";

type Client = Pick<CodexConnection, "request">;
type TurnPage = { data: { id: string; status: string; completedAt?: number | null }[] };

// Leave time within the half-second UX target to receive the response,
// close the preview and show the final files. Only active Auto replays poll.
const checkIntervalMs = 150;
const maxRetryMs = 10_000;

/** The hook and Desktop can report the same turn, including several files at once. */
export class CodexTurns {
    private readonly recent = new Map<string, CodexTurn>();
    constructor(private readonly client: Client) {}

    /** A Desktop skill gets the thread ID but no turn ID. A second server
     * can report an unfinished turn as interrupted until the answer arrives. */
    async active(threadId: string) {
        const page = await this.client.request<TurnPage>("thread/turns/list", {
            threadId, limit: 1, sortDirection: "desc", itemsView: "notLoaded"
        }).catch(() => undefined);
        const latest = page?.data[0];
        return latest && latest.completedAt == null ? latest.id : undefined;
    }

    get(group: string) {
        const [threadId, turnId] = group.split("/");
        if (!threadId || !turnId) return;
        const existing = this.recent.get(group);
        if (existing) return existing;
        if (this.recent.size >= 16) this.recent.delete(this.recent.keys().next().value!);
        const turn = new CodexTurn(this.client, threadId, turnId);
        this.recent.set(group, turn);
        return turn;
    }
}

export class CodexTurn {
    private done = false;
    private checking = false;
    private nextCheck = 0;
    private failures = 0;

    constructor(private readonly client: Client, private readonly threadId: string, private readonly turnId: string) {}

    /** Called only by Auto while displaying this turn. Never hold up a frame
     * for the app server or keep a polling timer alive after playback ends. */
    finished(now = Date.now()) {
        if (this.done || this.checking || now < this.nextCheck) return this.done;
        this.checking = true;
        this.nextCheck = now + checkIntervalMs;
        void this.client.request<TurnPage>("thread/turns/list", {
            threadId: this.threadId, limit: 4, sortDirection: "desc", itemsView: "notLoaded"
        }).then(page => {
            this.failures = 0;
            const turn = page.data.find(t => t.id === this.turnId);
            // A second app server can see a live turn as interrupted with
            // no completion time. Never use that status alone to skip it.
            this.done = !!turn && turn.status !== "inProgress" && Number.isFinite(turn.completedAt);
        }).catch(() => {
            // Retry a transient failure soon, but stop asking older clients
            // that do not expose turn history at every check.
            this.nextCheck = now + Math.min(maxRetryMs, checkIntervalMs * 2 ** ++this.failures);
        }).finally(() => { this.checking = false; });
        return false;
    }
}
