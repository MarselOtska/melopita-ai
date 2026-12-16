import * as path from "node:path";
import { existsSync } from "node:fs";
import * as vscode from "vscode";
import { codexHome, fileKey, melopitaCommand } from "./codex-hooks";
import { CodexConnection } from "./codex-client";
import { CodexThread } from "./codex-origin";
import { desktopUpdate, FileChange } from "./patch";
import { isInside } from "./workspace";

type DesktopItem = {
    turnId: string;
    item: { id: string; type: string; status: string; content?: { type: string; text?: string }[]; changes?: { path: string; kind: { type: string; move_path?: string }; diff: string }[] };
    completedAtMs: number | null;
};
type Hook = { command?: string; enabled: boolean; trustStatus: string; sourcePath: string; eventName: string };
const windowMs = 12000;

// A response may include messages from adjacent turns or a later follow-up.
// Without a matching prompt the group keeps its file-based title.
export function editTitle(items: DesktopItem[], turnId: string, editedAt: number) {
    const texts = items.filter(row => row.turnId === turnId && row.item.type === "userMessage"
        && (row.completedAtMs === null || row.completedAtMs <= editedAt))
        .flatMap(row => row.item.content ?? []).filter(c => c.type === "text")
        .map(c => c.text?.trim()).map(text => {
            // Desktop places attachment metadata before the actual request.
            if (!text || !/^# Files (?:mentioned|pasted) by the user:/i.test(text)) return text;
            return text.split(/^##? My request:\s*$/im)[1]?.trim();
        });
    const title = texts.filter(t => t && !/^(?:# AGENTS\.md|<environment_context>|<INSTRUCTIONS>)/i.test(t)).pop()
        ?.split(/\r?\n|[.!?](?:\s|$)/, 1)[0].replace(/^ok(?:ay)?[,!]?\s+/i, "").trim();
    return title && title.length > 72 ? title.slice(0, 71) + "…" : title;
}

export function approvedHook(hook: Hook, files: string[]) {
    if (!hook.enabled || hook.trustStatus !== "trusted" || hook.eventName !== "postToolUse"
        || !hook.command || !hook.sourcePath || !files.some(file => fileKey(file) === fileKey(hook.sourcePath))) return false;
    return melopitaCommand(hook.command);
}

export function followDesktop(folder: vscode.WorkspaceFolder, root: string, client: CodexConnection, following: () => boolean,
    accept: (thread: CodexThread, file: string, group: string, title?: string) => boolean | Promise<boolean>, emit: (change: FileChange, thread: CodexThread, group: string, itemId: string, title?: string) => void,
    warn: (message: string) => void, knownChildren: () => CodexThread[] = () => []): vscode.Disposable {
    // File notifications only wake the reader. A completed Codex item supplies attribution and lines.
    // Watching every file is only useful while the workspace has Codex hooks: a build
    // writing thousands of files would otherwise wake this extension for nothing.
    const home = codexHome;
    const files = [path.join(root, ".codex/hooks.json"), path.join(home, "hooks.json")];
    const hooksWatchers = [new vscode.RelativePattern(folder, ".codex/hooks.json"), new vscode.RelativePattern(home, "hooks.json")]
        .map(pattern => vscode.workspace.createFileSystemWatcher(pattern, false, true, false));
    let watcher: vscode.FileSystemWatcher | undefined;
    function updateWatcher() {
        if (disposed) return;
        if (files.some(existsSync)) {
            if (watcher) return;
            // The pattern covers every folder of the window; `changed` keeps the
            // files of this folder. Hook approval stays scoped to this root.
            watcher = vscode.workspace.createFileSystemWatcher("**/*", false, false, true);
            watcher.onDidChange(changed);
            watcher.onDidCreate(changed);
        } else {
            watcher?.dispose();
            watcher = undefined;
            pending.clear();
        }
    }
    const pending = new Map<string, number>();
    const delivered = new Map<string, number>();
    const started = Date.now();
    let disposed = false;
    let busy = false;
    let timer: NodeJS.Timeout | undefined;
    let lastWarning = "";
    const titles = new Map<string, string | undefined>();

    function schedule(delay: number) {
        if (!timer && !busy && !disposed) timer = setTimeout(() => { timer = undefined; void poll(); }, delay);
    }
    function changed(uri: vscode.Uri) {
        if (!following() || uri.scheme !== "file") return;
        // Every folder of the window has its own reader. Only the folder that
        // owns a file looks for the Codex thread that wrote it.
        const owner = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === "file" && isInside(f.uri.fsPath, uri.fsPath))
            .reduce<vscode.WorkspaceFolder | undefined>((a, b) => !a || b.uri.fsPath.length > a.uri.fsPath.length ? b : a, undefined);
        if (owner?.uri.toString() !== folder.uri.toString()
            || /(^|[\\/])(\.git|node_modules|target)([\\/]|$)/.test(path.relative(owner.uri.fsPath, uri.fsPath))) return;
        pending.set(fileKey(uri.fsPath), Date.now());
        schedule(250);
    }
    async function poll() {
        busy = true;
        try {
            for (const [file, time] of pending) if (Date.now() - time > windowMs) pending.delete(file);
            if (!following()) pending.clear();
            if (!pending.size) return;
            if (!files.some(existsSync)) { pending.clear(); return; }
            const review = await client.request<{ data: { hooks: Hook[] }[] }>("hooks/list", { cwds: [root] });
            const approved = review.data.some(row => row.hooks.some(h => approvedHook(h, files)));
            if (!approved) { pending.clear(); return; }
            const observations = new Map(pending);
            const earliest = Math.max(started, Math.min(...observations.values()) - 1500);
            const threads: CodexThread[] = [];
            let next: string | null = null;
            do {
                // A thread started in another project can edit this one: the
                // files it changed, not its working directory, select it.
                const page: { data: CodexThread[]; nextCursor: string | null } = await client.request("thread/list", {
                    limit: 32, sortKey: "updated_at", cursor: next,
                    sourceKinds: ["cli", "vscode", "appServer", "subAgentThreadSpawn"], useStateDbOnly: true
                });
                threads.push(...page.data);
                const oldest = page.data[page.data.length - 1]?.updatedAt;
                next = oldest !== undefined && oldest >= Math.floor(earliest / 1000) ? page.nextCursor : null;
            } while (next && !disposed && following());
            const handled = new Map<string, number>();
            const owners = new Map(threads.map(t => [t.id, t.originator]));
            // Desktop can read a spawned thread by ID even while thread/list omits it.
            for (const child of knownChildren()) {
                if (!owners.has(child.id)) {
                    threads.push(child);
                    owners.set(child.id, child.originator);
                }
            }
            for (const [id, at] of delivered) if (at < earliest) delivered.delete(id);
            for (const thread of threads) {
                if (disposed || !following()) return;
                if (thread.originator !== "Codex Desktop") {
                    if (!thread.parentThreadId) continue;
                    const owner = thread.parentThreadId;
                    if (!owners.has(owner)) {
                        const result = await client.request<{ thread: CodexThread }>("thread/read", { threadId: owner }).catch(() => undefined);
                        owners.set(owner, result?.thread.originator);
                    }
                    if (owners.get(owner) !== "Codex Desktop") continue;
                }
                let cursor: string | null = null;
                do {
                    const page: {data: DesktopItem[]; nextCursor: string | null} = await client.request("thread/items/list", {
                        threadId: thread.id, sortDirection: "desc", limit: 16, cursor, deferOutput: {}
                    });
                    if (disposed || !following()) return;
                    let pastWindow = false;
                    for (const { item, turnId, completedAtMs } of page.data) {
                        if (completedAtMs === null) continue;
                        if (completedAtMs < earliest) { pastWindow = true; continue; }
                        if (item.type !== "fileChange" || item.status !== "completed") continue;
                        for (const c of item.changes ?? []) {
                            if (c.kind.type === "delete") continue;
                            const target = c.kind.move_path || c.path;
                            if (!path.isAbsolute(target) && (!thread.cwd || !path.isAbsolute(thread.cwd))) continue;
                            const file = path.resolve(thread.cwd ?? "", target);
                            const key = fileKey(file);
                            const observed = observations.get(key);
                            if (observed === undefined || completedAtMs < observed - 1500) continue;
                            const id = JSON.stringify([thread.id, turnId, item.id, key]);
                            if (delivered.has(id)) continue;
                            handled.set(key, observed);
                            delivered.set(id, completedAtMs);
                            const group = thread.id + "/" + turnId;
                            if (!titles.has(group)) {
                                const first = await client.request<{ data: DesktopItem[] }>("thread/items/list", {
                                    threadId: thread.id, turnId, sortDirection: "asc", limit: 8, deferOutput: {}
                                }).catch(() => undefined);
                                if (titles.size >= 100) titles.delete(titles.keys().next().value!);
                                titles.set(group, editTitle(first?.data ?? [], turnId, completedAtMs));
                            }
                            if (disposed || !following()) return;
                            if (!await accept(thread, file, group, titles.get(group)) || disposed || !following()) continue;
                            emit(c.kind.type === "add" ? { path: file, added: true, hunks: [] } : desktopUpdate(file, c.diff), thread, group, item.id, titles.get(group));
                        }
                    }
                    cursor = pastWindow || !pending.size ? null : page.nextCursor;
                } while (cursor && !disposed);
            }
            // A second session can edit the same file within the observation window.
            for (const [file, observed] of handled) if (pending.get(file) === observed) pending.delete(file);
            lastWarning = "";
        } catch (e) {
            if (!disposed && String(e) !== lastWarning) { lastWarning = String(e); warn(lastWarning); }
        } finally {
            busy = false;
            if (pending.size) schedule(1000);
        }
    }
    for (const hooksWatcher of hooksWatchers) {
        hooksWatcher.onDidCreate(updateWatcher);
        hooksWatcher.onDidDelete(updateWatcher);
    }
    updateWatcher();
    return { dispose() {
        disposed = true;
        clearTimeout(timer);
        hooksWatchers.forEach(w => w.dispose());
        watcher?.dispose();
        pending.clear();
    } };
}
