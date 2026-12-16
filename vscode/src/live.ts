import { countNewlines, type Lines } from "./patch";
import type { View } from "./playback";

/** Text arrives in small pieces about 20 times a second, with short gaps.
 * Show it this far behind the agent to turn them into steady typing. */
const bufferSeconds = 0.25;
const closingSeconds = 0.12;
const slowest = 60;

const indent = (line: string) => line.length - line.trimStart().length;

/** A line that starts like this old one is probably its new version. */
function rewrites(old: string, line: string) {
    let shared = 0;
    while (shared < line.length && line[shared] === old[shared]) shared++;
    return shared >= indent(old) + 3 && shared * 2 >= line.length;
}

/** An edit typed while the agent generates it. The old text is known, the new
 * one is not complete yet: unchanged lines are stepped over as they arrive
 * again, the rest of the old text waits below the cursor. */
export class LiveEdit implements View {
    text = "";
    cursor = 0;
    readonly selection = undefined;
    private received = "";
    private shown = 0;
    private credit = 0;
    private next = 0;
    private ended = false;
    /** Pace that shows the last pieces right away once the edit is complete. */
    private closingRate = 0;
    /** Keep the unconsumed lines as a suffix of the original text. */
    private oldIndex = 0;
    private oldOffset = 0;
    private lineStart = 0;
    private old: string[];
    /** The text below once every occurrence is replaced, and the old line each one starts at. */
    private rest?: string;
    private starts: number[];
    private all = false;
    /** The file before this edit. */
    private base: string;
    /** The text it replaces was written by an edit that has been cancelled. */
    private misplaced = false;
    /** Its text changed outside `tick`. */
    private rebased = false;

    private constructor(private before: string, private replaced: string, private after: string, private readonly whole = false) {
        this.base = before + replaced + after;
        this.old = replaced ? replaced.split("\n") : [];
        this.starts = [countNewlines(before)];
        this.render();
    }

    /** `old` is the text an Edit replaces. A Write replaces the whole file. */
    static create(current: string, old?: string) {
        if (old === undefined) return new LiveEdit("", current, "", true);
        const at = LiveEdit.find(current, old);
        if (at >= 0) return new LiveEdit(current.slice(0, at), old, current.slice(at + old.length));
    }
    private static find(current: string, old: string) { return old ? current.indexOf(old) : current ? -1 : 0; }

    /** Takes a cancelled edit out of this one, written after it. `current` is the file without it. */
    private rebase(current: string) {
        this.base = current;
        this.rebased = true;
        const at = this.whole ? 0 : LiveEdit.find(current, this.replaced);
        this.misplaced = at < 0;
        if (this.whole) {
            // Go over the lines written so far again, to tell which old ones are left.
            this.replaced = current;
            this.old = current ? current.split("\n") : [];
            this.oldIndex = this.oldOffset = 0;
            this.lineStart = 0;
            this.completeLines();
        } else if (!this.misplaced) {
            this.before = current.slice(0, at);
            this.after = current.slice(at + this.replaced.length);
            this.place();
        }
        if (this.complete) this.finish();
        else this.render();
    }
    /** Takes this edit out of `later`, those written after it. */
    cancel(later: LiveEdit[]) {
        let current: string | undefined = this.base;
        for (const edit of later) {
            if (current === undefined) return;
            edit.rebase(current);
            current = edit.result;
        }
    }

    /** A cumulative patch can revise its last hunk. Keep unchanged lines
     * outside the typing region, including repeated text elsewhere. */
    static between(current: string, next: string, pace?: number) {
        let start = 0, end = 0;
        const shared = Math.min(current.length, next.length);
        while (start < shared && current[start] === next[start]) start++;
        if (start && /[\uD800-\uDBFF]/.test(next[start - 1])) start--;
        while (end < shared - start && current.at(-end - 1) === next.at(-end - 1)) end++;
        if (end && /[\uDC00-\uDFFF]/.test(next.at(-end)!)) end--;
        const stop = current.length - end;
        const edit = new LiveEdit(current.slice(0, start), current.slice(start, stop), current.slice(stop));
        edit.add(0, next.slice(start, next.length - end));
        edit.end();
        if (pace !== undefined) edit.snapshotRate = Math.max(pace, edit.received.length / 6);
        return edit;
    }

