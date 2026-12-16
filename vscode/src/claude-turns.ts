import { statSync } from "node:fs";
import { open } from "node:fs/promises";
import * as path from "node:path";

const checkIntervalMs = 150;
const maxReadBytes = 4 * 1024 * 1024;

/** Claude Code reports the end of a response with a Stop hook, but only to the
 * project where the session started, and never after an interruption. Its
 * transcript records both, for whichever editor is replaying the edit. */
export class ClaudeTurns {
    private readonly recent = new Map<string, Transcript>();

    /** Call when an edit arrives: only rows written from then on can end it. */
    edit(file: unknown) {
        if (typeof file !== "string" || !path.isAbsolute(file) || !file.endsWith(".jsonl")) return;
        let size: number;
        try { size = statSync(file).size; } catch { return; }
        let transcript = this.recent.get(file);
        if (!transcript) {
            if (this.recent.size >= 16) this.recent.delete(this.recent.keys().next().value!);
            this.recent.set(file, transcript = new Transcript(file, size));
        }
        const current = transcript;
        return { finished: (now?: number) => current.endedAfter(size, now) };
    }
}

/** Reads each appended row once, however many edits wait for the same turn. */
class Transcript {
    private lastEnd = -1;
    private checking = false;
    private nextCheck = 0;

    constructor(private readonly file: string, private position: number) {}

    /** Like CodexTurn, never hold up a frame and only read while Auto plays. */
    endedAfter(offset: number, now = Date.now()) {
        if (this.lastEnd >= offset) return true;
        if (!this.checking && now >= this.nextCheck) {
            this.checking = true;
            this.nextCheck = now + checkIntervalMs;
            // A missing or unreadable transcript keeps the adaptive timing.
            void this.read().catch(() => {}).finally(() => { this.checking = false; });
        }
        return false;
    }

    private async read() {
        const handle = await open(this.file, "r");
        try {
            const length = Math.min((await handle.stat()).size - this.position, maxReadBytes);
            if (length <= 0) return;
            const { bytesRead, buffer } = await handle.read(Buffer.alloc(length), 0, length, this.position);
            let start = 0;
            for (let end; (end = buffer.indexOf(10, start)) >= 0 && end < bytesRead; start = end + 1) {
                if (endsTurn(buffer.toString("utf8", start, end))) this.lastEnd = this.position + start;
            }
            // Keep a partial row for the next check, unless it fills the buffer:
            // a row that long is a tool result, never the end of a turn.
            this.position += start || (bytesRead === maxReadBytes ? bytesRead : 0);
        } finally { await handle.close(); }
    }
}

const finalReasons = new Set(["end_turn", "stop_sequence", "refusal"]);
const finalReason = new RegExp(`"stop_reason":"(?:${[...finalReasons].join("|")})"`);
const interruption = /^\[Request interrupted by user[^\]]*\]$/;

/** Whether this row closes the turn: a final response, an API error or an interruption. */
export function endsTurn(row: string) {
    // Most rows are tool calls and results. Parse only the likely ones, then
    // check the fields: file contents and prompts can quote the same words.
    if (!finalReason.test(row) && !row.includes("[Request interrupted by user")) return false;
    try {
        const { type, message } = JSON.parse(row);
        if (type === "assistant") return finalReasons.has(message?.stop_reason);
        const blocks = type !== "user" ? [] : Array.isArray(message?.content) ? message.content : [{ type: "text", text: message?.content }];
        return blocks.some((block: { type?: string; text?: unknown }) => block?.type === "text"
            && typeof block.text === "string" && interruption.test(block.text));
    } catch { return false; }
}
