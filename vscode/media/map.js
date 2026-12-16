// Melopita map webview: draws the scenes computed by the extension (map-layout.ts)
// as SVG. Layout happens in the extension; this script only renders, pans,
// zooms and reports clicks.
(function () {
    const vscode = acquireVsCodeApi();
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.getElementById("canvas");
    const viewport = document.getElementById("viewport");
    const tabs = document.getElementById("tabs");
    const compare = document.getElementById("compare");
    const rootSelect = document.getElementById("root");
    const info = document.getElementById("info");
    const empty = document.getElementById("empty");
    const summary = document.getElementById("summary");
    let state = vscode.getState() || {};
    let scene;
    let transform = { x: 0, y: 0, k: 1 };
    let fitted = "";
    const active = new Map(); // node id -> timeout

    function el(name, attributes, parent) {
        const node = document.createElementNS(NS, name);
        for (const [key, value] of Object.entries(attributes || {})) if (value !== undefined) node.setAttribute(key, String(value));
        if (parent) parent.appendChild(node);
        return node;
    }
    function text(parent, x, y, content, cls) {
        const node = el("text", { x, y, class: cls }, parent);
        node.textContent = content;
        return node;
    }
    function title(parent, content) {
        if (!content) return;
        el("title", {}, parent).textContent = content;
    }

    function anchor(node, row, side) {
        if (row === undefined || !node.rows) return null;
        const y = node.y + 30 + row * 20 + 10;
        return { x: side === "left" ? node.x : node.x + node.w, y };
    }

    /** Whether a cubic Bézier (four points) passes through a node's box. */
    function crosses(points, node) {
        for (let i = 1; i < 24; i++) {
            const t = i / 24, u = 1 - t;
            const x = u * u * u * points[0][0] + 3 * u * u * t * points[1][0] + 3 * u * t * t * points[2][0] + t * t * t * points[3][0];
            const y = u * u * u * points[0][1] + 3 * u * u * t * points[1][1] + 3 * u * t * t * points[2][1] + t * t * t * points[3][1];
            if (x > node.x - 4 && x < node.x + node.w + 4 && y > node.y - 4 && y < node.y + node.h + 4) return true;
        }
        return false;
    }

    function edgePath(edge, byId) {
        const a = byId.get(edge.from);
        const b = byId.get(edge.to);
        if (!a || !b) return null;
        // Boxes stacked on top of each other: leave and enter on the same
        // side, bulging outward, instead of cutting through what lies between.
        const stacked = a.x < b.x + b.w && b.x < a.x + a.w;
        if (stacked && (edge.fromRow !== undefined || edge.toRow !== undefined)) {
            const side = (a.x + a.w / 2 + b.x + b.w / 2) / 2 < scene.width / 2 ? "left" : "right";
            const start = anchor(a, edge.fromRow, side) || { x: side === "left" ? a.x : a.x + a.w, y: a.y + 15 };
            const end = anchor(b, edge.toRow, side) || { x: side === "left" ? b.x : b.x + b.w, y: b.y + 15 };
            const out = (side === "left" ? -1 : 1) * (36 + Math.abs(end.y - start.y) * 0.12);
            const edgeX = side === "left" ? Math.min(start.x, end.x) : Math.max(start.x, end.x);
            return `M${start.x},${start.y} C${edgeX + out},${start.y} ${edgeX + out},${end.y} ${end.x},${end.y}`;
        }
        const rowA = anchor(a, edge.fromRow, b.x + b.w / 2 < a.x + a.w / 2 ? "left" : "right");
        const rowB = anchor(b, edge.toRow, a.x + a.w / 2 < b.x + b.w / 2 ? "left" : "right");
        if (rowA || rowB || edge.style === "call") {
            // Side to side, for rows (columns, routes).
            const leftToRight = a.x + a.w / 2 <= b.x + b.w / 2;
            const start = rowA || { x: leftToRight ? a.x + a.w : a.x, y: a.y + a.h / 2 };
            const end = rowB || { x: leftToRight ? b.x : b.x + b.w, y: b.y + Math.min(b.h / 2, 20) };
            const bend = Math.max(40, Math.abs(end.x - start.x) / 2);
            const sameSide = (rowA && rowB) && Math.abs(start.x - end.x) < 40;
            const d1 = sameSide ? -bend : (start.x <= end.x ? bend : -bend);
            const d2 = sameSide ? -bend : (start.x <= end.x ? -bend : bend);
            return `M${start.x},${start.y} C${start.x + d1},${start.y} ${end.x + d2},${end.y} ${end.x},${end.y}`;
        }
        // Top to bottom between boxes.
        const down = a.y + a.h <= b.y;
        const up = b.y + b.h <= a.y;
        if (down || up) {
            const sx = a.x + a.w / 2, sy = down ? a.y + a.h : a.y;
            const ex = b.x + b.w / 2, ey = down ? b.y : b.y + b.h;
            const bend = Math.max(24, Math.abs(ey - sy) / 2) * (down ? 1 : -1);
            const curve = [[sx, sy], [sx, sy + bend], [ex, ey - bend], [ex, ey]];
            const blockers = scene.nodes.filter(n => n !== a && n !== b && crosses(curve, n));
            if (!blockers.length) return `M${sx},${sy} C${sx},${sy + bend} ${ex},${ey - bend} ${ex},${ey}`;
            // Something sits in the way: leave through the empty gap below the
            // node, run down a vertical lane clear of every node in between,
            // and come back in through the gap above the target.
            const top = Math.min(sy, ey), bottom = Math.max(sy, ey);
            const between = scene.nodes.filter(n => n !== a && n !== b && n.y < bottom && n.y + n.h > top);
            const clear = x => between.every(n => x < n.x - 10 || x > n.x + n.w + 10);
            let lane;
            for (const blocking of [blockers, between]) {
                const options = [Math.min(...blocking.map(n => n.x)) - 16, Math.max(...blocking.map(n => n.x + n.w)) + 16].filter(clear);
                if (options.length) { lane = options.sort((p, q) => Math.abs(p - sx) + Math.abs(p - ex) - Math.abs(q - sx) - Math.abs(q - ex))[0]; break; }
            }
            if (lane === undefined) return `M${sx},${sy} C${sx},${sy + bend} ${ex},${ey - bend} ${ex},${ey}`;
            const dir = down ? 1 : -1;
            return `M${sx},${sy} C${sx},${sy + 18 * dir} ${lane},${sy + 8 * dir} ${lane},${sy + 30 * dir} L${lane},${ey - 30 * dir} C${lane},${ey - 8 * dir} ${ex},${ey - 18 * dir} ${ex},${ey}`;
        }
        const right = a.x + a.w <= b.x;
        const sx = right ? a.x + a.w : a.x, sy = a.y + a.h / 2;
        const ex = right ? b.x : b.x + b.w, ey = b.y + b.h / 2;
        const bend = Math.max(30, Math.abs(ex - sx) / 2) * (right ? 1 : -1);
        return `M${sx},${sy} C${sx + bend},${sy} ${ex - bend},${ey} ${ex},${ey}`;
    }

    function render() {
        viewport.replaceChildren();
        if (!scene) return;
        empty.textContent = scene.empty || "";
        empty.hidden = !scene.empty;
        const byId = new Map();
        for (const group of scene.groups) byId.set(group.id, group);
        for (const node of scene.nodes) byId.set(node.id, node);
        const groupLayer = el("g", {}, viewport);
        const edgeLayer = el("g", {}, viewport);
        const nodeLayer = el("g", {}, viewport);
        for (const group of scene.groups) {
            const g = el("g", { class: `group status-${group.status}` }, groupLayer);
            el("rect", { x: group.x, y: group.y, width: group.w, height: group.h, rx: 10 }, g);
            text(g, group.x + 12, group.y + 18, group.label, "group-label");
        }
        for (const edge of scene.edges) {
            const d = edgePath(edge, byId);
            if (!d) continue;
            el("path", { d, class: `edge edge-${edge.style} status-${edge.status}`, "marker-end": `url(#arrow-${edge.status})` }, edgeLayer);
        }
        for (const node of scene.nodes) {
            const g = el("g", { class: `node node-${node.kind} status-${node.status}${node.file ? " clickable" : ""}`, "data-id": node.id }, nodeLayer);
            title(g, [node.label, node.detail, node.file, ...(node.findings || []), node.status !== "same" ? node.status : ""].filter(Boolean).join("\n"));
            if (node.kind === "database") {
                const rx = node.w / 2, ry = 8;
                el("path", {
                    class: "shape",
                    d: `M${node.x},${node.y + ry} a${rx},${ry} 0 1,0 ${node.w},0 a${rx},${ry} 0 1,0 ${-node.w},0 v${node.h - 2 * ry} a${rx},${ry} 0 0,0 ${node.w},0 v${-(node.h - 2 * ry)}`
                }, g);
                text(g, node.x + node.w / 2, node.y + node.h / 2 + 8, node.label, "label center");
            } else {
                el("rect", { class: "shape", x: node.x, y: node.y, width: node.w, height: node.h, rx: node.kind === "page" ? 14 : 6 }, g);
                if (node.rows) {
                    el("line", { class: "divider", x1: node.x, y1: node.y + 26, x2: node.x + node.w, y2: node.y + 26 }, g);
                    text(g, node.x + 10, node.y + 18, node.label, "label");
                    if (node.detail) text(g, node.x + node.w - 10, node.y + 18, node.detail, "detail end");
                    node.rows.forEach((row, index) => {
                        const y = node.y + 30 + index * 20;
                        if (row.status !== "same") el("rect", { class: `row-bg status-${row.status}`, x: node.x + 1, y, width: node.w - 2, height: 20 }, g);
                        const t = text(g, node.x + 10, y + 14, row.text, `row status-${row.status}`);
                        if (row.note) {
                            const note = el("tspan", { class: "note" }, t);
                            note.textContent = "  · " + row.note;
                        }
                    });
                } else {
                    text(g, node.x + node.w / 2, node.y + (node.detail ? 18 : 25), node.label, "label center");
                    if (node.detail) text(g, node.x + node.w / 2, node.y + 34, node.detail, "detail center");
                }
            }
            if (node.findings && node.findings.length) {
                const badge = el("g", { class: "finding" }, g);
                el("circle", { cx: node.x + node.w, cy: node.y, r: 9 }, badge);
                text(badge, node.x + node.w, node.y + 4, "!", "center");
                title(badge, node.findings.join("\n"));
            }
            if (node.file) g.addEventListener("click", () => vscode.postMessage({ type: "open", file: node.file }));
        }
        for (const [id] of active) mark(id, true);
        applyTransform();
    }

    function mark(id, on, agent) {
        const node = viewport.querySelector(`[data-id="${CSS.escape(id)}"]`);
        if (!node) return;
        node.classList.toggle("active", on);
        if (agent) node.dataset.agent = agent;
    }

    function applyTransform() {
        viewport.setAttribute("transform", `translate(${transform.x},${transform.y}) scale(${transform.k})`);
    }
    function fit() {
        if (!scene) return;
        const box = svg.getBoundingClientRect();
        const k = Math.min(1.2, Math.max(0.2, Math.min(box.width / scene.width, box.height / scene.height)));
        transform = { k, x: (box.width - scene.width * k) / 2, y: Math.max(0, (box.height - scene.height * k) / 2) };
        applyTransform();
    }

    let drag;
    svg.addEventListener("pointerdown", event => {
        if (event.target.closest(".clickable")) return;
        drag = { x: event.clientX - transform.x, y: event.clientY - transform.y };
        svg.setPointerCapture(event.pointerId);
        svg.classList.add("dragging");
    });
    svg.addEventListener("pointermove", event => {
        if (!drag) return;
        transform.x = event.clientX - drag.x;
        transform.y = event.clientY - drag.y;
        applyTransform();
    });
    svg.addEventListener("pointerup", () => { drag = undefined; svg.classList.remove("dragging"); });
    svg.addEventListener("wheel", event => {
        event.preventDefault();
        const box = svg.getBoundingClientRect();
        const px = event.clientX - box.left, py = event.clientY - box.top;
        const k = Math.min(3, Math.max(0.15, transform.k * Math.exp(-event.deltaY * 0.0015)));
        transform.x = px - (px - transform.x) * (k / transform.k);
        transform.y = py - (py - transform.y) * (k / transform.k);
        transform.k = k;
        applyTransform();
    }, { passive: false });
    document.getElementById("fit").addEventListener("click", fit);
    document.getElementById("refresh").addEventListener("click", () => vscode.postMessage({ type: "refresh" }));
    compare.addEventListener("change", () => vscode.postMessage({ type: "group", id: compare.value }));
    rootSelect.addEventListener("change", () => vscode.postMessage({ type: "root", root: rootSelect.value }));

    function option(parent, value, label, selected) {
        const o = document.createElement("option");
        o.value = value;
        o.textContent = label;
        o.selected = selected;
        parent.appendChild(o);
    }

    window.addEventListener("message", ({ data }) => {
        if (data.type === "state") {
            scene = data.scene;
            tabs.replaceChildren();
            for (const view of data.views) {
                const button = document.createElement("button");
                button.textContent = view.label;
                button.className = view.id === data.view ? "tab selected" : "tab";
                button.addEventListener("click", () => vscode.postMessage({ type: "view", view: view.id }));
                tabs.appendChild(button);
            }
            compare.replaceChildren();
            option(compare, "", "Current structure", !data.group);
            for (const group of data.groups) option(compare, group.id, `${group.title} — ${group.summary}`, group.id === data.group);
            rootSelect.replaceChildren();
            for (const root of data.roots) option(rootSelect, root.id, root.name, root.id === data.root);
            rootSelect.hidden = data.roots.length < 2;
            summary.textContent = data.summary || "";
            summary.hidden = !data.summary;
            info.textContent = data.info || "";
            render();
            const key = data.root + "|" + data.view + "|" + data.group;
            if (key !== fitted) { fitted = key; fit(); }
            state = { view: data.view, group: data.group };
            vscode.setState(state);
        } else if (data.type === "activity") {
            for (const id of data.ids) {
                clearTimeout(active.get(id));
                mark(id, true, data.agent);
                active.set(id, setTimeout(() => { active.delete(id); mark(id, false); }, 8000));
            }
        }
    });
    window.addEventListener("resize", () => { if (scene) applyTransform(); });
    vscode.postMessage({ type: "ready", state });
})();
