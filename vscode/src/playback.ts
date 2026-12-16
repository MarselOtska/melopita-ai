import * as vscode from "vscode";
import { Replay } from "./replay";
import { countNewlines } from "./patch";
import { closingTime, PlaybackClock, TypingSpeed, Waiting } from "./playback-clock";
import type { Provider } from "./follow";
import type { LiveEdit } from "./live";

const scheme = "melopita-playback";
export type PlaybackAgent = "Codex" | "Claude Code" | "Gemini" | Provider;
type PlaybackTiming = { waiting: Waiting; finished: () => boolean };

function timingSettings(): { speed: TypingSpeed; maxSeconds: number | null } {
    const config = vscode.workspace.getConfiguration("melopita");
    const speed = config.get("charactersPerSecond");
    const limit = config.get("maxSecondsPerEdit");
    return {
        speed: typeof speed === "number" && Number.isInteger(speed) ? Math.max(1, Math.min(500, speed)) : "auto",
        maxSeconds: typeof limit === "number" && Number.isInteger(limit) ? Math.max(1, Math.min(120, limit)) : null
    };
}

// VS Code has no overlay API for editors. It copies `textDecoration` into the
// ::before/::after rule unescaped, so the declarations after "none" take the
// caret and its name tag out of the text flow: the line never shifts.
function css(...declarations: string[]) { return ["none", ...declarations].join("; "); }

// A thin caret with the agent's name in a tag above it, or below it on the
// first visible line, where a tag above would be clipped.
function agentCursor(name: string, color: string, below: boolean) {
    return vscode.window.createTextEditorDecorationType({
        before: {
            contentText: name, color: "#ffffff", backgroundColor: color,
            textDecoration: css(
                "position: absolute", "z-index: 10", "pointer-events: none", "white-space: nowrap",
                below ? "top: 100%" : "top: 0", below ? "transform: none" : "transform: translateY(-100%)",
                below ? "border-radius: 0 4px 4px 4px" : "border-radius: 4px 4px 4px 0",
                "margin-left: -1px", "padding: 1px 6px",
                "font-family: var(--vscode-font-family)", "font-size: 11px", "font-weight: 600", "line-height: 15px",
                "box-shadow: 0 1px 3px rgba(0, 0, 0, 0.35)"
            )
        },
        after: {
            contentText: "", backgroundColor: color,
            textDecoration: css("position: absolute", "z-index: 10", "pointer-events: none",
                "top: 0", "height: 100%", "width: 2px", "margin-left: -1px")
        },
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
    });
}

const agentColors: Record<PlaybackAgent, string> = { Codex: "#1f6feb", "Claude Code": "#c15f3c", Gemini: "#5377cc" };

/** What the playback editor shows: the text, the agent's cursor and the lines it selects. */
export interface View {
    readonly text: string;
    readonly cursor: number;
    readonly selection?: { start: number; end: number };
}
/** The file being written. It may not exist on disk yet. */
type Target = { readonly uri: vscode.Uri; readonly languageId?: string };

/** A live edit without news for this long is no longer being written. */
const STALLED_MS = 30_000;

interface Session {
    editor: vscode.TextEditor;
    replay: View;
    cursor: { above: vscode.TextEditorDecorationType; below: vscode.TextEditorDecorationType };
    paused: boolean;
    clock: Pick<PlaybackClock, "hold">;
    finish: (showResult: boolean) => void;
}

