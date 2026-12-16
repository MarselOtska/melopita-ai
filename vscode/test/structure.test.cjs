const { test } = require("node:test");
const assert = require("node:assert/strict");
const { StructureTracker, parseDiff } = require("../out/structure");

/** A runner whose snapshots are the current value of `state`, and manual timers. */
function setup() {
    const world = { state: "s0", snapshots: 0, diffs: [] };
    const runner = {
        async snapshot() { world.snapshots++; return world.state; },
        async diff(before, after) { world.diffs.push(before + ">" + after); return { summary: before + " to " + after, lines: ["+ table " + after] }; }
    };
    const pending = [];
    const timers = { set: callback => { pending.push(callback); return pending.length; }, clear: () => { pending.length = 0; } };
    const changes = [];
    const logs = [];
    const tracker = new StructureTracker(runner, (group, change) => changes.push([group, change]), m => logs.push(m), 2000, timers);
    return { world, tracker, pending, changes, logs };
}

test("a group is compared from the snapshot before its first edit to the one after its last", async () => {
    const { world, tracker, pending, changes } = setup();
    await tracker.start();
    world.state = "s1"; // the hook fires after the write
    tracker.edit("g1");
    world.state = "s2";
    tracker.edit("g1");
    assert.equal(pending.length, 1, "edits re-arm a single quiet timer");
    await tracker.flush();
    assert.deepEqual(changes, [["g1", { before: "s0", after: "s2", summary: "s0 to s2", lines: ["+ table s2"], parallel: undefined }]]);
    assert.equal(world.snapshots, 2);

    // The same group continues later: it keeps its original baseline.
    world.state = "s3";
    tracker.edit("g1", "s0");
    await tracker.flush();
    assert.equal(changes[1][1].before, "s0");
    assert.equal(changes[1][1].after, "s3");
});

test("no structural change needs no diff, and parallel groups are flagged", async () => {
    const { world, tracker, changes } = setup();
    await tracker.start();
    tracker.edit("g1");
    await tracker.flush();
    assert.deepEqual(changes[0], ["g1", { before: "s0", after: "s0", summary: "no structural change", lines: [], parallel: undefined }]);
    assert.deepEqual(world.diffs, []);

    world.state = "s1";
    tracker.edit("a");
    tracker.edit("b");
    await tracker.flush();
    assert.deepEqual(changes.slice(1).map(([g, c]) => [g, c.before, c.after, c.parallel]), [["a", "s0", "s1", true], ["b", "s0", "s1", true]]);
});

test("a user save moves the baseline only while no group waits", async () => {
    const { world, tracker, pending, changes } = setup();
    await tracker.start();
    world.state = "user";
    tracker.userSave();
    assert.equal(pending.length, 1);
    await tracker.flush();
    assert.deepEqual(changes, []);
    world.state = "agent";
    tracker.edit("g");
    await tracker.flush();
    assert.equal(changes[0][1].before, "user", "the user's own change is not blamed on the agent");
});

test("a failing melopita disables snapshots instead of retrying", async () => {
    const { changes, logs, pending } = setup();
    const failing = new StructureTracker({ snapshot: async () => { throw new Error("unknown command map"); }, diff: async () => assert.fail() },
        (g, c) => changes.push([g, c]), m => logs.push(m), 2000, { set: cb => pending.push(cb), clear: () => { pending.length = 0; } });
    assert.equal(await failing.start(), undefined);
    failing.edit("g");
    assert.equal(pending.length, 0, "a disabled tracker arms nothing");
    assert.match(logs[0], /disabled.*unknown command map/);
});

test("diff text splits into change lines and a summary", () => {
    assert.deepEqual(parseDiff("+ page /x (a.tsx)\r\n~ column A.b → c (m.sql)\nSummary: +1 page, 1 column renamed\n"), {
        summary: "+1 page, 1 column renamed", lines: ["+ page /x (a.tsx)", "~ column A.b → c (m.sql)"]
    });
});
