// Turns `melopita map` snapshots into positioned scenes for the map panel.
//
// Everything here is pure and deterministic: the same models always give the
// same coordinates, so the map does not move between updates and a change is
// visible as a change. With a `before` model the scene is the union of both,
// each element tagged added, removed, changed or same: removed elements stay
// where they were instead of letting the layout close the gap.

export type Status = "same" | "added" | "removed" | "changed";

export interface MapModel {
    root?: string;
    modules: Record<string, string[]>;
    pages: { path: string; file: string }[];
    navigation: { from: string; to: string; via: string }[];
    routes: { method: string; path: string; handler: string; file: string; source: string }[];
    clientCalls: { file: string; line: number; method: string; path: string; route?: string }[];
    tables: Record<string, { columns: { name: string; type: string; optional?: boolean }[]; source: string; file?: string }>;
    enums: Record<string, string[]>;
    relations: { from: string; to: string; onDelete?: string }[];
    renames?: { table: string; from: string; to: string; evidence: string }[];
    findings: { kind: string; severity: string; subject: string; detail: string }[];
    files?: Record<string, string>;
    stale?: string[];
    sources?: string[];
}

export interface Row { text: string; status: Status; note?: string }
export interface SceneNode {
    id: string;
    kind: "module" | "database" | "table" | "enum" | "page" | "layout" | "client" | "routes";
    label: string;
    detail?: string;
    rows?: Row[];
    x: number; y: number; w: number; h: number;
    status: Status;
    /** File opened when the node is clicked. */
    file?: string;
    findings?: string[];
}
export interface SceneEdge {
    from: string; to: string;
    /** Row index of the anchor inside a node with rows. */
    fromRow?: number; toRow?: number;
    status: Status;
    style: "dep" | "db" | "http" | "nav" | "fk" | "call";
}
export interface SceneGroup { id: string; label: string; x: number; y: number; w: number; h: number; status: Status }
export interface Scene { nodes: SceneNode[]; edges: SceneEdge[]; groups: SceneGroup[]; width: number; height: number; empty?: string }

export type View = "architecture" | "data" | "pages" | "api";
export const VIEWS: View[] = ["architecture", "data", "pages", "api"];

const CHAR = 7.2;
const ROW = 20;
const HEADER = 30;
const GAP_X = 28;
const GAP_Y = 64;
const PAD = 20;
const TITLE = 26;
const MARGIN = 24;

export function layout(view: View, after: MapModel, before?: MapModel): Scene {
    switch (view) {
        case "architecture": return architecture(after, before);
        case "data": return data(after, before);
        case "pages": return pages(after, before);
        case "api": return api(after, before);
    }
}

/** `added`/`removed` from membership; `changed` when `same` says the contents differ. */
function statusOf(inAfter: boolean, inBefore: boolean, hasBefore: boolean, same = true): Status {
    if (!hasBefore) return "same";
    if (!inBefore) return "added";
    if (!inAfter) return "removed";
    return same ? "same" : "changed";
}

function union<T>(a: Iterable<T>, b: Iterable<T> = []) {
    return [...new Set([...a, ...b])];
}

function width(texts: string[], minimum = 120) {
    return Math.max(minimum, Math.ceil(Math.max(0, ...texts.map(t => t.length)) * CHAR) + 28);
}

/** Findings that point at `file` (layer violations name the file). */
function findingsFor(model: MapModel, test: (subject: string) => boolean) {
    return model.findings.filter(f => test(f.subject)).map(f => `${f.kind}: ${f.detail}`);
}

/**
 * Longest-path layering: every node sits below all of its parents. `parents`
 * maps a node to the nodes that point at it. Cycles are cut by bounding the
 * number of relaxation rounds.
 */
function ranks(ids: string[], parents: Map<string, string[]>) {
    const rank = new Map(ids.map(id => [id, 0]));
    for (let round = 0; round < ids.length; round++) {
        let moved = false;
        for (const id of ids) {
            const wanted = Math.max(0, ...(parents.get(id) ?? []).filter(p => rank.has(p) && p !== id).map(p => rank.get(p)! + 1));
            if (wanted > rank.get(id)! && wanted < ids.length) { rank.set(id, wanted); moved = true; }
        }
        if (!moved) break;
    }
    return rank;
}

