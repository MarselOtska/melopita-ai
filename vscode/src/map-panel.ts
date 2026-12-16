import { randomBytes } from "node:crypto";
import * as path from "node:path";
import * as vscode from "vscode";
import { layout, MapModel, nodesForFile, View, VIEWS } from "./map-layout";

const LABELS: Record<View, string> = { architecture: "Architecture", data: "Data", pages: "Pages", api: "API" };

/** Where the panel gets its snapshots; implemented by the extension. */
export interface MapSource {
    roots(): { id: string; name: string }[];
    /** The latest snapshot of a root, taking one if there is none yet. */
    current(root: string): Promise<MapModel | undefined>;
    /** A stored snapshot, by id. */
    snapshot(root: string, id: string): Promise<MapModel | undefined>;
    /** Change groups that have a structural diff, most recent first. */
    groups(): { id: string; title: string; summary: string; before?: string; after?: string }[];
    /** Takes a fresh snapshot of a root now. */
    refresh(root: string): Promise<void>;
}

export class MapPanel implements vscode.Disposable {
    private static instance?: MapPanel;
    private view: View = "architecture";
    private group = "";
    private root = "";
    private model?: MapModel;
    private updating?: Promise<void>;
    private again = false;
    private readonly subscriptions: vscode.Disposable[] = [];

    static show(extension: vscode.Uri, source: MapSource) {
        if (MapPanel.instance) MapPanel.instance.panel.reveal();
        else MapPanel.instance = new MapPanel(extension, source);
        return MapPanel.instance;
    }
    static get current() { return MapPanel.instance; }

    private constructor(extension: vscode.Uri, private readonly source: MapSource, private readonly panel = vscode.window.createWebviewPanel(
        "melopita.map", "Melopita Map", vscode.ViewColumn.Active,
        { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(extension, "media")] })) {
        panel.webview.html = html(panel.webview, extension);
        this.subscriptions.push(panel.onDidDispose(() => this.dispose()), panel.webview.onDidReceiveMessage(m => this.receive(m)));
    }

    /** Redraws with the latest snapshots and groups. */
    update() {
        if (this.updating) { this.again = true; return this.updating; }
        this.updating = this.render().catch(error => void vscode.window.showWarningMessage("Melopita map: " + String(error)))
            .finally(() => {
                this.updating = undefined;
                if (this.again) { this.again = false; void this.update(); }
            });
        return this.updating;
    }

    /** An agent edited `file` (absolute): light up what contains it. */
    activity(root: string, file: string, agent: string) {
        if (root !== this.root || !this.model) return;
        const relative = path.relative(root, file).split(path.sep).join("/");
        const ids = nodesForFile(this.model, relative);
        if (ids.length) void this.panel.webview.postMessage({ type: "activity", ids, agent });
    }

    private async receive(message: { type: string; [key: string]: unknown }) {
        switch (message.type) {
            case "ready": {
                const saved = message.state as { view?: View; group?: string } | undefined;
                if (saved?.view && VIEWS.includes(saved.view)) this.view = saved.view;
                if (typeof saved?.group === "string") this.group = saved.group;
                return this.update();
            }
            case "view":
                if (VIEWS.includes(message.view as View)) this.view = message.view as View;
                return this.update();
            case "group":
                this.group = String(message.id ?? "");
                return this.update();
            case "root":
                this.root = String(message.root ?? "");
                return this.update();
            case "refresh":
                if (this.root) await this.source.refresh(this.root);
                return this.update();
            case "open": {
                const file = String(message.file ?? "");
                const target = path.resolve(this.root, file);
                if (!this.root || path.relative(this.root, target).startsWith("..")) return;
                await vscode.window.showTextDocument(vscode.Uri.file(target), { preview: true, viewColumn: vscode.ViewColumn.Beside })
                    .then(undefined, () => vscode.window.showWarningMessage(`${file} is unavailable.`));
            }
        }
    }

    private async render() {
        const roots = this.source.roots();
        if (!roots.some(r => r.id === this.root)) this.root = roots[0]?.id ?? "";
        const groups = this.source.groups();
        if (this.group && !groups.some(g => g.id === this.group)) this.group = "";
        const chosen = groups.find(g => g.id === this.group);
        let after: MapModel | undefined;
        let before: MapModel | undefined;
        let summary = "";
        if (chosen?.before && chosen.after) {
            [before, after] = await Promise.all([this.source.snapshot(this.root, chosen.before), this.source.snapshot(this.root, chosen.after)]);
            summary = after && before ? `After “${chosen.title}”: ${chosen.summary}` : "The snapshots of this group are no longer available.";
            if (!after || !before) { before = undefined; after = undefined; }
        }
        const current = this.root ? await this.source.current(this.root) : undefined;
        this.model = current;
        after ??= current;
        const scene = after ? layout(this.view, after, before) : undefined;
        const info = current ? [
            roots.find(r => r.id === this.root)?.name,
            current.sources?.length ? "sources: " + current.sources.join(", ") : "",
            current.stale?.length ? `${current.stale.length} file${current.stale.length === 1 ? "" : "s"} changed since the codegraph index (read directly)` : ""
        ].filter(Boolean).join(" · ") : "No snapshot yet. Is melopita installed with `map` support?";
        await this.panel.webview.postMessage({
            type: "state", scene: scene ?? { nodes: [], edges: [], groups: [], width: 0, height: 0, empty: "No snapshot available." },
            view: this.view, views: VIEWS.map(id => ({ id, label: LABELS[id] })),
            group: this.group, groups: groups.map(g => ({ id: g.id, title: g.title, summary: g.summary })),
            root: this.root, roots, summary, info
        });
    }

    dispose() {
        if (MapPanel.instance === this) MapPanel.instance = undefined;
        this.subscriptions.forEach(s => s.dispose());
        this.panel.dispose();
    }
}

function html(webview: vscode.Webview, extension: vscode.Uri) {
    const nonce = randomBytes(16).toString("base64");
    const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extension, "media", file));
    const arrow = (status: string) =>
        `<marker id="arrow-${status}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker>`;
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media("map.css")}">
<title>Melopita Map</title>
</head>
<body>
<header>
  <nav id="tabs" aria-label="Views"></nav>
  <select id="compare" title="Show what a prompt changed"></select>
  <select id="root" title="Workspace folder" hidden></select>
  <span class="spacer"></span>
  <span class="legend"><span class="l-added">added</span><span class="l-changed">changed</span><span class="l-removed">removed</span></span>
  <button class="action" id="fit" title="Fit to window">Fit</button>
  <button class="action" id="refresh" title="Take a new snapshot">Refresh</button>
</header>
<div id="summary" hidden></div>
<main>
  <svg id="canvas" role="img" aria-label="Project map"><defs>${["same", "added", "removed", "changed"].map(arrow).join("")}</defs><g id="viewport"></g></svg>
  <div id="empty" hidden></div>
</main>
<footer id="info"></footer>
<script nonce="${nonce}" src="${media("map.js")}"></script>
</body>
</html>`;
}
