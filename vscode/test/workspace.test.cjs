const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { workspaceFile } = require("../out/workspace");
const { Tracker, validProvider } = require("../out/follow");
const { toolChanges } = require("../out/patch");

test("resolve each target against open roots, including moves, nested folders and links", async t => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "melopita-roots-")));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const first = path.join(dir, "first");
    const second = path.join(dir, "second");
    const nested = path.join(second, "nested");
    const outside = path.join(dir, "second-other");
    const roots = new Set([first, second, nested]);
    await fs.mkdir(first);
    await fs.mkdir(nested, { recursive: true });
    await fs.mkdir(outside);
    const file = path.join(nested, "file.txt");
    await fs.writeFile(file, "new");
    await fs.writeFile(path.join(outside, "file.txt"), "outside");
    await fs.symlink(outside, path.join(first, "link"), process.platform === "win32" ? "junction" : "dir");
    const changes = toolChanges("apply_patch", {
        command: "*** Begin Patch\n*** Update File: old.txt\n*** Move to: ../second/nested/file.txt\n@@\n-old\n+new\n*** End Patch"
    }, null);
    const candidate = path.resolve(first, changes[0].path);
    assert.deepEqual(await workspaceFile(candidate, roots), { file, root: nested });
    assert.equal(await workspaceFile(path.join(first, "link", "file.txt"), roots), undefined);
    assert.equal(await workspaceFile(second, roots), undefined);
    assert.equal(await workspaceFile(path.join(second, "missing"), roots), undefined);
    roots.delete(nested);
    assert.deepEqual(await workspaceFile(candidate, roots), { file, root: second });
    roots.delete(second);
    assert.equal(await workspaceFile(candidate, roots), undefined);
});

test("custom providers keep their session identity and use the same edit formats", () => {
    const origin = { agent: "example-ai", session: "one" };
    const tracker = new Tracker("auto");
    assert.equal(validProvider(origin.agent), true);
    for (const id of ["", "a/b", "$(eye)", "x".repeat(65), null]) assert.equal(validProvider(id), false);
    tracker.observe(origin, { file: "a" });
    assert.equal(tracker.accept(origin), true);
    assert.equal(tracker.accept({ ...origin, agent: "other-ai" }), false);
    const restored = new Tracker(origin, tracker.saved());
    assert.equal(restored.cursorLabel(origin), "example-ai");
    assert.equal(restored.sessions()[0].agent, origin.agent);
    assert.equal(restored.accept(origin), true);
    assert.equal(restored.accept({ ...origin, session: "two" }), false);
    const input = { file_path: "../second/file.txt" };
    const [change] = toolChanges("Edit", input, { before: "a", text: "b" });
    assert.equal(change.before, "a");
    assert.equal(change.expectedText, "b");
    assert.equal(change.path, input.file_path);
    assert.deepEqual(toolChanges("Edit", input, { before: "a" }), []);
    assert.equal(toolChanges("Write", { ...input, content: "new" }, { type: "create" })[0].added, true);
});