/** Orders each layer alphabetically, then once by the mean position of its parents. */
function order(ids: string[], rank: Map<string, number>, parents: Map<string, string[]>) {
    const layers: string[][] = [];
    for (const id of [...ids].sort()) (layers[rank.get(id)!] ??= []).push(id);
    const position = new Map<string, number>();
    layers.forEach((layer, index) => {
        if (index > 0) {
            const score = (id: string) => {
                const placed = (parents.get(id) ?? []).filter(p => position.has(p)).map(p => position.get(p)!);
                return placed.length ? placed.reduce((a, b) => a + b, 0) / placed.length : Number.MAX_SAFE_INTEGER;
            };
            layer.sort((a, b) => score(a) - score(b) || a.localeCompare(b));
        }
        layer.forEach((id, i) => position.set(id, i));
    });
    return layers.filter(Boolean);
}

/** Places sized nodes layer by layer, centered, from (x0, y0). Returns the block size. */
function place(layers: string[][], nodes: Map<string, SceneNode>, x0: number, y0: number) {
    const widths = layers.map(layer => layer.reduce((sum, id) => sum + nodes.get(id)!.w, 0) + GAP_X * (layer.length - 1));
    const total = Math.max(0, ...widths);
    let y = y0;
    layers.forEach((layer, index) => {
        let x = x0 + (total - widths[index]) / 2;
        const height = Math.max(...layer.map(id => nodes.get(id)!.h));
        for (const id of layer) {
            const node = nodes.get(id)!;
            node.x = x;
            node.y = y;
            x += node.w + GAP_X;
        }
        y += height + GAP_Y;
    });
    return { w: total, h: y - y0 - GAP_Y };
}

function finish(nodes: SceneNode[], edges: SceneEdge[], groups: SceneGroup[], empty: string): Scene {
    const right = Math.max(0, ...nodes.map(n => n.x + n.w), ...groups.map(g => g.x + g.w));
    const bottom = Math.max(0, ...nodes.map(n => n.y + n.h), ...groups.map(g => g.y + g.h));
    const ids = new Set(nodes.map(n => n.id).concat(groups.map(g => g.id)));
    return {
        nodes, groups, edges: edges.filter(e => ids.has(e.from) && ids.has(e.to)),
        width: right + MARGIN, height: bottom + MARGIN, empty: nodes.length ? undefined : empty
    };
}

function packageOf(module: string, all: string[]) {
    const slash = module.indexOf("/");
    if (slash > 0) return module.slice(0, slash);
    return all.some(other => other.startsWith(module + "/")) ? module : "";
}