export class Playback implements vscode.TextDocumentContentProvider, vscode.Disposable {
    private readonly changes = new vscode.EventEmitter<vscode.Uri>();
    readonly onDidChange = this.changes.event;
    private readonly frames = new Map<string, string>();
    // Looks like an editor selection even though the playback editor never takes focus.
    private readonly selectionMark = vscode.window.createTextEditorDecorationType({
        isWholeLine: true, backgroundColor: new vscode.ThemeColor("editor.selectionBackground")
    });
    private readonly speedButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 12);
    private readonly pauseButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 11);
    private readonly skipButton = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 10);
    private session?: Session;
    /** When the files of a finished turn must all be on screen. */
    private closeAt?: number;
    private timing = timingSettings();
    private readonly subscriptions: vscode.Disposable[];

    constructor(private readonly log: vscode.LogOutputChannel, private readonly editorColumn: () => vscode.ViewColumn | undefined) {
        this.speedButton.command = "melopita.setSpeed";
        this.speedButton.tooltip = "Typing speed";
        this.pauseButton.command = "melopita.pausePlayback";
        this.skipButton.command = "melopita.skipPlayback";
        this.skipButton.text = "$(debug-step-over) Skip to Result";
        this.subscriptions = [
            vscode.workspace.registerTextDocumentContentProvider(scheme, this),
            vscode.commands.registerCommand("melopita.setSpeed", () => this.chooseSpeed()),
            vscode.commands.registerCommand("melopita.pausePlayback", () => {
                if (!this.session) return;
                this.session.paused = !this.session.paused;
                this.controls();
                this.log.info(this.session.paused ? "Playback paused" : "Playback resumed");
            }),
            vscode.commands.registerCommand("melopita.skipPlayback", () => {
                if (this.session) this.log.info("Playback skipped to result");
                this.session?.finish(true);
            }),
            vscode.workspace.onDidChangeConfiguration(e => {
                if (!e.affectsConfiguration("melopita.charactersPerSecond") && !e.affectsConfiguration("melopita.maxSecondsPerEdit")) return;
                this.timing = timingSettings();
                this.controls();
            }),
            vscode.workspace.onDidChangeTextDocument(e => {
                if (this.session?.editor.document === e.document) this.paintCursor();
            }),
            vscode.workspace.onDidCloseTextDocument(doc => {
                if (doc.uri.scheme !== scheme) return;
                this.frames.delete(doc.uri.toString());
                if (this.session?.editor.document === doc) this.cancel();
            }),
            vscode.window.onDidChangeVisibleTextEditors(editors => {
                if (this.session && !editors.includes(this.session.editor)) this.cancel();
            })
        ];
    }

    private uri(doc: Target) { return doc.uri.with({ scheme }); }
    provideTextDocumentContent(uri: vscode.Uri) { return this.frames.get(uri.toString()) ?? ""; }
    snapshot(doc: Target) { return this.frames.get(this.uri(doc).toString()); }

    /** Changes what an open preview shows. */
    replace(doc: Target, text: string) { this.setFrame(this.uri(doc), text); }
    private setFrame(uri: vscode.Uri, text: string) {
        this.frames.set(uri.toString(), text);
        this.changes.fire(uri);
    }
    private async open(doc: Target, text: string) {
        const uri = this.uri(doc);
        this.setFrame(uri, text);
        let virtual = await vscode.workspace.openTextDocument(uri);
        if (doc.languageId && virtual.languageId !== doc.languageId) virtual = await vscode.languages.setTextDocumentLanguage(virtual, doc.languageId);
        // Changing language can close and reopen the same virtual URI.
        this.setFrame(uri, text);
        return vscode.window.showTextDocument(virtual, { viewColumn: this.editorColumn(), preview: true, preserveFocus: true });
    }
    preview(doc: vscode.TextDocument) { return this.open(doc, doc.getText().replace(/\r\n/g, "\n")); }

    get auto() { return this.timing.speed === "auto"; }
    get speedLabel() {
        const { speed } = this.timing;
        return speed === "auto" ? "Auto" : `${speed} chars/s`;
    }

    private async chooseSpeed() {
        const { speed } = this.timing;
        const choice = await vscode.window.showQuickPick([
            { label: "Auto", auto: true, description: speed === "auto" ? "Current" : "",
                detail: "Keep pace with the agent: faster with more text to show, natural typing as it catches up." },
            { label: "Manual…", auto: false, description: speed === "auto" ? "" : `Current · ${this.speedLabel}`,
                detail: "Choose a typing speed in characters per second." }
        ], { title: "Typing speed" });
        if (!choice) return;
        let value: TypingSpeed = "auto";
        if (!choice.auto) {
            const input = await vscode.window.showInputBox({
                title: "Typing speed", prompt: "Characters per second (1–500)", value: String(speed === "auto" ? 30 : speed),
                validateInput: s => /^\d+$/.test(s) && +s >= 1 && +s <= 500 ? undefined : "Enter a whole number from 1 to 500"
            });
            if (input === undefined) return;
            value = Number(input);
        }
        if (value === speed) return;
        const config = vscode.workspace.getConfiguration("melopita");
        const target = config.inspect("charactersPerSecond")?.workspaceValue !== undefined
            ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
        await config.update("charactersPerSecond", value, target);
    }
    private controls() {
        if (!this.session) {
            this.speedButton.hide(); this.skipButton.hide(); this.pauseButton.hide(); return;
        }
        this.speedButton.text = `$(dashboard) ${this.speedLabel}`;
        this.pauseButton.text = this.session.paused ? "$(play) Resume" : "$(debug-pause) Pause";
        this.speedButton.show(); this.pauseButton.show(); this.skipButton.show();
    }
    private paintCursor() {
        if (!this.session) return;
        const { editor, replay, cursor, clock: { hold } } = this.session;
        const text = replay.text;
        // The model uses LF offsets even in a Windows editor using CRLF.
        const at = (offset: number) => {
            const end = Math.min(offset, text.length);
            const line = countNewlines(text, end);
            const column = end > 0 ? end - text.lastIndexOf("\n", end - 1) - 1 : 0;
            return editor.document.validatePosition(new vscode.Position(line, column));
        };
        let caret = replay.cursor;
        let pos: vscode.Position;
        const selected: vscode.Range[] = [];
        if (replay.selection) {
            const { start, end } = replay.selection;
            // Extend the selection upwards a line at a time, like Shift+Up from the
            // end of the block, then leave it on screen until it is deleted.
            const stops = [start];
            for (let i = text.indexOf("\n", start); i >= 0 && i + 1 < end; i = text.indexOf("\n", i + 1)) stops.push(i + 1);
            const grown = hold ? Math.min(1, (hold.total - hold.left) / (hold.total * 0.6)) : 1;
            caret = stops[stops.length - Math.max(1, Math.ceil(grown * stops.length))];
            // At the end of a file without a final newline the block starts with
            // the line break after the last kept line, which stays unselected.
            pos = at(caret);
            const first = pos.line + (caret > 0 && text[caret - 1] !== "\n" ? 1 : 0);
            const last = at(end - 1).line;
            if (first <= last) selected.push(new vscode.Range(first, 0, last, 0));
        } else pos = at(caret);
        const range = new vscode.Range(pos, pos);
        // A tag above the first visible line would be clipped by the editor.
        const below = pos.line === 0 || pos.line === editor.visibleRanges[0]?.start.line;
        editor.selection = new vscode.Selection(pos, pos);
        editor.setDecorations(this.selectionMark, selected);
        editor.setDecorations(below ? cursor.above : cursor.below, []);
        editor.setDecorations(below ? cursor.below : cursor.above, [range]);
        editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }

    /** Time left to show what a finished turn still has to type, shared by its
     * queued files, or Infinity while the agent is working. */
    private closing(waiting: Waiting, finished: () => boolean, agent: PlaybackAgent) {
        if (this.timing.speed !== "auto" || !finished()) {
            this.closeAt = undefined;
            return Infinity;
        }
        const now = performance.now();
        if (this.closeAt === undefined) {
            this.closeAt = now + (agent === "Codex" ? 0 : closingTime(1 + waiting.files));
            this.log.info("Agent turn finished", agent);
        }
        // Codex reports completion after the answer. Leave the remaining
        // time for VS Code to swap the previews for the saved files.
        return agent === "Codex" ? 0 : this.closeAt - now;
    }

    async play(doc: vscode.TextDocument, create: () => Replay | undefined, agent: PlaybackAgent, valid: () => boolean,
        label: string = agent, { waiting, finished }: PlaybackTiming) {
        const late = () => this.closing(waiting, finished, agent) <= 0;
        // The last file of a turn leaves a full closing time to the next one.
        const end = (showResult: boolean) => { if (!waiting.files) this.closeAt = undefined; return showResult; };
        // Out of time: skip even the reconstruction of the remaining files.
        if (late()) return end(true);
        const replay = create();
        if (!replay) return end(true);
        const editor = await this.open(doc, replay.text);
        if (!valid()) return end(false);
        if (late()) return end(true);
        this.log.info("Playback started", agent, vscode.workspace.asRelativePath(doc.uri), this.speedLabel);
        const clock = new PlaybackClock(replay);
        const shown = await this.run(editor, replay, clock, agent, label, valid, (elapsed, session) => {
            const closing = this.closing(waiting, finished, agent);
            if (session.paused) {
                if (closing < Infinity) session.finish(true);
                return;
            }
            const frame = clock.tick(elapsed, this.timing.speed, this.timing.maxSeconds, waiting, closing);
            if (frame === "expired") { this.log.info("Playback caught up with the agent"); session.finish(true); return; }
            if (frame === "cursor") this.paintCursor();
            if (frame === "text") this.setFrame(editor.document.uri, replay.text);
            if (replay.done) session.finish(true);
        });
        return end(shown);
    }

    /** Types an edit while the agent generates it. The frame stays open for the
     * hook that confirms the edit. Resolves to false when it must be closed. */
    async live(doc: Target, edit: Pick<LiveEdit, "text" | "cursor" | "tick" | "complete">,
        agent: PlaybackAgent, valid: () => boolean, label: string = agent) {
        const editor = await this.open(doc, edit.text);
        if (!valid()) return false;
        this.log.info("Live started", agent, vscode.workspace.asRelativePath(doc.uri));
        let quiet = 0;
        const shown = await this.run(editor, edit, {}, agent, label, valid, (elapsed, session) => {
            if (session.paused && !edit.complete) return;
            const changed = edit.tick(elapsed);
            quiet = changed ? 0 : quiet + elapsed;
            if (changed) this.setFrame(editor.document.uri, edit.text);
            if (edit.complete) session.finish(true);
            else if (quiet > STALLED_MS) session.finish(false);
        });
        if (shown) this.log.info("Live finished", agent, vscode.workspace.asRelativePath(doc.uri));
        return shown;
    }

    private run(editor: vscode.TextEditor, replay: View, clock: Session["clock"], agent: PlaybackAgent, label: string,
        valid: () => boolean, frame: (elapsed: number, session: Session) => void) {
        return new Promise<boolean>(resolve => {
            const color = Object.hasOwn(agentColors, agent) ? agentColors[agent] : "#598a70";
            const cursor = { above: agentCursor(label, color, false), below: agentCursor(label, color, true) };
            let last = performance.now();
            const timer = setInterval(() => {
                if (!valid()) { this.cancel(); return; }
                const now = performance.now(), elapsed = now - last;
                last = now;
                if (this.session) frame(elapsed, this.session);
            }, 40);
            this.session = { editor, replay, cursor, clock, paused: false, finish: showResult => {
                clearInterval(timer);
                this.session = undefined;
                cursor.above.dispose();
                cursor.below.dispose();
                editor.setDecorations(this.selectionMark, []);
                this.controls();
                resolve(showResult);
            } };
            this.controls();
            this.paintCursor();
        });
    }

    async closePreview(doc: Target) {
        const key = this.uri(doc).toString();
        const tabs = vscode.window.tabGroups.all.flatMap(group => group.tabs.filter(tab =>
            tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key));
        if (tabs.length) await vscode.window.tabGroups.close(tabs, true);
        this.frames.delete(key);
    }
    cancel() { this.session?.finish(false); }
    dispose() {
        this.cancel();
        for (const resource of [...this.subscriptions, this.changes, this.selectionMark, this.speedButton, this.pauseButton, this.skipButton]) resource.dispose();
        this.frames.clear();
    }
}
