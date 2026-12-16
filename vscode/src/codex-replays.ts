type Source = "Codex" | "Codex Desktop";
export function isCodexSource(source: string): source is Source {
    return source === "Codex" || source === "Codex Desktop";
}

export type CodexReport = { source: Source; group: string; id?: string; effect?: string };
type Seen<T> = { group: string; effect?: string; ids: Partial<Record<Source, string | undefined>>; value: T };

/** Match reports for one document version. Pending and completed replays keep separate histories. */
export class CodexReplays<T> {
    private readonly files = new WeakMap<{ version: number }, { version: number; seen: Seen<T>[] }>();

    match(doc: { version: number }, report: CodexReport): T | undefined {
        const history = this.files.get(doc);
        if (history?.version !== doc.version) return;
        const match = history.seen.find(entry => entry.group === report.group && (
            report.source in entry.ids
                ? !!report.id && report.id === entry.ids[report.source]
                : !!report.effect && report.effect === entry.effect
        ));
        if (match) {
            match.ids[report.source] = report.id;
            return match.value;
        }
    }

    record(doc: { version: number }, report: CodexReport, value: T) {
        let history = this.files.get(doc);
        if (history?.version !== doc.version) {
            history = { version: doc.version, seen: [] };
            this.files.set(doc, history);
        }
        const seen = history.seen;
        const entry = { group: report.group, effect: report.effect, ids: { [report.source]: report.id }, value };
        seen.push(entry);
        if (seen.length > 64) seen.shift();
        return () => {
            const index = seen.indexOf(entry);
            if (index >= 0) seen.splice(index, 1);
        };
    }
}
