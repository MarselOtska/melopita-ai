import * as vscode from "vscode";
import { spawn } from "node:child_process";
import { realpath, readFile } from "node:fs/promises";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { resolveEdits, FileChange, toolChanges } from "./patch";
import { isInside, futureFile, workspaceFile } from "./workspace";
import { codexEditKey, Replay } from "./replay";
import { isCodexSource } from "./codex-replays";
import { ReplayQueue } from "./replay-queue";
import { CodexTurns } from "./codex-turns";
import { CodexDraft, draftResult } from "./codex-live";
import { RecentCache } from "./cache";
import { ClaudeTurns } from "./claude-turns";
import { Live, LiveEdit, LiveEdits } from "./live";
import { Playback } from "./playback";
import { followDesktop } from "./desktop";
import { CodexConnection } from "./codex-client";
import { CodexOrigins } from "./codex-origin";
import { activeSelection } from "./selection";
import { Agent, Groups } from "./groups";
import { gitSnapshot, Snapshot } from "./group-git";
import { AgentTerminal, TerminalAgent } from "./terminal";
import { TerminalPool } from "./terminal-pool";
import { ago, defaultFollow, FollowTarget, isFinished, MAIN, names, Origin, projectFollow, STICKY_MS, providerName, sameTarget, Tracker, validProvider } from "./follow";
import type { BeeStatus } from "./startup";
import { registerSendTo } from "./send-to";
import { melopitaRunner, pruneSnapshots, StructureTracker } from "./structure";
import { MapPanel, MapSource } from "./map-panel";
import { MapModel } from "./map-layout";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { resolveCli } from "./cli";
import { registerCli } from "./cli-setup";
import { LiveOffer } from "./live-offer";
import { Controls } from "./controls";
import { watchVsCodeSetting } from "./watch";

/** A file preview this old no longer shows what the agent is doing. */
const STALE_PREVIEW_MS = 3_000;
/** An edit that waited this long opens at its result. */
const STALE_EDIT_MS = 10_000;

/** What an accepted event knew on receipt. `finished` follows the activity of
 * that moment: a later turn of the same session cannot revive its replays. */
type Receipt = { canReveal: () => boolean; receivedAt: number; finished: () => boolean };

let extensionPath = "";

function melopitaExecutable() {
    return resolveCli(extensionPath);
}

/** The file an event touches, for activity labels. Reads at most the start of a patch. */
function eventFile(event: ReturnType<typeof JSON.parse>): string | undefined {
    if (typeof event.path === "string") return event.path;
    const input = event.input;
    if (typeof input?.file_path === "string") {
        return typeof event.cwd === "string" ? path.resolve(event.cwd, input.file_path) : input.file_path;
    }
    if (typeof input?.command === "string" && event.tool === "apply_patch") {
        const file = /^\*\*\* (?:Update|Add) File: (.+)$/m.exec(input.command.slice(0, 4096))?.[1]?.trim();
        if (file && typeof event.cwd === "string") return path.resolve(event.cwd, file);
    }
    return undefined;
}

function previewMark(accent: string) {
    return vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor("editor.rangeHighlightBackground"),
        borderColor: new vscode.ThemeColor(accent),
        borderStyle: "solid", borderWidth: "0 0 0 3px",
        overviewRulerColor: new vscode.ThemeColor(accent),
        overviewRulerLane: vscode.OverviewRulerLane.Center
    });
}

