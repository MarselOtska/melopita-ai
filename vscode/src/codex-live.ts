import { desktopUpdate, FileChange, parsePatch, resolveEdits } from "./patch";
import { LiveEdit } from "./live";

const unifiedHeader = /^@@ -(\d+(?:,\d+)?) \+(\d+(?:,\d+)?) @@/gm;

/** The change that turns the new text back into the original, so that the
 * existing resolver looks for the old lines. */
function reversed(diff: string): FileChange[] {
    // Unified diffs can name the file before the first hunk.
    const reverse = diff.replace(/\r\n/g, "\n").replace(/\n$/, "")
        .replace(/^(?:(?:diff|index) .*\n)*--- .*\n\+\+\+ .*\n(?=@@)/, "")
        .replace(/^[+-]/gm, sign => sign === "+" ? "-" : "+");
    const searched = parsePatch("*** Begin Patch\n*** Update File: draft\n" + reverse + "\n*** End Patch");
    // Their line numbers tell repeated code apart, but a partial diff can still be off.
    return reverse.search(unifiedHeader) < 0 ? searched
        : [desktopUpdate("draft", reverse.replace(unifiedHeader, "@@ -$2 +$1 @@")), ...searched];
}

/** Codex sends cumulative snapshots. Its update hunks describe the original
 * file, even when the previous snapshot already showed part of an edit. */
export function draftResult(original: string | undefined, added: boolean, diff: string) {
    if (added) return original === undefined ? diff : undefined;
    // Another section, such as a move, belongs to a different file.
    if (original === undefined || !diff || /^\*\*\* (?!End of File\r?$)/m.test(diff)) return;
    const edits = reversed(diff).map(change => resolveEdits(change, original))
        .find(({ edits, complete }) => complete && edits.length)?.edits;
    if (!edits) return;
    const lines = original.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const parts: string[][] = [];
    let cursor = 0;
    for (const edit of edits) {
        parts.push(lines.slice(cursor, edit.start), edit.removed);
        cursor = edit.start + edit.inserted.length;
    }
    parts.push(lines.slice(cursor));
    const result = parts.flat();
    return result.length ? result.join("\n") + "\n" : "";
}

/** One read-only preview. A newer snapshot replaces the untyped tail.
 * Only the corresponding confirmed contents can suppress a normal replay. */
export class CodexDraft {
    private frame: LiveEdit;
    private rendered = false;
    private stopped = false;
    private receivedAt = performance.now();
    private pace = 110;
    playing = false;

    constructor(readonly thread: string, public turn: string | undefined, readonly item: string | undefined,
        readonly original: string | undefined, private target: string) {
        this.frame = LiveEdit.between(original ?? "", target, item ? undefined : this.pace);
    }

    get text() { return this.frame.text; }
    get cursor() { return this.frame.cursor; }
    get complete() { return this.stopped || this.frame.complete; }

    update(next: string, now = performance.now()) {
        if (this.stopped || next === this.target) return false;
        // Desktop skill snapshots arrive in blocks seconds apart. Estimate
        // the writing rate between blocks. Native events already stream.
        const gap = now - this.receivedAt;
        const growth = next.length - this.target.length;
        if (!this.item && gap > 0 && growth > 0) {
            this.pace = Math.max(80, Math.min(300, growth * 1000 / gap));
        }
        this.receivedAt = now;
        this.target = next;
        this.frame = LiveEdit.between(this.frame.text, next, this.item ? undefined : this.pace);
        return true;
    }

    tick(ms: number) {
        if (this.stopped) return false;
        const changed = this.frame.tick(ms);
        if (changed) this.rendered = true;
        return changed;
    }

    /** The same conversation has moved on to another call: this one will not be applied. */
    replacedBy(thread: string, item?: string) {
        return this.thread === thread && !!item && !!this.item && item !== this.item;
    }

    matches(thread: string, turn?: string, item?: string) {
        return this.thread === thread && (!this.turn || this.turn === turn) && (!this.item || this.item === item);
    }

    confirm(disk: string) {
        this.stopped = true;
        return this.rendered && this.target === disk;
    }
}