function architecture(after: MapModel, before?: MapModel): Scene {
    const modules = union(Object.keys(after.modules), before ? Object.keys(before.modules) : []).sort();
    const depsOf = (model: MapModel | undefined, module: string) => new Set(model?.modules[module] ?? []);
    const nodes = new Map<string, SceneNode>();
    const edges: SceneEdge[] = [];
    const files = { ...before?.files, ...after.files };
    for (const module of modules) {
        const now = depsOf(after, module);
        const then = depsOf(before, module);
        const same = now.size === then.size && [...now].every(d => then.has(d));
        const moduleFiles = Object.keys(files).filter(f => files[f] === module);
        nodes.set("m:" + module, {
            id: "m:" + module, kind: "module", label: module, x: 0, y: 0, w: width([module], 110), h: 40,
            detail: `${moduleFiles.length} file${moduleFiles.length === 1 ? "" : "s"}`,
            status: statusOf(module in after.modules, !!before && module in before.modules, !!before, same),
            findings: findingsFor(after, subject => moduleFiles.includes(subject))
        });
        for (const dependency of union(now, then).sort()) {
            const status = statusOf(now.has(dependency), then.has(dependency), !!before);
            if (dependency === "database") edges.push({ from: "m:" + module, to: "db", status, style: "db" });
            else if (dependency.endsWith(" (HTTP)")) edges.push({ from: "m:" + module, to: "pkg:" + dependency.slice(0, -7), status, style: "http" });
            else edges.push({ from: "m:" + module, to: "m:" + dependency, status, style: "dep" });
        }
    }
    // One box per package, side by side; clients (packages calling others over HTTP) first.
    const packages = new Map<string, string[]>();
    for (const module of modules) {
        const name = packageOf(module, modules);
        packages.set(name, [...(packages.get(name) ?? []), module]);
    }
    const isClient = (name: string) => (packages.get(name) ?? []).some(m => edges.some(e => e.from === "m:" + m && e.style === "http"));
    const names = [...packages.keys()].sort((a, b) => Number(isClient(b)) - Number(isClient(a)) || a.localeCompare(b));
    const groups: SceneGroup[] = [];
    let x = MARGIN;
    for (const name of names) {
        const members = packages.get(name)!.map(m => "m:" + m);
        const parents = new Map<string, string[]>();
        for (const edge of edges) {
            if (edge.style === "dep" && members.includes(edge.from) && members.includes(edge.to)) {
                parents.set(edge.to, [...(parents.get(edge.to) ?? []), edge.from]);
            }
        }
        const layers = order(members, ranks(members, parents), parents);
        const size = place(layers, nodes, x + PAD, MARGIN + TITLE + PAD);
        const groupModules = packages.get(name)!;
        const inAfter = groupModules.some(m => m in after.modules);
        const inBefore = !!before && groupModules.some(m => m in before.modules);
        groups.push({
            id: "pkg:" + name, label: name || after.root || "project", x, y: MARGIN,
            w: size.w + 2 * PAD, h: size.h + TITLE + 2 * PAD, status: statusOf(inAfter, inBefore, !!before)
        });
        x += size.w + 2 * PAD + GAP_X * 2;
    }
    const all = [...nodes.values()];
    if (edges.some(e => e.style === "db")) {
        const users = edges.filter(e => e.style === "db").map(e => nodes.get(e.from)!).filter(Boolean);
        const center = users.reduce((sum, n) => sum + n.x + n.w / 2, 0) / Math.max(1, users.length);
        const bottom = Math.max(...groups.map(g => g.y + g.h));
        const status: Status = edges.filter(e => e.style === "db").every(e => e.status === "added") && before ? "added" : "same";
        all.push({ id: "db", kind: "database", label: "database", x: center - 60, y: bottom + GAP_Y, w: 120, h: 48, status });
    }
    return finish(all, edges, groups, "No modules found.");
}

