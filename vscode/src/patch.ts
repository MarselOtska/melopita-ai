interface Hunk {
    start?: number;
    anchor: string;
    lines: string[];
    eof: boolean;
}

export interface FileChange {
    path: string;
    added: boolean;
    hunks: Hunk[];
    expectedText?: string;
    before?: string;
    structured?: boolean;
}

export type Lines = [number, number]; // zero-based, inclusive

/** Count LF separators before a UTF-16 offset without splitting the document. */
export function countNewlines(text: string, end = text.length) {
    let count = 0;
    for (let at = text.indexOf("\n"); at >= 0 && at < end; at = text.indexOf("\n", at + 1)) count++;
    return count;
}

// Codex Desktop publishes unified diffs with coordinates in the *new* file.
export function desktopUpdate(path: string, diff: string): FileChange {
    const hunks: Hunk[] = [];
    let hunk: Hunk | undefined;
    for (const line of diff.replace(/\r\n/g, "\n").split("\n")) {
        const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (header) {
            const start = Number(header[1]) - (header[2] === "0" ? 0 : 1);
            hunk = { anchor: "", start, eof: false, lines: [] };
            hunks.push(hunk);
        } else if (hunk && /^[ +\-]/.test(line)) {
            hunk.lines.push(line);
        }
    }
    return { path, added: false, hunks };
}

/** Decode the tool format independently of the provider that sent it. */
export function toolChanges(tool: string, input: { file_path?: unknown; command?: unknown; content?: unknown } | null,
    output: { before?: unknown; text?: unknown; type?: string; structuredPatch?: unknown } | null): FileChange[] {
    if (tool === "apply_patch" && typeof input?.command === "string") return parsePatch(input.command);
    if ((tool === "Edit" || tool === "Write") && typeof input?.file_path === "string"
        && typeof output?.before === "string" && typeof output.text === "string") {
        return [{ path: input.file_path, added: false, hunks: [],
            before: output.before.replace(/^\uFEFF/, ""), expectedText: output.text.replace(/^\uFEFF/, "") }];
    }
    return claudeChange(tool, input, output).map(change => ({ ...change, structured: true }));
}

// Claude Code Edit and Write completions carry structured diff hunks.
export function claudeChange(tool: string, input: { file_path?: unknown; content?: unknown } | null,
    output: { type?: string; structuredPatch?: unknown } | null): FileChange[] {
    if ((tool !== "Edit" && tool !== "Write") || typeof input?.file_path !== "string" || !output) return [];
    if (tool === "Write" && output.type === "create" && typeof input.content === "string") {
        return [{ path: input.file_path, added: true, hunks: [], expectedText: input.content.replace(/\r\n/g, "\n") }];
    }
    if (!Array.isArray(output.structuredPatch) || !output.structuredPatch.length) return [];
    const hunks: Hunk[] = [];
    for (const hunk of output.structuredPatch) {
        if (!hunk || !Number.isSafeInteger(hunk.newStart) || hunk.newStart < 1 || !Array.isArray(hunk.lines) ||
            !hunk.lines.every((line: unknown) => typeof line === "string" && (/^[ +\-]/.test(line) || line === "\\ No newline at end of file"))) return [];
        hunks.push({ start: hunk.newStart - 1, anchor: "", eof: false,
            lines: hunk.lines.filter((line: string) => !line.startsWith("\\")).map((line: string) => line.replace(/\r$/, "")) });
    }
    return [{ path: input.file_path, added: false, hunks }];
}

export function parsePatch(patch: string): FileChange[] {
    const lines = patch.replace(/\r\n/g, "\n").trimEnd().split("\n");
    if (lines.shift() !== "*** Begin Patch" || lines.pop() !== "*** End Patch") return [];
    const changes: FileChange[] = [];
    let file: FileChange | undefined;
    let hunk: Hunk | undefined;
    for (const line of lines) {
        const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
        if (header) {
            file = undefined;
            hunk = undefined;
            if (header[1] !== "Delete") {
                file = { path: header[2], added: header[1] === "Add", hunks: [] };
                changes.push(file);
            }
        } else if (file) {
            if (line.startsWith("*** Move to: ")) {
                file.path = line.slice("*** Move to: ".length);
            } else if (line === "@@" || line.startsWith("@@ ")) {
                hunk = { anchor: line.slice(3), lines: [], eof: false };
                file.hunks.push(hunk);
            } else if (line === "*** End of File" && hunk) {
                hunk.eof = true;
            } else if (/^[ +\-]/.test(line) || line === "") {
                if (!hunk) {
                    hunk = { anchor: "", lines: [], eof: false };
                    file.hunks.push(hunk);
                }
                hunk.lines.push(line || " ");
            }
        }
    }
    return changes;
}

export interface LineEdit { start: number; removed: string[]; inserted: string[] }

export function resolveEdits(file: FileChange, text: string) {
    const lines = text.replace(/\r\n/g, "\n").split("\n");
    if (lines.at(-1) === "") lines.pop();
    const last = Math.max(0, lines.length - 1);
    const edits: LineEdit[] = [];
    let complete = true;
    let cursor = 0;
    for (const hunk of file.hunks) {
        const after = hunk.lines.filter(line => !line.startsWith("-")).map(line => line.slice(1));
        let start = cursor;
        if (hunk.anchor) {
            const anchor = lines.indexOf(hunk.anchor, cursor);
            if (anchor >= 0) start = anchor + 1;
        }
        const end = lines.length - after.length;
        let match = -1;
        const first = hunk.start ?? (hunk.eof ? end : start);
        for (let i = first; i >= start && i <= end && (hunk.start === undefined || i === first); i++) {
            if (!after.every((line, j) => line === lines[i + j])) continue;
            if (match >= 0) { match = -1; break; }
            match = i;
        }
        if (match < 0) { complete = false; continue; }
        let pos = match;
        let run: LineEdit | undefined;
        for (const line of hunk.lines) {
            if (line.startsWith(" ")) {
                run = undefined;
                pos++;
            } else {
                if (!run) {
                    run = { start: pos, removed: [], inserted: [] };
                    edits.push(run);
                }
                if (line.startsWith("+")) { run.inserted.push(line.slice(1)); pos++; }
                else run.removed.push(line.slice(1));
            }
        }
        cursor = pos;
    }
    const ranges: Lines[] = file.added ? [[0, last]] : edits.map(e =>
        [Math.min(e.start, last), Math.min(e.start + Math.max(0, e.inserted.length - 1), last)]);
    return { edits, ranges, complete };
}
