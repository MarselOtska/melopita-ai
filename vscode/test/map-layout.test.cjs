const { test } = require("node:test");
const assert = require("node:assert/strict");
const { layout, nodesForFile, VIEWS } = require("../out/map-layout");

function model(overrides = {}) {
    return {
        root: "shop",
        modules: { "api": ["api/cart"], "api/cart": ["api/prisma"], "api/prisma": ["database"], "web/app": ["web/lib"], "web/lib": ["api (HTTP)"] },
        pages: [{ path: "/", file: "web/app/page.tsx" }, { path: "/cart", file: "web/app/cart/page.tsx" }],
        navigation: [{ from: "layout", to: "/cart", via: "web/components/Nav.tsx" }, { from: "/", to: "/cart", via: "web/app/page.tsx" }],
        routes: [
            { method: "GET", path: "/cart", handler: "CartController.get", file: "api/src/cart/cart.controller.ts", source: "scan" },
            { method: "DELETE", path: "/cart/items/:id", handler: "CartController.remove", file: "api/src/cart/cart.controller.ts", source: "scan" }
        ],
        clientCalls: [{ file: "web/lib/api.ts", line: 3, method: "GET", path: "/cart", route: "GET /cart" }],
        tables: {
            User: { columns: [{ name: "id", type: "Int" }], source: "prisma", file: "api/prisma/schema.prisma" },
            Cart: { columns: [{ name: "id", type: "Int" }, { name: "userId", type: "Int" }, { name: "price", type: "Int" }], source: "prisma", file: "api/prisma/schema.prisma" }
        },
        enums: {},
        relations: [{ from: "Cart.userId", to: "User.id" }],
        findings: [],
        files: { "web/app/page.tsx": "web/app", "web/app/cart/page.tsx": "web/app", "web/lib/api.ts": "web/lib", "api/src/cart/cart.controller.ts": "api/cart" },
        ...overrides
    };
}

function overlaps(scene) {
    const boxes = scene.nodes;
    for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i], b = boxes[j];
        if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) return `${a.id} overlaps ${b.id}`;
    }
}

test("every view is deterministic and has no overlapping nodes", () => {
    for (const view of VIEWS) {
        const first = layout(view, model());
        assert.deepEqual(layout(view, model()), first, view);
        assert.equal(overlaps(first), undefined, view);
        assert.ok(first.nodes.length > 0, view);
        assert.ok(first.nodes.every(n => n.status === "same"), "without a before model nothing is a change");
        for (const edge of first.edges) {
            const ids = new Set([...first.nodes.map(n => n.id), ...first.groups.map(g => g.id)]);
            assert.ok(ids.has(edge.from) && ids.has(edge.to), `${view} edge ${edge.from} -> ${edge.to}`);
        }
    }
});

test("architecture groups modules by package and points dependents above dependencies", () => {
    const scene = layout("architecture", model());
    const node = id => scene.nodes.find(n => n.id === id);
    assert.deepEqual(scene.groups.map(g => g.label), ["web", "api"], "the HTTP client package comes first");
    assert.ok(node("m:api").y < node("m:api/cart").y && node("m:api/cart").y < node("m:api/prisma").y);
    assert.ok(node("db").y > node("m:api/prisma").y);
    assert.ok(scene.edges.some(e => e.from === "m:web/lib" && e.to === "pkg:api" && e.style === "http"));
});

test("a diff keeps removed elements in place and marks what changed", () => {
    const before = model();
    const after = model({
        modules: { ...before.modules, "web/app": ["web/lib", "database"], "api/orders": ["api/prisma"] },
        routes: before.routes.slice(0, 1),
        tables: { ...before.tables, Cart: { ...before.tables.Cart, columns: [{ name: "id", type: "Int" }, { name: "userId", type: "Int" }, { name: "priceCents", type: "Int" }] } },
        renames: [{ table: "Cart", from: "price", to: "priceCents", evidence: "m.sql" }],
        pages: [...before.pages, { path: "/admin", file: "web/app/admin/page.tsx" }],
        findings: [{ kind: "orphan-page", severity: "low", subject: "/admin", detail: "" },
            { kind: "layer-violation", severity: "high", subject: "web/app/admin/page.tsx", detail: "web/app reaches the database" }],
        files: { ...before.files, "web/app/admin/page.tsx": "web/app" }
    });
    const arch = layout("architecture", after, before);
    const status = (scene, id) => scene.nodes.find(n => n.id === id)?.status;
    assert.equal(status(arch, "m:web/app"), "changed");
    assert.equal(status(arch, "m:api/orders"), "added");
    assert.equal(status(arch, "m:api/cart"), "same");
    assert.equal(arch.edges.find(e => e.from === "m:web/app" && e.to === "db").status, "added");
    assert.match(arch.nodes.find(n => n.id === "m:web/app").findings[0], /layer-violation/);

    const data = layout("data", after, before);
    const cart = data.nodes.find(n => n.id === "t:Cart");
    assert.equal(cart.status, "changed");
    assert.deepEqual(cart.rows.map(r => [r.text.split(" ")[0], r.status, r.note]),
        [["id", "same", undefined], ["userId", "same", undefined], ["priceCents", "changed", "renamed from price"]],
        "a rename is one changed row, not a removed and an added one");

    const pages = layout("pages", after, before);
    assert.equal(status(pages, "p:/admin"), "added");
    assert.ok(pages.groups.some(g => g.label === "Not linked"), "an unreachable page is set apart");

    const api = layout("api", after, before);
    const routes = api.nodes.find(n => n.kind === "routes");
    assert.deepEqual(routes.rows.map(r => r.status), ["same", "removed"]);

    // The layout of what stayed does not move when something is removed.
    const unchanged = layout("api", before, before).nodes.find(n => n.kind === "routes");
    assert.deepEqual([routes.x, routes.y], [unchanged.x, unchanged.y]);
});

test("an edited file lights up its module, page, routes and tables", () => {
    const m = model();
    assert.deepEqual(nodesForFile(m, "web/app/cart/page.tsx"), ["m:web/app", "c:web/app", "p:/cart"]);
    assert.deepEqual(nodesForFile(m, "api/src/cart/cart.controller.ts"), ["m:api/cart", "c:api/cart", "r:api/cart"]);
    assert.deepEqual(nodesForFile(m, "api/prisma/schema.prisma"), ["t:User", "t:Cart"]);
});
