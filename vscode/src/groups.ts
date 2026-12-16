import * as path from "node:path";
import { realpath } from "node:fs/promises";
import * as vscode from "vscode";
import { groupCommit, Snapshot } from "./group-git";
import { StructureChange } from "./structure";
import { isInside } from "./workspace";
import type { PlaybackAgent } from "./playback";

export type Agent = PlaybackAgent | "Codex Desktop";
type Entry = { uri: string; line: number; snapshot?: Snapshot };
type Group = { id: string; title: string; custom?: boolean; files: Entry[]; commit?: string; agent?: Agent; structure?: StructureChange };
type StructureNode = { kind: "structure"; group: Group };
type StructureLine = { kind: "structureLine"; group: Group; text: string };
type Node = Group | Entry | StructureNode | StructureLine;
const stateKey = "modificationGroups.v1";
const agentsKey = "modificationGroups.agents";
// Workspace state is never pruned by VS Code: keep only the most recent groups.
const maxGroups = 64;

export class Groups implements vscode.TreeDataProvider<Node>, vscode.Disposable {
    private readonly changes = new vscode.EventEmitter<void>();
    readonly onDidChangeTreeData = this.changes.event;
    private readonly groups: Group[];
    private roots: string[] = [];
    private visible: Group[] = [];
    /** Agents whose groups the tree and the picker list. Empty lists every group. */
    private agents: Agent[];
    private readonly subscriptions: vscode.Disposable[] = [];
    private checking?: Promise<void>;
    private readonly view: vscode.TreeView<Node>;

    constructor(private readonly state: vscode.Memento, private readonly editorColumn: () => vscode.ViewColumn | undefined) {
        this.groups = state.get<Group[]>(stateKey, []);
        this.agents = state.get<Agent[]>(agentsKey, []);
        this.updateFolders();
        this.view = vscode.window.createTreeView("melopita.groups", { treeDataProvider: this, showCollapseAll: true });
        this.showFilter();
        this.subscriptions.push(this.view, this.changes,
            vscode.commands.registerCommand("melopita.openGroupFile", (entry: Entry) => this.open(entry)),
            vscode.commands.registerCommand("melopita.browseGroups", () => this.browse()),
            vscode.commands.registerCommand("melopita.filterGroups", () => this.chooseAgents()),
            // The same picker behind a filled icon: the toolbar can cover the agents named in the view title.
            vscode.commands.registerCommand("melopita.filterGroups.active", () => this.chooseAgents()),
            vscode.commands.registerCommand("melopita.clearGroupFilter", () => this.filter([])),
            vscode.commands.registerCommand("melopita.renameGroup", async (group?: Group) => {
                if (!group || !this.groups.includes(group)) return;
                const title = await vscode.window.showInputBox({ title: "Group name", value: group.title });
                if (title?.trim()) { group.title = title.trim(); group.custom = true; await this.save(); }
            }),
            vscode.commands.registerCommand("melopita.collectTabs", () => this.collect()),
            vscode.commands.registerCommand("melopita.refreshGroups", () => this.refresh()),
            vscode.workspace.onDidChangeWorkspaceFolders(() => this.updateFolders()),
            this.view.onDidChangeVisibility(e => { if (e.visible) void this.refresh(); }),
            vscode.window.onDidChangeWindowState(e => { if (e.focused && this.view.visible) void this.refresh(); })
        );
    }

