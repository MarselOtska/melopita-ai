const test = require("node:test");
const assert = require("node:assert/strict");
const { ReplayQueue } = require("../out/replay-queue");
const { Replay } = require("../out/replay");
const { PlaybackClock } = require("../out/playback-clock");

const hook = { source: "Codex", group: "thread/turn", id: "hook", effect: "create" };
const desktop = { ...hook, source: "Codex Desktop", id: "item" };

// Inject a second notification 560 ms into a long replay, as on a live editor.
async function play(first, next) {
    const queue = new ReplayQueue(assert.fail);
    const doc = { version: 1 };
    const replay = Replay.create("const x = 1;\n".repeat(110), [], true, true);
    const clock = new PlaybackClock(replay);
    let ms = 0, second;
    await queue.edit(doc, first, 1430, async () => {
        while (!replay.done && ms < 16000) {
            ms += 40;
            if (ms === 560 && next) queue.edit(doc, next, 1430, async previous => { second = previous ?? "new"; });
            if (clock.tick(40, "auto", null, queue.waiting) === "expired") break;
        }
        return "original";
    });
    await queue.append(async () => {});
    assert.equal(queue.waiting.files, 0);
    return { ms, second };
}

test("duplicate notifications leave Auto's timing unchanged in either arrival order", async () => {
    const { ms } = await play(hook);
    assert.ok(ms > 2500);
    for (const [first, next] of [[hook, hook], [hook, desktop], [desktop, hook]]) {
        assert.deepEqual(await play(first, next), { ms, second: "original" });
    }
    const other = await play(hook, { ...desktop, effect: "different" });
    assert.ok(other.ms < ms - 500);
    assert.equal(other.second, "new");
});

test("the queue counts each pending file once and lets late reports supply metadata", async () => {
    const queue = new ReplayQueue(assert.fail);
    const a = { version: 1 }, b = { version: 1 };
    const seen = [];
    const show = name => async previous => {
        seen.push([name, previous, queue.waiting.files]);
        if (!previous) return name;
    };
    queue.edit(a, hook, 10, show("a"));
    queue.edit(b, hook, 10, show("b"));
    queue.edit(b, desktop, 10, show("title b"));
    queue.edit(a, { ...hook, id: "another" }, 10, show("new edit"));
    queue.edit(a, { ...hook, group: "another/turn" }, 10, show("new turn"));
    queue.edit(b, undefined, 10, show("other agent"));
    assert.deepEqual(queue.waiting, { files: 5, steps: 50 });
    await queue.edit(a, desktop, 10, show("title a"));
    assert.deepEqual(seen, [
        ["a", undefined, 4], ["b", undefined, 3], ["title b", "b", 3],
        ["new edit", undefined, 2], ["new turn", undefined, 1],
        ["other agent", undefined, 0], ["title a", "a", 0],
    ]);
    queue.edit(a, desktop, 10, show("late"));
    assert.equal(queue.waiting.files, 0);
    await queue.append(async () => {});
    a.version++;
    const next = queue.edit(a, hook, 10, show("new version"));
    assert.equal(queue.waiting.files, 1);
    await next;
    assert.deepEqual(seen.at(-1), ["new version", undefined, 0]);
});

test("a failed or cancelled reveal releases its slot and a duplicate can recover it", async () => {
    const errors = [], results = [];
    const queue = new ReplayQueue(error => errors.push(error.message));
    const doc = { version: 1 };
    await queue.edit(doc, hook, 10, async () => { throw Error("failed"); });
    queue.edit(doc, hook, 10, async () => undefined);
    const fallback = queue.edit(doc, desktop, 10, async prior => { results.push(prior); return "recovered"; });
    assert.equal(queue.waiting.files, 1);
    await fallback;
    await queue.edit(doc, hook, 10, async prior => { results.push(prior); });
    assert.deepEqual(errors, ["failed"]);
    assert.deepEqual(results, [undefined, "recovered"]);
    assert.deepEqual(queue.waiting, { files: 0, steps: 0 });
});