function data(after: MapModel, before?: MapModel): Scene {
    const names = union(Object.keys(after.tables), before ? Object.keys(before.tables) : []).sort();
    const newRenames = (after.renames ?? []).filter(r => !(before?.renames ?? []).some(o => o.table === r.table && o.from === r.from && o.to === r.to && o.evidence === r.evidence));
    const nodes = new Map<string, SceneNode>();
    const rowIndex = new Map<string, number>();
    for (const name of names) {
        const now = after.tables[name]?.columns ?? [];
        const then = before?.tables[name]?.columns ?? [];
        const rows: Row[] = [];
        const columnNames = union(now.map(c => c.name), then.map(c => c.name));
        for (const column of columnNames) {
            const current = now.find(c => c.name === column);
            const previous = then.find(c => c.name === column);
            const renamed = before ? newRenames.find(r => r.table === name && r.to === column) : undefined;
            if (!current && before && newRenames.some(r => r.table === name && r.from === column)) continue;
            const column_ = current ?? previous!;
            const typeChanged = !!current && !!previous && current.type !== previous.type;
            let status = statusOf(!!current, !!previous, !!before, !typeChanged);
            if (renamed) status = "changed";
            rows.push({
                text: `${column}  ${column_.type}${column_.optional ? "?" : ""}`, status,
                note: renamed ? `renamed from ${renamed.from}` : typeChanged ? `was ${previous!.type}` : undefined
            });
            rowIndex.set(`${name}.${column}`, rows.length - 1);
        }
        const tableStatus = statusOf(name in after.tables, !!before && name in before.tables, !!before, rows.every(r => r.status === "same"));
        nodes.set("t:" + name, {
            id: "t:" + name, kind: "table", label: name, rows, status: tableStatus,
            file: after.tables[name]?.file || before?.tables[name]?.file,
            x: 0, y: 0, w: width([name, ...rows.map(r => r.text + (r.note ? "  · " + r.note : ""))], 150), h: HEADER + rows.length * ROW + 6
        });
    }
    const relations = union([...after.relations, ...(before?.relations ?? [])].map(r => JSON.stringify([r.from, r.to])))
        .map(key => JSON.parse(key) as [string, string]);
    const edges: SceneEdge[] = [];
    const parents = new Map<string, string[]>();
    for (const [from, to] of relations) {
        const [fromTable] = from.split(".");
        const [toTable] = to.split(".");
        const inAfter = after.relations.some(r => r.from === from && r.to === to);
        const inBefore = !!before?.relations.some(r => r.from === from && r.to === to);
        if (!nodes.has("t:" + fromTable) || !nodes.has("t:" + toTable)) continue;
        // Referenced tables go above the tables that reference them.
        parents.set("t:" + fromTable, [...(parents.get("t:" + fromTable) ?? []), "t:" + toTable]);
        edges.push({
            from: "t:" + fromTable, to: "t:" + toTable, fromRow: rowIndex.get(from), toRow: rowIndex.get(to),
            status: statusOf(inAfter, inBefore, !!before), style: "fk"
        });
    }
    const ids = [...nodes.keys()];
    const layers = order(ids, ranks(ids, parents), parents);
    const size = place(layers, nodes, MARGIN, MARGIN);
    const enumNames = union(Object.keys(after.enums), before ? Object.keys(before.enums) : []).sort();
    const enums: SceneNode[] = [];
    let x = MARGIN;
    for (const name of enumNames) {
        const values = after.enums[name] ?? before?.enums[name] ?? [];
        const rows = values.map(v => ({
            text: v, status: statusOf(!!after.enums[name]?.includes(v), !!before?.enums[name]?.includes(v), !!before && !!before.enums[name])
        }));
        const node: SceneNode = {
            id: "e:" + name, kind: "enum", label: name, detail: "enum", rows,
            status: statusOf(name in after.enums, !!before && name in before.enums, !!before, rows.every(r => r.status === "same")),
            x, y: MARGIN + (ids.length ? size.h + GAP_Y : 0), w: width([name + "  enum", ...values], 110), h: HEADER + rows.length * ROW + 6
        };
        enums.push(node);
        x += node.w + GAP_X;
    }
    return finish([...nodes.values(), ...enums], edges, [], "No database schema found (Prisma schema or SQL migrations).");
}