    /** Returns false when a piece was lost, so that the edit cannot be shown live. */
    add(seq: number, text: string) {
        if (seq !== this.next) return false;
        this.next++;
        this.received += text.replace(/\r\n/g, "\n");
        return true;
    }

    /** `all` replaces the other occurrences too. They change together with the last piece. */
    end(all = false) {
        if (this.ended) return;
        this.ended = true;
        this.all = all && !!this.replaced;
        this.place();
        // Usually a few characters are left. An edit that waited its turn has more.
        const left = this.received.length - this.shown;
        this.closingRate = left / Math.max(closingSeconds, Math.min(left / 2000, 1));
    }
    private place() {
        this.starts = [countNewlines(this.before)];
        if (!this.all) return;
        const parts = this.after.split(this.replaced);
        this.rest = parts.join(this.received);
        let line = this.starts[0];
        const height = countNewlines(this.replaced);
        for (let i = 0; i < parts.length - 1; i++) this.starts.push(line += height + countNewlines(parts[i]));
    }
    /** The whole file once this edit is applied, known when all of it has arrived. */
    get result() {
        if (this.ended) return this.misplaced ? this.base : this.before + this.received + (this.rest ?? this.after);
    }
    get complete() { return this.ended && this.shown === this.received.length; }

    /** The changed lines within the old and the new text, without those repeated at either end. */
    private get changed() {
        const old = this.replaced.split("\n"), now = this.received.split("\n");
        let first = 0, last = now.length - 1, end = old.length - 1;
        while (first <= last && first <= end && now[first] === old[first]) first++;
        while (last >= first && end >= first && now[last] === old[end]) { last--; end--; }
        return { first, last, end };
    }
    get lines(): Lines[] {
        const { first, last, end } = this.changed;
        return last < first ? [] : this.starts.map((start, i): Lines => [start + first + i * (last - end), start + last + i * (last - end)]);
    }

    /** Where lines of the file are once this edit is applied. Those it replaced are gone. */
    move(lines: Lines[]): Lines[] {
        const { first, last, end } = this.changed;
        return lines.flatMap(([a, b]): Lines[] => {
            const above = this.starts.filter(start => start + end < a);
            if (this.starts.some(start => start + end >= a && start + first <= b)) return [];
            const shift = above.length * (last - end);
            return [[a + shift, b + shift]];
        });
    }

    private snapshotRate?: number;

    /** Types what is due after `elapsed` milliseconds. Returns whether the text changed. */
    tick(elapsed: number) {
        const left = this.received.length - this.shown, rebased = this.rebased;
        this.rebased = false;
        if (!left) {
            this.credit = 0;
            return this.complete && this.finish() || rebased;
        }
        const rate = this.snapshotRate ?? Math.max(slowest, left / bufferSeconds, this.closingRate);
        this.credit += Math.min(elapsed, 150) * rate / 1000;
        let count = Math.min(Math.floor(this.credit), left);
        if (!count) return rebased;
        this.credit -= count;
        // Never stop between the two halves of a surrogate pair.
        if (/[\uD800-\uDBFF]/.test(this.received[this.shown + count - 1])) count++;
        this.shown = Math.min(this.shown + count, this.received.length);
        this.completeLines();
        if (!this.complete || !this.finish()) this.render();
        return true;
    }

    private finish() {
        const text = this.result!;
        if (this.text === text) return false;
        this.text = text;
        this.cursor = Math.min(this.before.length + this.received.length, text.length);
        return true;
    }

    private completeLines() {
        for (let end; (end = this.received.indexOf("\n", this.lineStart)) >= 0 && end < this.shown; this.lineStart = end + 1) {
            const line = this.received.slice(this.lineStart, end);
            // Braces and blank lines repeat: they only match where the cursor is.
            const first = this.old[this.oldIndex];
            let same = line.trim().length < 3 ? (first === line ? this.oldIndex : -1) : this.old.indexOf(line, this.oldIndex);
            if (same < 0 && first !== undefined && rewrites(first, line)) same = this.oldIndex;
            while (this.oldIndex <= same) this.oldOffset += this.old[this.oldIndex++].length + 1;
        }
    }