export function activate(context: vscode.ExtensionContext, status: BeeStatus) {
    extensionPath = context.extensionPath;
    registerSendTo(context);
    void vscode.commands.executeCommand("setContext", "melopita.active", true);
    const log = vscode.window.createOutputChannel("Melopita", { log: true });
    const editorColumn = (): vscode.ViewColumn | undefined => controls.editorColumn;
    const playback = new Playback(log, editorColumn);
    const groups = new Groups(context.workspaceState, editorColumn);
    const mark = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
        borderColor: new vscode.ThemeColor("editorGutter.modifiedBackground"),
        borderStyle: "solid", borderWidth: "0 0 0 3px",
        overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.modifiedForeground"),
        overviewRulerLane: vscode.OverviewRulerLane.Center
    });
    const running = new Map<string, () => void>();
    const folderMonitors = new Map<string, () => void>();
    /** Whether this window replays `candidate` through the listener of `root`. */
    async function ownedBy(root: string, candidate: string) {
        return (await workspaceFile(candidate, folderMonitors.keys()))?.root === root;
    }
    async function workspaceDocument(candidate: string) {
        const target = await workspaceFile(candidate, folderMonitors.keys());
        if (!target || !folderMonitors.has(target.root)) return;
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(target.file));
        if (folderMonitors.has(target.root)) return { doc, root: target.root };
    }
    let watchEnabled = true;
    let watchGeneration = 0;
    // Structure snapshots per workspace root. `melopita map` runs here, in the
    // extension: its output never enters an agent's context.
    const structures = new Map<string, { tracker: StructureTracker; dir: string }>();
    function structureEdit(root: string, group: string, file: string, agent: Agent) {
        structures.get(root)?.tracker.edit(group, groups.structureBefore(group));
        MapPanel.current?.activity(root, file, agent);
    }
    const snapshotCache = new RecentCache<MapModel>(32, 16 << 20);
    function snapshotDir(root: string) {
        const storage = context.storageUri?.fsPath;
        return storage && path.join(storage, "structure", createHash("sha256").update(root).digest("hex").slice(0, 16));
    }
    async function readSnapshot(dir: string, id: string) {
        const cached = snapshotCache.get(id);
        if (cached) return cached;
        const text = await readFile(path.join(dir, id + ".json"), "utf8");
        const model = JSON.parse(text) as MapModel;
        snapshotCache.set(id, model, Buffer.byteLength(text));
        return model;
    }
    const mapSource: MapSource = {
        roots() {
            const roots = [...structures.keys()];
            const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file").map(f => f.uri.fsPath);
            return (roots.length ? roots : folders).map(id => ({ id, name: path.basename(id) }));
        },
        async current(root) {
            const entry = structures.get(root);
            if (entry) {
                const id = entry.tracker.latestId ?? await entry.tracker.start();
                return id ? readSnapshot(entry.dir, id).catch(() => undefined) : undefined;
            }
            // Snapshots are off for this folder: map it once, without storing anything.
            return new Promise(resolve => execFile(melopitaExecutable(), ["map", root], { windowsHide: true, timeout: 60_000, maxBuffer: 64 << 20 },
                (error, stdout) => resolve(error ? undefined : JSON.parse(stdout) as MapModel)));
        },
        async snapshot(root, id) {
            for (const candidate of new Set([root, ...folderMonitors.keys()])) {
                const dir = snapshotDir(candidate);
                if (!dir) continue;
                const model = await readSnapshot(dir, id).catch(() => undefined);
                if (model) return model;
            }
        },
        groups: () => groups.withStructure(),
        async refresh(root) { await structures.get(root)?.tracker.flush(); }
    };
    const ready = new Set<string>();
    const starting = new Set(vscode.workspace.workspaceFolders?.filter(f => f.uri.scheme === "file").map(f => f.uri.toString()));
    const readMark = previewMark("editorInfo.foreground");
    const intentMark = previewMark("editorWarning.foreground");
    let previewEditor: vscode.TextEditor | undefined;
    let previewDocument: vscode.TextDocument | undefined;
    function clearPreview() {
        previewEditor?.setDecorations(readMark, []);
        previewEditor?.setDecorations(intentMark, []);
        previewEditor = undefined;
        previewDocument = undefined;
    }
    function readDefault() {
        return defaultFollow(vscode.workspace.getConfiguration("melopita").get<string>("defaultFollow", "off"));
    }
    let globalTarget = readDefault();
    let localTarget = projectFollow(context.workspaceState.get<FollowTarget | "all">("followTarget"),
        context.workspaceState.get<boolean>("follow"));
    const tracker = new Tracker(localTarget ?? globalTarget, context.workspaceState.get("followActivity"));
    let lastOn: FollowTarget = tracker.target === "off" ? "auto" : tracker.target;
    let generation = 0;
    let lastTyped = 0;
    let disposed = false;
    const queue = new ReplayQueue<{ uri: string; line: number; snapshot?: Snapshot }>(e => log.warn(String(e)));
    const recentClaude = new WeakMap<vscode.TextDocument, { version: number; ranges: string; at: number }>();
    // The status changes on events and when activity ages out. One timer, armed
    // only while something can still expire: an idle editor runs no code.
    let statusTimer: NodeJS.Timeout | undefined;
    const controls = new Controls(context, followChoices, setFollow, status,
        enabled => editorWatch.set(melopitaExecutable(), enabled), () => liveOffer.show());
    const liveOffer: LiveOffer = new LiveOffer(context, registerCli(context, () => controls.checkCli()));
    function updateStatus() {
        const now = Date.now();
        const target = tracker.target;
        controls.update({ connected: ready.size, folders: vscode.workspace.workspaceFolders?.length ?? 0,
            starting: starting.size > 0, editor: watchEnabled, current: target, name: tracker.describe(target),
            defaultTarget: globalTarget, inherited: localTarget === undefined, speed: playback.speedLabel });
        clearTimeout(statusTimer);
        const next = disposed ? undefined : tracker.nextChange(now);
        statusTimer = next === undefined ? undefined : setTimeout(updateStatus, next);
    }
    // Activity survives a window reload, written at most every few seconds.
    let saveTimer: NodeJS.Timeout | undefined;
    function saveActivity() {
        saveTimer ??= setTimeout(() => {
            saveTimer = undefined;
            void context.workspaceState.update("followActivity", tracker.saved());
        }, 5000);
    }
    function observe(origin: Origin, details: Parameters<Tracker["observe"]>[1]) {
        if (tracker.observe(origin, details)) saveActivity();
    }
    function enqueue(origin: Origin, stopped: () => boolean,
        turn: { finished(): boolean } | undefined, run: (receipt: Receipt) => Promise<void>) {
        const accepted = tracker.accept(origin);
        updateStatus();
        if (!accepted) return;
        const received = generation, receivedAt = Date.now();
        const canReveal = () => received === generation && !disposed && !stopped() && Date.now() - lastTyped > 1200;
        const activity = origin.agent && origin.session ? tracker.entry(origin.agent, origin.session, origin.subagent) : undefined;
        const finished = () => isFinished(activity) || !!turn?.finished();
        queue.prepare(() => canReveal() ? run({ canReveal, receivedAt, finished }) : undefined);
    }

    async function showPreview(event: ReturnType<typeof JSON.parse>, { canReveal, receivedAt }: Receipt) {
        // While the playback catches up, previews of files the agent read long ago only slow it down.
        if (!canReveal() || Date.now() - receivedAt > STALE_PREVIEW_MS) return;
        const span = event.lines;
        if (span !== null && !(Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger)
            && span[0] >= 1 && span[1] >= span[0])) return;
        const target = await workspaceDocument(event.path);
        if (!target || target.doc.isDirty || !canReveal()) return;
        const { doc } = target;
        clearPreview();
        const editor = event.reason === "beforeEdit" ? await playback.preview(doc)
            : await vscode.window.showTextDocument(doc, { viewColumn: editorColumn(), preview: true, preserveFocus: true });
        if (!canReveal()) {
            if (event.reason === "beforeEdit") await playback.closePreview(doc);
            return;
        }
        editor.setDecorations(mark, []);
        recentClaude.delete(doc);
        previewEditor = editor;
        if (event.reason === "beforeEdit") previewDocument = doc;
        const end = span ? Math.min(span[1], doc.lineCount) : 0;
        if (span && span[0] <= end) {
            const range = new vscode.Range(doc.lineAt(span[0] - 1).range.start, doc.lineAt(end - 1).range.end);
            editor.setDecorations(event.reason === "read" ? readMark : intentMark, [range]);
            editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
        }
        log.info("Preview", event.reason, vscode.workspace.asRelativePath(doc.uri), span && span[0] <= end ? `${span[0]}-${end}` : "");
    }

    // One that cannot be shown while it is written falls back to a replay.
    const lives = new LiveEdits();
    const drafts = new Map<string, { draft: CodexDraft; timer: NodeJS.Timeout; root: string }>();
    function removeDraft(file: string, close = true) {
        const entry = drafts.get(file);
        if (!entry) return;
        clearTimeout(entry.timer);
        drafts.delete(file);
        if (close) void queue.append(async () => {
            if (!drafts.has(file) && !lives.awaits(file)) await playback.closePreview({ uri: vscode.Uri.file(file) });
        });
    }

    /** Patches that failed or were replaced. One of their frames can still arrive late. */
    const endedDrafts = new RecentCache<true>(4096);
    function endDrafts(match: (draft: CodexDraft) => boolean) {
        for (const [file, { draft }] of drafts) {
            if (!match(draft)) continue;
            if (draft.item) endedDrafts.set(draft.thread + "/" + draft.item, true);
            removeDraft(file);
        }
    }

    async function receiveDraft(root: string, event: ReturnType<typeof JSON.parse>, origin: Origin,
        stopped: () => boolean, turns: CodexTurns) {
        const { thread_id: thread, tool_use_id: item, diff, added } = event;
        if (event.phase === "cancelled") {
            if (item) endDrafts(draft => draft.thread === thread && draft.item === item);
            return;
        }
        const ended = () => !!item && endedDrafts.get(thread + "/" + item);
        if (!playback.auto || !origin.session || !thread || typeof thread !== "string" || typeof diff !== "string"
            || typeof added !== "boolean" || typeof event.path !== "string" || !path.isAbsolute(event.path)) return;
        const received = generation;
        const target = await futureFile(event.path, folderMonitors.keys());
        if (target?.root !== root) return;
        const { file } = target, uri = vscode.Uri.file(file);
        const dirty = () => vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString());
        const allowed = () => received === generation && !disposed && !stopped() && playback.auto
            && Date.now() - lastTyped > 1200 && !dirty() && !ended();
        if (!allowed() || !tracker.accept(origin)) return;
        endDrafts(draft => draft.replacedBy(thread, item));
        const prior = drafts.get(file);
        const turn = event.turn_id ?? prior?.draft.turn;
        if (prior && !prior.draft.matches(thread, turn, item)) return;
        const original = prior ? prior.draft.original : await readFile(file, "utf8")
            .then(text => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n"))
            .catch(error => { if (error.code !== "ENOENT") throw error; return undefined; });
        if (!allowed() || drafts.get(file) !== prior) return;
        const next = draftResult(original, added, diff);
        if (next === undefined || next === original) return;
        const draft = prior?.draft ?? new CodexDraft(thread, turn, item, original, next);
        if (prior) {
            prior.timer.refresh();
            if (!draft.update(next)) return;
        } else {
            // Start displaying immediately, even if turn history is unavailable.
            if (!turn) void turns.active(thread).then(id => { draft.turn = id; });
            const started = Date.now();
            const timer = setTimeout(async () => {
                // Other files in this patch may take longer than the idle
                // timeout. Keep the preview only while its own turn is active.
                const active = draft.turn && await turns.active(thread);
                if (drafts.get(file)?.draft !== draft) return;
                if (active && active === draft.turn && Date.now() - started < 600_000) timer.refresh();
                else removeDraft(file);
            }, 30_000);
            drafts.set(file, { draft, root, timer });
        }
        observe(origin, { file });
        updateStatus();
        log.info("Codex draft", path.relative(root, file), next.length);
        if (draft.playing) return;
        draft.playing = true;
        const valid = () => drafts.get(file)?.draft === draft && allowed()
            && !(draft.turn && turns.get(thread + "/" + draft.turn)?.finished());
        void queue.append(async () => {
            try {
                if (!valid()) return;
                clearPreview();
                if (!await playback.live({ uri }, draft, "Codex", valid, tracker.cursorLabel(origin)) && valid()) removeDraft(file);
            } finally {
                draft.playing = false;
                if (!valid() && drafts.get(file)?.draft === draft) removeDraft(file);
            }
        });
    }
    /** Files whose confirmed edits stay in the live frame until the last one is applied. */
    const held = new Set<string>();
    /** After an edit is applied or cancelled, its preview gives way to the last one
     * still waiting on the file. Without any, it closes. */
    async function settleLive(file: string) {
        const waiting = lives.all().filter(live => live.file === file);
        if (waiting.some(live => live.playing)) return;
        const uri = vscode.Uri.file(file);
        const below = waiting.reverse().find(live => live.shown);
        if (below) {
            if (playback.snapshot({ uri }) !== undefined) playback.replace({ uri }, below.edit.text);
            return;
        }
        const applied = held.delete(file);
        if (playback.snapshot({ uri }) === undefined) return;
        if (applied && Date.now() - lastTyped > 1200) {
            await vscode.window.showTextDocument(uri, { viewColumn: editorColumn(), preview: false, preserveFocus: true });
        }
        await playback.closePreview({ uri });
    }
    function dropLive(id: string) {
        const live = lives.drop(id);
        if (live) void queue.append(() => settleLive(live.file));
    }
    function dropLives(match: (live: Live) => boolean) { lives.ids(match).forEach(dropLive); }
    async function receiveLive(root: string, event: ReturnType<typeof JSON.parse>, origin: Origin, stopped: () => boolean) {
        const id = event.tool_use_id, { agent, session } = origin;
        if (typeof id !== "string" || typeof event.path !== "string" || typeof event.text !== "string" || !agent || !session) return;
        if (event.phase === "cancelled") { dropLive(id); return; }
        if (event.seq === 0) {
            const target = await futureFile(event.path, folderMonitors.keys());
            if (target?.root !== root) return;
            const writer = { file: target.file, session, subagent: origin.subagent };
            const normal = (text: string) => text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
            const current = lives.text(writer) ?? normal(await readFile(target.file, "utf8").catch(() => ""));
            const edit = LiveEdit.create(current, typeof event.old === "string" ? normal(event.old) : undefined);
            if (edit && !stopped()) lives.start(id, { ...writer, root, edit, followed: () => tracker.accept(origin),
                show: () => showLive(lives.get(id), origin, stopped) });
        }
        const live = lives.get(id);
        if (!live) return;
        if (!live.edit.add(event.seq, event.text)) { dropLive(id); return; }
        if (event.phase === "done") live.edit.end(event.replace_all === true);
        live.show();
        if (event.seq === 0) updateStatus();
    }
    /** Opens the preview if this edit is followed. The text is collected either way,
     * so that following again in the middle of a file continues where the agent is. */
    function showLive(live: Live | undefined, origin: Origin, stopped: () => boolean) {
        if (!live || !live.followed() || live.playing || live.shown || live.dismissed || !playback.auto) return;
        const uri = vscode.Uri.file(live.file);
        const typing = () => Date.now() - lastTyped <= 1200;
        if (typing()) { live.dismissed = true; return; }
        if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.toString() === uri.toString())) return;
        const received = generation;
        const followed = () => received === generation && !disposed && !stopped() && playback.auto;
        const valid = () => !live.cancelled && followed() && !typing();
        live.playing = true;
        void queue.append(async () => {
            try {
                if (!valid()) return;
                clearPreview();
                const shown = await playback.live({ uri }, live.edit, providerName(origin.agent!), valid, tracker.cursorLabel(origin));
                live.shown = shown && followed();
                // A cancelled one is settled by `dropLive`.
                if (!live.shown && !live.cancelled) await playback.closePreview({ uri });
            } finally { live.playing = false; }
            if (live.shown) return;
            if (followed()) live.dismissed = true;
            // The choice of whom to follow changed meanwhile, possibly back to this one.
            else if (lives.all().includes(live)) live.show();
        });
    }
    function showLives() {
        const all = lives.all();
        // Auto goes with the latest conversation. Its edits build on each other.
        all.at(-1)?.followed();
        all.forEach(live => live.show());
    }
    function hideLives() {
        for (const live of lives.all()) {
            if (!live.shown) continue;
            live.shown = false;
            void queue.append(async () => { if (!live.playing) await playback.closePreview({ uri: vscode.Uri.file(live.file) }); });
        }
    }

    async function receiveHook(root: string, event: ReturnType<typeof JSON.parse>, origin: Origin,
        receipt: Receipt, live?: Live) {
        if (event.version === 1 && event.kind === "preview" && typeof event.path === "string"
            && path.isAbsolute(event.path) && (event.reason === "read" || event.reason === "beforeEdit")) {
            void queue.append(() => showPreview(event, receipt));
            return;
        }
        if (!origin.agent || !origin.session) return;
        const source = providerName(origin.agent);
        if (event.kind === "snapshotEdit"
            && typeof event.path === "string" && path.isAbsolute(event.path)
            && typeof event.before === "string" && typeof event.text === "string") {
            await reveal(receipt, root, [{
                path: event.path, hunks: [], added: false,
                expectedText: event.text.replace(/^\uFEFF/, ""), before: event.before.replace(/^\uFEFF/, "")
            }], source, origin, origin.agent + "/" + origin.session);
            return;
        }
        if (event.version !== 1 || event.phase !== "finished" || event.error || event.output?.success === false
            || typeof event.cwd !== "string") return;
        const cwd = await realpath(event.cwd);
        // The session may have started in another project. Each listener that
        // receives the event replays only the files its own folder owns.
        const changes: FileChange[] = [];
        for (const change of toolChanges(event.tool, event.input, event.output)) {
            if (await ownedBy(root, path.resolve(cwd, change.path))) changes.push(change);
        }
        if (!changes.length) return;
        let session = origin.agent + "/" + origin.session;
        if (origin.agent === "codex") session = event.agent_id || event.session_id;
        if (origin.agent === "claude-code") session = event.session_id;
        const group = session + "/" + (event.turn_id || event.tool_use_id);
        await reveal(receipt, cwd, changes, source, origin, group, event.tool_use_id, undefined, live);
    }

    type Choice = vscode.QuickPickItem & { target?: FollowTarget };
    function followChoices(): Choice[] {
        const now = Date.now();
        const current = tracker.target;
        const mark = (target: FollowTarget, item: Choice): Choice =>
            ({ ...item, target, description: [sameTarget(current, target) ? "Current" : "", item.description].filter(Boolean).join(" · ") });
        const choices: Choice[] = [
            mark("auto", { label: "$(sparkle) Auto", description: `one active agent at a time, switches after ${STICKY_MS / 1000}s of quiet` }),
            mark({ agent: "claude-code" }, { label: "$(account) Claude Code", description: "every session" }),
            mark({ agent: "gemini" }, { label: "$(account) Gemini", description: "Gemini and Antigravity Desktop sessions" }),
            mark({ agent: "codex" }, { label: "$(account) Codex", description: "every session" })
        ];
        const recent = tracker.sessions();
        const providers = new Set(recent.map(session => session.agent));
        if (typeof globalTarget === "object") providers.add(globalTarget.agent);
        if (typeof current === "object") providers.add(current.agent);
        for (const agent of providers) {
            if (Object.hasOwn(names, agent)) continue;
            choices.push(mark({ agent }, { label: "$(account) " + agent, description: "every session" }));
        }
        choices.push(mark("off", { label: "$(eye-closed) Off" }));
        const where = (file?: string) => file ? vscode.workspace.asRelativePath(file) : undefined;
        const icon = (active: boolean, ended?: boolean) => active ? "$(circle-filled)" : ended ? "$(pass)" : "$(circle-outline)";
        const sessions = recent.slice(0, 12);
        if (sessions.length) choices.push({ label: "Sessions", kind: vscode.QuickPickItemKind.Separator });
        let listed = typeof current !== "object" || !current.session;
        for (const session of sessions) {
            const active = session.threads.filter(t => tracker.isActive(t, now));
            const subagents = session.threads.filter(t => t.subagent !== MAIN);
            const latest = session.threads.reduce((a, b) => b.seen > a.seen ? b : a);
            const target: FollowTarget = { agent: session.agent, session: session.session };
            listed ||= sameTarget(current, target);
            choices.push(mark(target, {
                label: `${icon(active.length > 0, session.threads.every(t => t.ended))} ${tracker.sessionName(session.agent, session.session)}`,
                description: [subagents.length ? `${subagents.length} subagent${subagents.length > 1 ? "s" : ""}` : "",
                    active.length ? `${active.length} active` : "", where(latest.file), ago(now - session.seen) + " ago"].filter(Boolean).join(" · "),
                detail: subagents.length ? "Whole session, subagents included" : undefined
            }));
            if (!subagents.length) continue;
            const main = tracker.entry(session.agent, session.session);
            const threads = main ? session.threads : [{ agent: session.agent, session: session.session, subagent: MAIN, seen: 0 }, ...session.threads];
            for (const thread of threads) {
                const target: FollowTarget = { agent: session.agent, session: session.session, subagent: thread.subagent };
                listed ||= sameTarget(current, target);
                choices.push(mark(target, {
                    label: `\u2003$(arrow-small-right) ${icon(tracker.isActive(thread, now), thread.ended)} ${tracker.threadName(thread)}`,
                    description: [thread.subagent === MAIN ? "" : thread.agent === "codex"
                        ? (thread.kind === "default" ? "" : thread.kind) : thread.title, where(thread.file), thread.seen ? ago(now - thread.seen) + " ago" : ""]
                        .filter(Boolean).join(" · ")
                }));
            }
        }
        if (!listed) choices.push({ label: "Saved", kind: vscode.QuickPickItemKind.Separator },
            mark(current, { label: "$(history) " + tracker.describe(current), description: "no recent activity" }));
        return choices;
    }

    async function reveal({ canReveal, receivedAt, finished }: Receipt, cwd: string, changes: FileChange[],
        source: Agent, origin: Origin, group: string, itemId?: string, title?: string, live?: Live) {
        for (const change of changes) {
            if (!canReveal()) return;
            const candidate = path.resolve(cwd, change.path);
            const target = await workspaceDocument(candidate);
            if (!target || target.doc.isDirty || !canReveal()) continue;
            const { doc, root } = target;
            const file = doc.uri.fsPath;
            // An open editor may still contain the pre-patch buffer when the hook fires.
            const disk = (await readFile(file, "utf8")).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
            let synced = false;
            for (let attempt = 0; attempt < 16; attempt++) {
                if (doc.getText().replace(/\r\n/g, "\n") === disk) { synced = true; break; }
                if (doc.isDirty || !canReveal()) break;
                await new Promise(resolve => setTimeout(resolve, 50));
            }
            if (!synced || doc.isDirty || !canReveal()) continue;
            if (change.expectedText !== undefined && change.expectedText !== disk) continue;
            if (change.before !== undefined && change.before.replace(/\r\n/g, "\n") === disk) continue;
            const version = doc.version;
            const valid = () => canReveal() && folderMonitors.has(root) && !doc.isClosed && !doc.isDirty && doc.version === version;
            const { ranges: lines, edits, complete } = resolveEdits(change, disk);
            if (change.structured && (!complete || !lines.length)) continue;
            if (source === "Codex Desktop" && !lines.length) continue;
            const report = isCodexSource(source) ? {
                source, group, id: itemId, effect: codexEditKey(disk, edits, change.added, complete)
            } : undefined;
            const draft = report && drafts.get(file)?.draft;
            const [thread, turn] = group.split("/");
            let shown = false;
            if (draft?.matches(thread, turn, itemId)) {
                shown = draft.confirm(disk);
                removeDraft(file, !shown);
                log.info(shown ? "Codex draft confirmed" : "Codex draft fallback", path.relative(root, file));
            }
            // Capture Git metadata on the preparation queue while the previous
            // file plays. Finishing a turn then only needs editor operations.
            const capture = async () => ({ uri: doc.uri.toString(), line: lines[0]?.[0] ?? 0, snapshot: await gitSnapshot(file, disk) });
            const known = queue.known(doc, report);
            const prepared = known ? undefined : await capture();
            if (!valid()) {
                if (shown) void queue.append(() => playback.closePreview(doc));
                continue;
            }
            // Files ahead of this one speed up according to how much it has to type.
            const steps = known || shown ? 0 : Replay.create(disk, edits, change.added, complete, change.before)?.remaining ?? 0;
            void queue.edit(doc, report, steps, async previous => {
                if (shown && (!valid() || previous)) await playback.closePreview(doc);
                if (!valid()) return;
                if (previous) {
                    if (source === "Codex Desktop") groups.record(group, title, source, previous);
                    log.info("Matched existing replay", path.relative(root, file), source);
                    return;
                }
                const signature = JSON.stringify(lines);
                const lastClaude = recentClaude.get(doc);
                if (source === "Claude Code" && lastClaude?.version === doc.version && lastClaude.ranges === signature
                    && Date.now() - lastClaude.at < 15000) return;
                // A duplicate may be taking over from a cancelled reveal.
                const entry = prepared ?? await capture();
                if (!valid()) return;
                groups.record(group, title, source, entry);
                structureEdit(root, group, file, source);
                clearPreview();
                // The response changed this file again: the frame already shows it.
                if (live?.shown && lives.continues(live)) { held.add(live.file); return entry; }
                // Far behind the agent, show the result at once instead of animating it.
                const create = () => Replay.create(disk, edits, change.added, complete, change.before ?? playback.snapshot(doc));
                const agent = source === "Codex Desktop" ? "Codex" : source;
                const show = shown || live?.shown || Date.now() - receivedAt >= STALE_EDIT_MS || await playback.play(doc, create, agent, valid,
                    tracker.cursorLabel(origin), { waiting: queue.waiting, finished });
                if (!show || !valid()) {
                    await playback.closePreview(doc);
                    return;
                }
                // Pinned, not a preview: the next file must not replace a file the agent wrote.
                const editor = await vscode.window.showTextDocument(doc, { viewColumn: editorColumn(), preview: false, preserveFocus: true });
                await playback.closePreview(doc);
                if (!valid()) return;
                // Another conversation may have shortened the file since the earlier edits.
                const all = [...(live?.earlier ?? []).filter(([, last]) => last < doc.lineCount), ...lines].sort(([a], [b]) => a - b);
                const ranges = all.map(([first, last]) => new vscode.Range(doc.lineAt(first).range.start, doc.lineAt(last).range.end));
                editor.setDecorations(mark, ranges);
                if (ranges.length) editor.revealRange(ranges[0], vscode.TextEditorRevealType.InCenterIfOutsideViewport);
                if (source === "Claude Code") recentClaude.set(doc, { version: doc.version, ranges: signature, at: Date.now() });
                log.info("Opened", path.relative(root, file), all.map(([a, b]) => `${a + 1}-${b + 1}`).join(", "), source);
                return entry;
            });
        }
    }

    async function start(folder: vscode.WorkspaceFolder) {
        if (folder.uri.scheme !== "file" || !vscode.workspace.isTrusted) return;
        const key = folder.uri.toString();
        const root = await realpath(folder.uri.fsPath);
        if (disposed || running.has(key) || !vscode.workspace.workspaceFolders?.some(f => f.uri.toString() === key)) return;
        const exe = melopitaExecutable();
        const ide = vscode.env.uriScheme.toLowerCase().includes("antigravity") ? "antigravity-ide" : "vscode";
        const child = spawn(exe, ["listen"], { cwd: root, env: { ...process.env, MELOPITA_LISTENER_IDE: ide }, windowsHide: true, stdio: "pipe" });
        const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
        const terminals = new Map<TerminalAgent, TerminalPool>();
        let stopped = false;
        const client = new CodexConnection();
        const turns = new CodexTurns(client);
        const claudeTurns = new ClaudeTurns();
        const origins = new CodexOrigins(client);
        // Fill labels for threads saved by older builds without changing their activity or end time.
        void (async () => {
            for (const saved of tracker.saved()) {
                if (disposed || stopped) return;
                if (saved.agent !== "codex" || saved.subagent === MAIN) continue;
                const origin = await origins.child(saved.subagent, saved.session);
                const entry = tracker.entry("codex", saved.session, saved.subagent);
                if (!disposed && !stopped && entry && origin?.title && entry.title !== origin.title) {
                    entry.title = origin.title;
                    saveActivity();
                    updateStatus();
                }
            }
        })().catch(error => log.warn(String(error)));
        const startDesktop = () => followDesktop(folder, root, client, () => !disposed && !stopped && watchEnabled && tracker.target !== "off", async (thread, file, group, title) => {
            if (!ready.has(key)) return false;
            const selected = await new Promise<boolean>(resolve => execFile(exe, ["_desktop-edit", ide, file, group, title ?? ""],
                { cwd: root, windowsHide: true }, (error, stdout) => resolve(error ? ide === "vscode" : stdout.trim() === "selected")));
            if (!selected || stopped || disposed || !watchEnabled) return false;
            const origin = origins.fromThread(thread);
            observe(origin, { kind: origin.kind, title: origin.title, file });
            const accepted = tracker.accept(origin);
            if (!accepted) updateStatus();
            return accepted;
        }, (change, thread, group, itemId, title) => {
            const origin = origins.fromThread(thread);
            enqueue(origin, () => stopped, turns.get(group),
                receipt => reveal(receipt, root, [change], "Codex Desktop", origin, group, itemId, title));
        }, message => log.warn(message), () => tracker.sessions().filter(s => s.agent === "codex").flatMap(s =>
            s.threads.filter(t => t.subagent !== MAIN && (!t.ended || Date.now() - t.seen <= 30_000))
                .flatMap(t => {
                    // Its edits, not its working directory, tie a child to this folder.
                    const child = origins.childThread(t.subagent);
                    return child ? [child] : [];
                })));
        let desktop: vscode.Disposable | undefined;
        function stopMonitor() {
            for (const [file, entry] of drafts) if (entry.root === root) removeDraft(file);
            dropLives(live => live.root === root);
            desktop?.dispose();
            desktop = undefined;
            structures.get(root)?.tracker.dispose();
            structures.delete(root);
        }
        function updateMonitor() {
            if (!watchEnabled) stopMonitor();
            else if (!desktop && !stopped) {
                desktop = startDesktop();
                startStructure(root, exe);
            }
        }
        folderMonitors.set(root, updateMonitor);
        updateMonitor();
        running.set(key, () => {
            stopped = true;
            folderMonitors.delete(root);
            stopMonitor();
            client.dispose();
            reader.close();
            child.stdin.end();
        });
        let frames = Promise.resolve();
        reader.on("line", (frame: string) => {
            if (frame.startsWith("TERM ") && !stopped) {
                const { request, command, agent, session_id } = JSON.parse(frame.slice(5));
                const owner: TerminalAgent = agent === "codex" || agent === "claude-code" ? agent : "generic";
                let terminal = terminals.get(owner);
                if (!terminal) {
                    terminal = new TerminalPool((index, wake) => new AgentTerminal(root, owner, index, wake, exe),
                        () => vscode.workspace.getConfiguration("melopita").get<number>("agentTerminals", 3));
                    terminals.set(owner, terminal);
                }
                void terminal.run(command, message => new Promise<void>((resolve, reject) => {
                    child.stdin.write(JSON.stringify({ terminal: request, ...message }) + "\n",
                        error => error ? reject(error) : resolve());
                }), typeof session_id === "string" ? session_id : undefined).catch(error => log.warn(String(error)));
                return;
            }
            if (frame === '{"ready":true}') { starting.delete(key); ready.add(key); updateStatus(); return; }
            // Selection queries must also work while playback is paused or queued.
            if (frame.startsWith('{"kind":"selectionRequest","request":')) {
                const { request } = JSON.parse(frame);
                void activeSelection(folder, root).catch(() => ({ error: "The selected file is unavailable." }))
                    .then(result => { if (!stopped && child.stdin.writable) child.stdin.write(JSON.stringify({ request, result }) + "\n"); });
                return;
            }
            if (!watchEnabled) return;
            const received = generation;
            const watchAtReceipt = watchGeneration;
            frames = frames.then(async () => {
                if (stopped || disposed || watchAtReceipt !== watchGeneration) return;
                const event = JSON.parse(frame);
                if (event?.version !== 1) return;
                const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
                const agent = validProvider(event.agent) ? event.agent : undefined;
                const origin = agent === "codex" ? await origins.frame(event)
                    : { agent, session: text(event.session_id), subagent: text(event.agent_id), kind: undefined, title: undefined };
                if (stopped || disposed || watchAtReceipt !== watchGeneration) return;
                const details = { kind: text(event.agent_type) ?? origin.kind, title: text(event.agent_title) ?? origin.title, file: eventFile(event) };
                if (event.kind === "lifecycle") {
                    if (!agent || !origin.session) return;
                    if (event.phase === "sessionEnd" && !origin.subagent && (agent === "codex" || agent === "claude-code")) {
                        terminals.get(agent)?.endSession(origin.session);
                    }
                    if (agent === "codex" && ["sessionEnd", "turnEnd", "subagentStop"].includes(event.phase)) {
                        for (const [file, { draft }] of drafts) {
                            if (draft.thread === (origin.subagent ?? origin.session)) removeDraft(file);
                        }
                    }
                    // Calls without an answer by now will not run. Subagents outlive a turn,
                    // and a session that starts again may have been cut short before.
                    dropLives(live => live.session === origin.session && (event.phase === "sessionEnd"
                        || (event.phase === "subagentStop" ? live.subagent === origin.subagent
                            : event.phase !== "subagentStart" && !live.subagent)));
                    if (event.phase === "turnEnd") { tracker.endTurn(agent, origin.session); return; }
                    if (event.phase === "sessionEnd") { tracker.endSession(agent, origin.session); saveActivity(); }
                    else observe(origin, { ...details, title: details.title ?? text(event.session_title),
                        ended: event.phase === "subagentStop" });
                    updateStatus();
                    return;
                }
                if (event.kind === "codexDraft" && agent === "codex") {
                    if (received === generation) await receiveDraft(root, event, origin, () => stopped, turns);
                    return;
                }
                if (event.kind === "live") {
                    if (event.seq === 0) observe(origin, { ...details, file: text(event.path) });
                    await receiveLive(root, event, origin, () => stopped);
                    return;
                }
                observe(origin, details);
                if (agent === "codex" && event.action === "edit" && (event.error || event.output?.success === false)) {
                    endDrafts(draft => draft.matches(origin.subagent ?? origin.session ?? "", event.turn_id, event.tool_use_id));
                }
                const live = event.action === "edit" ? lives.confirm(String(event.tool_use_id)) : undefined;
                if (received === generation) {
                    if (agent === "codex" && origin.subagent) event.agent_id = origin.subagent;
                    const preview = event.tool === "Read" && event.phase === "finished" && !event.error
                        && event.output?.success !== false && typeof event.cwd === "string"
                        && typeof event.input?.file_path === "string" && !!details.file && await ownedBy(root, details.file);
                    const activity = preview ? { version: 1, kind: "preview", reason: "read", path: details.file, lines: null } : event;
                    const turn = agent === "codex" && event.turn_id ? turns.get((event.agent_id || event.session_id) + "/" + event.turn_id)
                        : agent === "claude-code" && event.action === "edit" ? claudeTurns.edit(event.transcript_path) : undefined;
                    enqueue(origin, () => stopped, turn, receipt => receiveHook(root, activity, origin, receipt, live));
                }
                // Whatever became of the confirmed edit, never leave its frame behind.
                if (live) queue.prepare(async () => { void queue.append(() => settleLive(live.file)); });
            }).catch(error => log.warn(String(error)));
        });
        child.on("error", e => log.error(e.message));
        child.stdin.on("error", e => log.warn(e.message));
        child.stderr.on("data", data => log.warn(String(data).trim()));
        child.on("close", () => {
            stopped = true;
            folderMonitors.delete(root);
            stopMonitor();
            client.dispose();
            terminals.forEach(t => t.dispose());
            running.delete(key);
            starting.delete(key);
            ready.delete(key);
            if (!disposed) updateStatus();
        });
    }
    function startStructure(root: string, exe: string) {
        const dir = snapshotDir(root);
        if (!dir || structures.has(root) || !vscode.workspace.getConfiguration("melopita").get("structureSnapshots", true)) return;
        const tracker = new StructureTracker(melopitaRunner(exe, root, dir), (group, change) => {
            groups.setStructure(group, change);
            const keep = groups.snapshots();
            if (tracker.latestId) keep.add(tracker.latestId);
            void pruneSnapshots(dir, keep);
        }, message => log.warn(message));
        tracker.onSnapshot = () => void MapPanel.current?.update();
        structures.set(root, { tracker, dir });
        void tracker.start();
    }
    function startFolder(folder: vscode.WorkspaceFolder) {
        void start(folder).catch(e => {
            log.error(String(e));
            if (starting.delete(folder.uri.toString()) && !disposed) updateStatus();
        });
    }
    function cancelPlayback() {
        generation++;
        for (const file of drafts.keys()) removeDraft(file);
        held.clear();
        hideLives();
        playback.cancel();
        const previous = previewDocument;
        clearPreview();
        if (previous) void queue.append(() => playback.closePreview(previous));
        vscode.window.visibleTextEditors.forEach(editor => editor.setDecorations(mark, []));
    }
    function applyFollow() {
        const target = localTarget ?? globalTarget;
        if (!sameTarget(target, tracker.target)) {
            tracker.setTarget(target);
            if (target !== "off") lastOn = target;
            cancelPlayback();
            showLives();
            if (target !== "off") vscode.workspace.workspaceFolders?.forEach(startFolder);
        }
        updateStatus();
    }
    async function setFollow(target: FollowTarget | undefined) {
        localTarget = target;
        applyFollow();
        const writes = [context.workspaceState.update("followTarget", target)];
        if (target === undefined) writes.push(context.workspaceState.update("follow", undefined));
        await Promise.all(writes);
    }
    context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(doc => {
        if (doc.uri.scheme !== "file") return;
        for (const [root, { tracker }] of structures) if (isInside(root, doc.uri.fsPath)) tracker.userSave();
    }), { dispose: () => structures.forEach(({ tracker }) => tracker.dispose()) },
    vscode.commands.registerCommand("melopita.showMap", () => MapPanel.show(context.extensionUri, mapSource)),
    groups.onDidChangeTreeData(() => void MapPanel.current?.update()),
    { dispose: () => MapPanel.current?.dispose() });
    context.subscriptions.push(mark, readMark, intentMark, playback, groups, log,
        vscode.commands.registerCommand("melopita.chooseFollow", async () => {
            const item = await vscode.window.showQuickPick(followChoices(),
                { title: "Follow an agent, session or subagent", matchOnDescription: true, matchOnDetail: true });
            if (item?.target) await setFollow(item.target);
        }),
        vscode.commands.registerCommand("melopita.toggleFollow", () => setFollow(tracker.target === "off" ? lastOn : "off")),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration("melopita.charactersPerSecond")) {
                if (!playback.auto) {
                    for (const file of drafts.keys()) removeDraft(file);
                    hideLives();
                } else showLives();
                updateStatus();
            }
            if (!event.affectsConfiguration("melopita.defaultFollow")) return;
            globalTarget = readDefault();
            applyFollow();
        }),
        vscode.workspace.onDidChangeTextDocument(e => {
            if (e.contentChanges.length && e.document.isDirty && e.document === vscode.window.activeTextEditor?.document) lastTyped = Date.now();
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(e => {
            e.removed.forEach(folder => {
                starting.delete(folder.uri.toString());
                running.get(folder.uri.toString())?.();
            });
            e.added.forEach(startFolder);
            updateStatus();
        }),
        { dispose() {
            disposed = true;
            clearTimeout(statusTimer);
            if (saveTimer) { clearTimeout(saveTimer); void context.workspaceState.update("followActivity", tracker.saved()); }
            for (const stop of running.values()) stop();
        } }
    );
    const editorWatch = watchVsCodeSetting(enabled => {
        if (enabled === watchEnabled) return;
        watchEnabled = enabled;
        watchGeneration++;
        if (!enabled) {
            cancelPlayback();
            // Pieces that arrive from now on are ignored.
            dropLives(() => true);
        }
        for (const update of folderMonitors.values()) update();
        updateStatus();
    });
    context.subscriptions.push(editorWatch);
    updateStatus();
    vscode.workspace.workspaceFolders?.forEach(startFolder);
}
