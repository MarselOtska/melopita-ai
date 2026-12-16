const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { ReplayQueue } = require("../out/replay-queue");
const { Replay } = require("../out/replay");

const vscode = {
    workspace: { asRelativePath: uri => uri },
    window: { createTextEditorDecorationType: () => ({ dispose() {} }) },
    DecorationRangeBehavior: { ClosedClosed: 1 },
};
const load = Module._load;
let Playback;
try {
    Module._load = function(id, ...args) { return id === "vscode" ? vscode : load.call(this, id, ...args); };
    ({ Playback } = require("../out/playback"));
} finally { Module._load = load; }

function player(t, speed = "auto") {
    const playback = Object.create(Playback.prototype);
    playback.timing = { speed, maxSeconds: null };
    playback.controls = playback.paintCursor = () => {};
    playback.log = { info() {} };
    playback.setFrame = () => {};
    playback.open = t.mock.fn(async () => ({ setDecorations() {}, document: {} }));
    t.mock.method(global, "setInterval", tick => { playback.tick = tick; });
    return playback;
}

function clock(t) {
    let now = 1000;
    t.mock.method(performance, "now", () => now);
    return ms => { now += ms; };
}

for (const agent of ["Codex", "Claude Code"]) test(`Auto finishes the active file and its queue for ${agent}`, async t => {
    const playback = player(t);
    const advance = clock(t);
    const queue = new ReplayQueue(assert.fail);
    const results = [];
    let ended = false;
    const create = t.mock.fn(() => Replay.create("const a = 1;\n".repeat(150), [], true, true));
    const timing = { waiting: queue.waiting, finished: () => ended };
    const tasks = ["a", "b", "c"].map(uri => {
        const doc = { uri, version: 1 };
        return queue.edit(doc, { source: agent, group: "thread/turn", id: "patch" }, 1950, async () => {
            if (await playback.play(doc, create, agent, () => true, undefined, timing)) results.push(uri);
        });
    });
    await new Promise(setImmediate);
    assert.deepEqual(queue.waiting, { files: 2, steps: 3900 });
    ended = true;
    let ms = 0;
    for (; results.length < 3; ms += 40) {
        assert.ok(ms < 2000, "the closing time bounds the whole turn");
        advance(40);
        playback.tick();
        await new Promise(setImmediate);
    }
    if (agent === "Codex") assert.equal(ms, 40, "finish on the next frame");
    else assert.ok(ms > 1000);
    await Promise.all(tasks);
    assert.deepEqual(results, ["a", "b", "c"]);
    assert.equal(create.mock.callCount(), agent === "Codex" ? 1 : 3);
    assert.equal(playback.session, undefined);
    assert.equal(playback.closeAt, undefined, "the next turn gets its own closing time");
});

test("files beyond the closing time open without another replay", async t => {
    const playback = player(t);
    const advance = clock(t);
    const waiting = { files: 1, steps: 100 };
    const create = t.mock.fn(() => Replay.create("text", [], true, true));
    const timing = { waiting, finished: () => true };
    const first = playback.play({}, create, "Claude Code", () => true, undefined, timing);
    await new Promise(setImmediate);
    advance(5000);
    playback.tick();
    assert.equal(await first, true);
    assert.equal(await playback.play({}, create, "Claude Code", () => true, undefined, timing), true);
    assert.equal(create.mock.callCount(), 1);
    waiting.files = 0;
    assert.equal(await playback.play({}, create, "Claude Code", () => true, undefined, timing), true);
    assert.equal(playback.closeAt, undefined);
});

test("a turn that ends while the replay is paused shows the result", async t => {
    const playback = player(t);
    let ended = false;
    const timing = { waiting: { files: 0, steps: 0 }, finished: () => ended };
    const done = playback.play({}, () => Replay.create("long text", [], true, true), "Codex", () => true, undefined, timing);
    await new Promise(setImmediate);
    playback.session.paused = true;
    playback.tick();
    assert.ok(playback.session);
    ended = true;
    playback.tick();
    assert.equal(await done, true);
});

test("manual speed never polls turn history or forces a paused replay to finish", async t => {
    const playback = player(t, 30);
    const timing = { waiting: { files: 0, steps: 0 }, finished: assert.fail };
    const create = () => Replay.create("text", [], true, true);
    const done = playback.play({}, create, "Claude Code", () => true, undefined, timing);
    await new Promise(setImmediate);
    playback.session.paused = true;
    playback.tick();
    assert.ok(playback.session);
    playback.cancel();
    assert.equal(await done, false);
});
