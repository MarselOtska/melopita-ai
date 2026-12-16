const test = require("node:test");
const assert = require("node:assert/strict");
const { CodexTurns } = require("../out/codex-turns");

test("Desktop drafts use only the latest uncompleted turn and tolerate missing history", async () => {
    let latest = { id: "editing", status: "interrupted", completedAt: null };
    const turns = new CodexTurns({ async request(method, params) {
        assert.equal(method, "thread/turns/list");
        assert.deepEqual(params, { threadId: "desktop", limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
        if (!latest) throw Error("not available");
        return { data: [latest] };
    } });
    assert.equal(await turns.active("desktop"), "editing");
    latest = { id: "editing", status: "completed", completedAt: 123 };
    assert.equal(await turns.active("desktop"), undefined);
    latest = { id: "next", status: "inProgress", completedAt: null };
    assert.equal(await turns.active("desktop"), "next");
    latest = undefined;
    assert.equal(await turns.active("desktop"), undefined);
});

test("Auto waits for confirmation of the correct turn, even when a live turn appears interrupted", async () => {
    const requests = [];
    const turns = new CodexTurns({ request(method, params) {
        return new Promise(resolve => requests.push({ method, params, resolve }));
    } });
    const turn = turns.get("thread/current");
    assert.equal(turn.finished(0), false);
    assert.equal(turn.finished(500), false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "thread/turns/list");
    assert.equal(requests[0].params.threadId, "thread");
    assert.equal(requests[0].params.itemsView, "notLoaded");
    requests[0].resolve({ data: [
        { id: "previous", status: "completed", completedAt: 123 },
        { id: "current", status: "interrupted", completedAt: null }
    ] });
    await new Promise(setImmediate);
    assert.equal(turn.finished(600), false);
    requests[1].resolve({ data: [{ id: "current", status: "completed", completedAt: 456 }] });
    await new Promise(setImmediate);
    assert.equal(turns.get("thread/current").finished(650), true);
    assert.equal(turn.finished(2500), true);
    assert.equal(requests.length, 2);
});

test("Auto notices completion within four 40 ms frames plus the response frame, shared by every file", async () => {
    let calls = 0;
    const turns = new CodexTurns({ async request() {
        calls++;
        return { data: [{ id: "turn", status: calls === 1 ? "inProgress" : "completed", completedAt: calls === 1 ? null : 123 }] };
    } });
    const first = turns.get("thread/turn");
    for (let ms = 0; ms < 200; ms += 40) {
        assert.equal(first.finished(ms), false);
        await new Promise(setImmediate);
    }
    assert.equal(first.finished(200), true);
    assert.equal(turns.get("thread/turn").finished(210), true);
    assert.equal(calls, 2);
});

test("a failed check retries at once, while missing turn history backs off to ten seconds", async () => {
    let calls = 0, fail = true;
    const turns = new CodexTurns({ async request() {
        calls++;
        if (fail) throw Error("unavailable");
        return { data: [{ id: "current", status: "completed", completedAt: 123 }] };
    } });
    const check = async ms => { const done = turns.get("thread/current").finished(ms); await new Promise(setImmediate); return done; };
    for (let ms = 0; ms < 60_000; ms += 40) assert.equal(await check(ms), false);
    assert.ok(calls < 15);
    fail = false;
    await check(70_000);
    assert.equal(await check(70_040), true);

    calls = 0;
    fail = true;
    const other = turns.get("other/current");
    assert.equal(other.finished(0), false);
    await new Promise(setImmediate);
    fail = false;
    other.finished(320);
    await new Promise(setImmediate);
    assert.equal(other.finished(360), true);
    assert.equal(calls, 2);
});