function pages(after: MapModel, before?: MapModel): Scene {
    const paths = union(after.pages.map(p => p.path), before?.pages.map(p => p.path)).sort();
    const key = (n: { from: string; to: string }) => n.from + "\u0000" + n.to;
    const links = new Map<string, { from: string; to: string }>();
    for (const link of [...after.navigation, ...(before?.navigation ?? [])]) links.set(key(link), link);
    const linkStatus = (link: { from: string; to: string }) =>
        statusOf(after.navigation.some(n => key(n) === key(link)), !!before?.navigation.some(n => key(n) === key(link)), !!before);
    const isLayout = (from: string) => from.startsWith("layout");
    const nodes = new Map<string, SceneNode>();
    const orphans = new Set(after.findings.filter(f => f.kind === "orphan-page").map(f => f.subject));
    for (const path of paths) {
        const page = after.pages.find(p => p.path === path) ?? before!.pages.find(p => p.path === path)!;
        nodes.set("p:" + path, {
            id: "p:" + path, kind: "page", label: path, detail: page.file.split("/").slice(-2).join("/"), file: page.file,
            status: statusOf(after.pages.some(p => p.path === path), !!before?.pages.some(p => p.path === path), !!before),
            x: 0, y: 0, w: width([path, page.file.split("/").slice(-2).join("/")], 120), h: 46,
            findings: orphans.has(path) ? ["orphan-page: no link reaches this page"] : []
        });
    }
    // Layouts link to many pages: show their links as rows instead of edges.
    const layoutLinks = [...links.values()].filter(l => isLayout(l.from));
    const layouts = union(layoutLinks.map(l => l.from)).sort();
    const layoutNodes: SceneNode[] = layouts.map(name => {
        const rows = layoutLinks.filter(l => l.from === name).sort((a, b) => a.to.localeCompare(b.to)).map(l => ({ text: "→ " + l.to, status: linkStatus(l) }));
        return {
            id: "layout:" + name, kind: "layout", label: name, detail: "navigation on every page", rows, x: 0, y: 0,
            w: width([name + "    navigation on every page", ...rows.map(r => r.text)], 150), h: HEADER + rows.length * ROW + 6,
            status: rows.every(r => r.status === "added") && before ? "added" : rows.every(r => r.status === "same") ? "same" : "changed"
        };
    });
    const edges: SceneEdge[] = [...links.values()].filter(l => !isLayout(l.from))
        .map(l => ({ from: "p:" + l.from, to: "p:" + l.to, status: linkStatus(l), style: "nav" as const }));
    const parents = new Map<string, string[]>();
    for (const edge of edges) if (edge.from !== edge.to) parents.set(edge.to, [...(parents.get(edge.to) ?? []), edge.from]);
    // Depth from the home page; pages in the layout navigation start one level down.
    const depth = new Map<string, number>();
    const queue: string[] = [];
    if (nodes.has("p:/")) { depth.set("p:/", 0); queue.push("p:/"); }
    for (const link of layoutLinks) {
        const id = "p:" + link.to;
        if (nodes.has(id) && !depth.has(id)) { depth.set(id, 1); queue.push(id); }
    }
    while (queue.length) {
        const id = queue.shift()!;
        for (const edge of edges.filter(e => e.from === id)) {
            if (!depth.has(edge.to)) { depth.set(edge.to, depth.get(id)! + 1); queue.push(edge.to); }
        }
    }
    const reached = [...nodes.keys()].filter(id => depth.has(id));
    const unreached = [...nodes.keys()].filter(id => !depth.has(id));
    const layers = order(reached, depth, parents);
    const top = MARGIN + (layoutNodes.length ? Math.max(...layoutNodes.map(n => n.h)) + GAP_Y : 0);
    const size = place(layers, nodes, MARGIN, top);
    let x = MARGIN;
    for (const node of layoutNodes) { node.x = x; node.y = MARGIN; x += node.w + GAP_X; }
    const groups: SceneGroup[] = [];
    if (unreached.length) {
        const gx = MARGIN + Math.max(size.w, x - MARGIN) + GAP_X * 2;
        const inner = place(unreached.sort().map(id => [id]), nodes, gx + PAD, top + TITLE + PAD);
        groups.push({ id: "unreached", label: "Not linked", x: gx, y: top, w: inner.w + 2 * PAD, h: inner.h + TITLE + 2 * PAD, status: "same" });
    }
    return finish([...layoutNodes, ...nodes.values()], edges, groups, "No pages found (Next.js app/ or pages/).");
}