    private render() {
        const line = this.received.slice(this.lineStart, this.shown);
        const first = this.old[this.oldIndex];
        let tail = "";
        if (first !== undefined) {
            if (first.startsWith(line)) tail = this.replaced.slice(this.oldOffset + line.length);
            else if (rewrites(first, line)) tail = this.replaced.slice(this.oldOffset + first.length);
            else tail = "\n" + this.replaced.slice(this.oldOffset);
        }
        this.text = this.before + this.received.slice(0, this.shown) + tail + this.after;
        this.cursor = this.before.length + this.shown;
    }
}

export interface Live {
    readonly root: string;
    readonly file: string;
    readonly edit: LiveEdit;
    readonly session: string;
    readonly subagent?: string;
    /** Whether Follow lets it through. Auto then stays with its conversation. */
    followed(): boolean;
    show(): void;
    /** A preview of it is open or about to open. */
    playing?: boolean;
    /** The user closed the preview or started typing: leave this edit to the replay. */
    dismissed?: boolean;
    /** It was typed to the end, so the confirmed edit needs no replay. */
    shown?: boolean;
    /** Lines written by the confirmed edits before this one, in the file it leaves. */
    earlier?: Lines[];
    cancelled?: boolean;
}

type Writer = Pick<Live, "file" | "session" | "subagent">;
/** Two conversations can write the same file without knowing of each other. */
const writerKey = ({ file, session, subagent }: Writer) => JSON.stringify([session, subagent, file]);

/** Live edits by tool call, until the hook confirms them or the agent drops them.
 * One response can hold several edits of a file, all written before any is applied.
 * They build on each other, never on what another conversation has not applied yet. */
export class LiveEdits {
    private readonly pending = new Map<string, Live>();
    /** Every edit of a conversation to a file, until none is waiting any more. */
    private readonly written = new Map<string, { edit: LiveEdit; applied?: boolean }[]>();

    get(id: string) { return this.pending.get(id); }
    start(id: string, live: Live) {
        const key = writerKey(live);
        this.pending.set(id, live);
        const edits = this.written.get(key);
        if (edits) edits.push({ edit: live.edit });
        else this.written.set(key, [{ edit: live.edit }]);
    }
    /** The file with the edits this conversation has written and not applied yet. */
    text(writer: Writer) { return this.written.get(writerKey(writer))?.at(-1)?.edit.result; }
    awaits(file: string) { return this.all().some(live => live.file === file); }
    /** Whether the same conversation is about to change this file again. */
    continues(writer: Writer) {
        const key = writerKey(writer);
        return this.all().some(live => writerKey(live) === key);
    }

    confirm(id: string) {
        const live = this.pending.get(id);
        if (!live) return;
        const edits = this.written.get(writerKey(live))!, at = edits.findIndex(({ edit }) => edit === live.edit);
        live.edit.end();
        edits[at].applied = true;
        live.earlier = live.edit.move(edits.slice(0, at).reduce<Lines[]>((lines, { edit, applied }) =>
            applied ? [...edit.move(lines), ...edit.lines] : lines, []));
        this.remove(id, live);
        return live;
    }
    drop(id: string) {
        const live = this.pending.get(id);
        if (!live) return;
        live.cancelled = true;
        const edits = this.written.get(writerKey(live))!, at = edits.findIndex(({ edit }) => edit === live.edit);
        edits.splice(at, 1);
        live.edit.cancel(edits.slice(at).map(({ edit }) => edit));
        this.remove(id, live);
        return live;
    }
    private remove(id: string, live: Live) {
        this.pending.delete(id);
        // From here on the file on disk is up to date.
        if (!this.continues(live)) this.written.delete(writerKey(live));
    }
    /** In the order they were written. */
    all() { return [...this.pending.values()]; }
    ids(match: (live: Live) => boolean) {
        return [...this.pending].filter(([, live]) => match(live)).map(([id]) => id);
    }
}