    // A multi-root workspace keeps its memento when folders are removed.
    // Keep that history intact so adding a folder back restores its groups.
    private updateFolders() {
        const roots = (vscode.workspace.workspaceFolders ?? [])
            .filter(folder => folder.uri.scheme === "file").map(folder => folder.uri.fsPath);
        this.roots = roots;
        this.updateVisible();
        // Replays use canonical paths, including when a folder was opened via a link.
        void Promise.all(roots.map(root => realpath(root).catch(() => root))).then(paths => {
            if (this.roots !== roots || paths.every((p, i) => p === roots[i])) return;
            this.roots = [...roots, ...paths];
            this.updateVisible();
        });
    }
    private inProject(entry: Entry) {
        const uri = vscode.Uri.parse(entry.uri);
        return uri.scheme === "file" && this.roots.some(root => isInside(root, uri.fsPath));
    }
    private updateVisible() {
        this.visible = this.groups.filter(group => group.files.some(file => this.inProject(file)));
        this.changes.fire();
    }
    /** The groups to list. Badges, commits and the map keep using every visible group. */
    private listed() {
        return this.agents.length ? this.visible.filter(group => group.agent && this.agents.includes(group.agent)) : this.visible;
    }
    private showFilter() {
        this.view.description = this.agents.join(", ");
        void vscode.commands.executeCommand("setContext", "melopita.groupsFiltered", this.agents.length > 0);
    }
    private async filter(agents: Agent[]) {
        this.agents = agents;
        this.showFilter();
        this.changes.fire();
        await this.state.update(agentsKey, agents.length ? agents : undefined);
    }
    private chooseAgents() {
        // A selected agent stays listed after its last group is gone, so it can be unticked.
        const agents = [...new Set([...this.visible.map(group => group.agent), ...this.agents])]
            .filter((agent): agent is Agent => !!agent).sort();
        if (!agents.length) { void vscode.window.showInformationMessage("No agent changes recorded yet."); return; }
        type Row = vscode.QuickPickItem & { agent?: Agent };
        const all: Row = { label: "All agents", description: "Includes groups with no agent recorded" };
        const rows: Row[] = agents.map(agent => ({ label: agent, agent }));
        const picker = vscode.window.createQuickPick<Row>();
        picker.title = "Filter Last AI Changes by agent";
        picker.placeholder = "Select the agents to review";
        picker.canSelectMany = true;
        picker.items = [all, ...rows];
        let selected: readonly Row[] = this.agents.length ? rows.filter(row => this.agents.includes(row.agent!)) : [all];
        picker.selectedItems = selected;
        // "All agents" and a choice of agents exclude each other: the latest tick wins.
        picker.onDidChangeSelection(items => {
            const mixed = items.includes(all) && items.length > 1;
            selected = !mixed ? items : selected.includes(all) ? items.filter(row => row !== all) : [all];
            if (mixed) picker.selectedItems = selected;
        });
        picker.onDidAccept(() => {
            void this.filter(selected.flatMap(row => row.agent ?? []));
            picker.hide();
        });
        picker.onDidHide(() => picker.dispose());
        picker.show();
    }
    private save() {
        if (this.groups.length > maxGroups) this.groups.length = maxGroups;
        this.updateVisible();
        return this.state.update(stateKey, this.groups);
    }
    private async refresh() {
        if (this.checking) return this.checking;
        this.checking = (async () => {
            for (const group of this.visible.slice(1)) {
                if (group.commit || !group.files.every(f => f.snapshot && this.inProject(f))) continue;
                const snapshots = group.files.map(f => f.snapshot!);
                const sha = await groupCommit(snapshots);
                if (sha && group.files.length === snapshots.length && group.files.every((f, i) => f.snapshot === snapshots[i])) {
                    group.commit = sha;
                    await this.save();
                }
            }
        })().finally(() => { this.checking = undefined; });
        return this.checking;
    }
    record(id: string, title: string | undefined, agent: Agent, entry: Entry, previousId?: string) {
        if (!this.inProject(entry)) return;
        let group = this.groups.find(g => g.id === id);
        if (previousId && previousId !== id) {
            const previous = this.groups.find(g => g.id === previousId);
            if (previous) {
                previous.files = previous.files.filter(f => f.uri !== entry.uri);
                if (!previous.files.length) this.groups.splice(this.groups.indexOf(previous), 1);
            }
        }
        const oldLast = this.visible[0];
        if (!group) {
            group = {
                id, title: title || "Changes to " + path.basename(vscode.Uri.parse(entry.uri).fsPath),
                agent, files: []
            };
        } else {
            this.groups.splice(this.groups.indexOf(group), 1);
            group.agent = agent;
            if (title && !group.custom) group.title = title;
        }
        group.files = [...group.files.filter(f => f.uri !== entry.uri), entry];
        group.commit = undefined;
        this.groups.unshift(group);
        void this.save();
        if (oldLast !== group && this.view.visible) void this.refresh();
    }
    /** Stores what the group did to the project structure. */
    setStructure(id: string, change: StructureChange) {
        const group = this.groups.find(g => g.id === id);
        if (!group) return;
        group.structure = { ...change, before: group.structure?.before ?? change.before,
            parallel: group.structure?.parallel || change.parallel };
        void this.save();
    }
    /** Groups whose structure changed, most recent first. */
    withStructure() {
        return this.visible.filter(g => g.structure?.before && g.structure.after && g.structure.lines?.length)
            .map(g => ({ id: g.id, title: (g === this.visible[0] ? "(last) " : "") + g.title, summary: g.structure!.summary ?? "",
                before: g.structure!.before, after: g.structure!.after }));
    }
    structureBefore(id: string) { return this.groups.find(g => g.id === id)?.structure?.before; }
    /** Snapshot ids any kept group still compares. */
    snapshots() {
        return new Set(this.groups.flatMap(g => [g.structure?.before, g.structure?.after]).filter((id): id is string => !!id));
    }
    private visibleFiles(group: Group) {
        return group.files.filter(file => this.inProject(file));
    }
    getChildren(node?: Node): Node[] {
        if (!node) return this.listed();
        if ("files" in node) {
            const files = this.visibleFiles(node);
            return files.length && hasStructure(node) ? [{ kind: "structure", group: node }, ...files] : files;
        }
        if ("kind" in node && node.kind === "structure") {
            return (node.group.structure?.lines ?? []).map(text => ({ kind: "structureLine", group: node.group, text }));
        }
        return [];
    }
    private describe(group: Group) {
        const count = this.visibleFiles(group).length;
        const files = `${count} ${count === 1 ? "file" : "files"}`;
        return group.agent ? `${group.agent} · ${files}` : files;
    }
    private label(group: Group) {
        const badge = group === this.visible[0] ? "(last) " : group.commit ? "(" + group.commit.slice(0, 8) + ") " : "";
        return badge + group.title;
    }
    private browse() {
        // The row without a node clears the filter.
        type Row = vscode.QuickPickItem & { node?: Node };
        const picker = vscode.window.createQuickPick<Row>();
        const expanded = new Set<string>();
        const render = () => {
            const groups = this.listed(), agents = this.agents.join(", ");
            picker.title = agents ? "Melopita · " + agents : "Melopita";
            picker.placeholder = groups.length ? "Expand a group or open a file"
                : agents ? "No changes from " + agents : "No changes recorded yet";
            if (!groups.length && agents) {
                picker.items = [{ label: "$(clear-all) Show all agents", alwaysShow: true }];
                return;
            }
            picker.items = groups.flatMap(group => {
                const open = expanded.has(group.id);
                const rows: Row[] = [{
                    label: (open ? "$(chevron-down) " : "$(chevron-right) ") + this.label(group),
                    description: this.describe(group), node: group
                }];
                if (open) for (const file of group.files.filter(f => this.inProject(f))) rows.push({
                    label: "    $(file) " + vscode.workspace.asRelativePath(vscode.Uri.parse(file.uri)), node: file
                });
                return rows;
            });
        };
        const refresh = this.onDidChangeTreeData(render);
        picker.onDidAccept(() => {
            const row = picker.selectedItems[0];
            if (!row) return;
            const node = row.node;
            if (!node) { picker.value = ""; void this.filter([]); return; }
            if ("files" in node) {
                if (expanded.has(node.id)) expanded.delete(node.id);
                else expanded.add(node.id);
                picker.value = "";
                render();
                picker.activeItems = picker.items.filter(row => row.node === node);
            } else if ("uri" in node) {
                picker.hide();
                void this.open(node).catch(() => vscode.window.showWarningMessage("The selected file is unavailable."));
            }
        });
        picker.onDidHide(() => { refresh.dispose(); picker.dispose(); });
        render();
        picker.show();
        void this.refresh();
    }
    getTreeItem(node: Node): vscode.TreeItem {
        if ("kind" in node) return structureItem(node);
        if ("files" in node) {
            const item = new vscode.TreeItem(this.label(node), vscode.TreeItemCollapsibleState.Collapsed);
            item.id = node.id;
            item.iconPath = new vscode.ThemeIcon(severe(node) ? "warning" : "folder");
            item.contextValue = "melopitaGroup";
            item.description = this.describe(node);
            item.tooltip = node.title + (node.agent ? "\n" + node.agent : "") + (node.commit ? "\n" + node.commit : "")
                + (hasStructure(node) ? "\nStructure: " + (node.structure!.error ?? node.structure!.summary) : "");
            return item;
        }
        const uri = vscode.Uri.parse(node.uri);
        const item = new vscode.TreeItem(uri);
        item.description = vscode.workspace.asRelativePath(uri);
        item.command = { command: "melopita.openGroupFile", title: "Open Preview", arguments: [node] };
        return item;
    }
    private async open(entry: Entry) {
        if (!this.inProject(entry)) return;
        const uri = vscode.Uri.parse(entry.uri);
        const doc = await vscode.workspace.openTextDocument(uri);
        const start = doc.lineAt(Math.min(entry.line, doc.lineCount - 1)).range.start;
        await vscode.window.showTextDocument(doc, { viewColumn: this.editorColumn(), preview: true, selection: new vscode.Range(start, start) });
    }
    private async collect() {
        const picks = vscode.window.tabGroups.all.flatMap(group => group.tabs.flatMap(tab => {
            if (tab.isDirty || tab.isPinned || !(tab.input instanceof vscode.TabInputText)) return [];
            const uri = tab.input.uri;
            if (uri.scheme !== "file" || !vscode.workspace.getWorkspaceFolder(uri)) return [];
            return [{ label: vscode.workspace.asRelativePath(uri), tab, uri }];
        }));
        if (!picks.length) { void vscode.window.showInformationMessage("No saved tabs are available to collect."); return; }
        const chosen = await vscode.window.showQuickPick(picks, { canPickMany: true, title: "Select tabs to group and close" });
        if (!chosen?.length) return;
        const title = await vscode.window.showInputBox({ title: "Group name", value: "Collected tabs" });
        if (!title?.trim()) return;
        const files = [...new Set(chosen.map(p => p.uri.toString()))].map(uri => ({ uri, line: 0 }));
        // Tree items are keyed by id, so two collections in the same millisecond must still differ.
        let id = "tabs/" + Date.now();
        while (this.groups.some(g => g.id === id)) id += "+";
        this.groups.unshift({ id, title: title.trim(), files });
        await this.save();
        await vscode.window.tabGroups.close(chosen.map(p => p.tab).filter(tab => !tab.isDirty && !tab.isPinned), true);
        // A collected group has no agent, so an active filter would hide the tabs that just closed.
        if (!this.agents.length) return;
        const show = "Show All Agents";
        if (await vscode.window.showInformationMessage(`The agent filter hides "${title.trim()}".`, show) === show) await this.filter([]);
    }
    dispose() { this.subscriptions.forEach(s => s.dispose()); }
}