function api(after: MapModel, before?: MapModel): Scene {
    const files = { ...before?.files, ...after.files };
    const moduleOf = (file: string) => files[file] ?? file.split("/").slice(0, -1).join("/");
    const routeKey = (r: { method: string; path: string }) => `${r.method} ${r.path}`;
    const routes = new Map<string, MapModel["routes"][number]>();
    for (const route of [...(before?.routes ?? []), ...after.routes]) routes.set(routeKey(route), route);
    const called = (model: MapModel | undefined, key: string) => !!model?.clientCalls.some(c => c.route === key);
    // Route modules on the right, one node each with a row per route.
    const byModule = new Map<string, string[]>();
    for (const [key, route] of routes) byModule.set(moduleOf(route.file), [...(byModule.get(moduleOf(route.file)) ?? []), key]);
    const rowOf = new Map<string, [string, number]>();
    const servers: SceneNode[] = [...byModule.keys()].sort().map(module => {
        const keys = byModule.get(module)!.sort((a, b) => routes.get(a)!.path.localeCompare(routes.get(b)!.path) || a.localeCompare(b));
        const rows: Row[] = keys.map((key, index) => {
            rowOf.set(key, ["r:" + module, index]);
            const now = after.routes.find(r => routeKey(r) === key);
            const then = before?.routes.find(r => routeKey(r) === key);
            const route = routes.get(key)!;
            return {
                text: `${route.method.padEnd(6)} ${route.path}  → ${route.handler}`,
                status: statusOf(!!now, !!then, !!before, !now || !then || now.handler === then.handler),
                note: now && !called(after, key) ? "no client call" : undefined
            };
        });
        const file = routes.get(keys[0])!.file;
        return {
            id: "r:" + module, kind: "routes", label: module, rows, file, x: 0, y: 0, w: width([module, ...rows.map(r => r.text + (r.note ? "  · " + r.note : ""))], 200),
            h: HEADER + rows.length * ROW + 6,
            status: rows.every(r => r.status === "added") && before ? "added" : rows.every(r => r.status === "removed") && before ? "removed"
                : rows.every(r => r.status === "same") ? "same" : "changed"
        };
    });
    // Client modules on the left, an edge per (module, route) pair.
    const calls = new Map<string, { module: string; route: string; file: string }>();
    for (const call of [...(before?.clientCalls ?? []), ...after.clientCalls]) {
        if (call.route) calls.set(moduleOf(call.file) + "\u0000" + call.route, { module: moduleOf(call.file), route: call.route, file: call.file });
    }
    const clientModules = union([...calls.values()].map(c => c.module)).sort();
    const clients: SceneNode[] = clientModules.map(module => ({
        id: "c:" + module, kind: "client", label: module, detail: "client", x: 0, y: 0, w: width([module], 120), h: 40,
        file: [...calls.values()].find(c => c.module === module)?.file,
        status: statusOf(after.clientCalls.some(c => c.route && moduleOf(c.file) === module), !!before?.clientCalls.some(c => c.route && moduleOf(c.file) === module), !!before)
    }));
    const edges: SceneEdge[] = [];
    for (const call of calls.values()) {
        const target = rowOf.get(call.route);
        if (!target) continue;
        const inAfter = after.clientCalls.some(c => c.route === call.route && moduleOf(c.file) === call.module);
        const inBefore = !!before?.clientCalls.some(c => c.route === call.route && moduleOf(c.file) === call.module);
        edges.push({ from: "c:" + call.module, to: target[0], toRow: target[1], status: statusOf(inAfter, inBefore, !!before), style: "call" });
    }
    const clientWidth = Math.max(0, ...clients.map(n => n.w));
    let y = MARGIN;
    for (const node of servers) { node.x = MARGIN + (clients.length ? clientWidth + 160 : 0); node.y = y; y += node.h + GAP_X; }
    const serverHeight = y - MARGIN;
    const clientHeight = clients.reduce((sum, n) => sum + n.h + GAP_X, 0);
    let cy = MARGIN + Math.max(0, (serverHeight - clientHeight) / 2);
    for (const node of clients) { node.x = MARGIN; node.y = cy; cy += node.h + GAP_X; }
    return finish([...clients, ...servers], edges, [], "No HTTP routes found.");
}

/** Scene node ids that contain `file`, in every view. */
export function nodesForFile(model: MapModel, file: string): string[] {
    const ids: string[] = [];
    const module = model.files?.[file];
    if (module) ids.push("m:" + module, "c:" + module);
    if (model.routes.some(r => r.file === file) && module) ids.push("r:" + module);
    for (const page of model.pages) if (page.file === file) ids.push("p:" + page.path);
    for (const [name, table] of Object.entries(model.tables)) if (table.file === file) ids.push("t:" + name);
    for (const name of Object.keys(model.enums)) if (Object.values(model.tables).some(t => t.file === file)) ids.push("e:" + name);
    return ids;
}