function hasStructure(group: Group) {
    const change = group.structure;
    return !!change && (!!change.lines?.length || !!change.error);
}

/** A high-severity finding appeared, such as a page that queries the database. */
function severe(group: Group) {
    return !!group.structure?.lines?.some(line => line.startsWith("+") && line.includes("[high]"));
}

function structureItem(node: StructureNode | StructureLine): vscode.TreeItem {
    const change = node.group.structure!;
    if (node.kind === "structure") {
        const item = new vscode.TreeItem("Structure", vscode.TreeItemCollapsibleState.Collapsed);
        item.id = node.group.id + "#structure";
        item.description = change.error ?? change.summary;
        item.iconPath = new vscode.ThemeIcon("type-hierarchy");
        item.tooltip = (change.error ?? change.summary ?? "") + (change.parallel
            ? "\nAnother agent changed files at the same time: its changes may be included." : "");
        return item;
    }
    const sign = node.text[0];
    const finding = /\[(high|medium|low)\]/.test(node.text);
    const item = new vscode.TreeItem(node.text.slice(2), vscode.TreeItemCollapsibleState.None);
    item.iconPath = new vscode.ThemeIcon(finding ? "warning" : sign === "+" ? "diff-added" : sign === "-" ? "diff-removed" : "diff-modified",
        finding && node.text.includes("[high]") ? new vscode.ThemeColor("list.errorForeground") : undefined);
    item.tooltip = node.text;
    return item;
}
