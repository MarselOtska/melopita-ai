const test = require("node:test");
const assert = require("node:assert/strict");
const { TerminalPool } = require("../out/terminal-pool");

// A tab that runs until the test finishes its command.
function tabs() {
    const created = [];
    const finish = new Map();
    const create = (index, wake) => {
        const tab = { index, wake, claimed: false, typing: false, ran: [], ended: [], disposed: false,
            endSession(id) { this.ended.push(id); },
            get idle() { return !this.claimed && !this.typing; },
            run(command, reply) {
                this.claimed = true;
                this.ran.push(command);
                return new Promise(resolve => finish.set(command, async () => {
                    await reply({ exit: 0 });
                    this.claimed = false;
                    resolve();
                }));
            },
            dispose() { this.disposed = true; } };
        created.push(tab);
        return tab;
    };
    return { created, create, done: async command => { await finish.get(command)(); await new Promise(setImmediate); } };
}

function recorder() {
    const replies = [];
    return { replies, reply: command => async message => { replies.push([command, message]); } };
}

test("the end of a queued session follows its job to the tab that actually runs it", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 2);
    const reply = async () => {};
    void pool.run("one", reply, "a");
    void pool.run("two", reply, "b");
    await pool.run("three", reply, "c");
    pool.endSession("c");
    await done("two");
    assert.deepEqual(created[1].ran, ["two", "three"]);
    assert.deepEqual(created[1].ended, ["c", "c"]);
    await done("three");
    await done("one");
    pool.dispose();
});

test("commands share the first idle tab and queue beyond the limit", async () => {
    let limit = 2;
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => limit);
    const { replies, reply } = recorder();
    const run = command => pool.run(command, reply(command));

    void run("one");
    void run("two");
    void run("three");
    void run("four");
    await new Promise(setImmediate);
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two"]]);
    assert.deepEqual(replies, [["three", { queued: 1 }], ["four", { queued: 2 }]]);

    // A freed tab takes the oldest waiting command.
    await done("two");
    assert.deepEqual(created.map(t => t.ran), [["one"], ["two", "three"]]);
    // A new command does not jump ahead of those already waiting.
    void run("five");
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["five", { queued: 2 }]);
    await done("one");
    assert.deepEqual(created.map(t => t.ran), [["one", "four"], ["two", "three"]]);

    // A lowered limit lets running commands finish but starts nothing beyond it.
    limit = 1;
    await done("three");
    assert.deepEqual(created.map(t => t.ran), [["one", "four"], ["two", "three"]]);
    await done("four");
    assert.deepEqual(created.map(t => t.ran), [["one", "four", "five"], ["two", "three"]]);
    await done("five");

    // Sequential commands always return to the first tab and its state.
    limit = 3;
    void run("six");
    await new Promise(setImmediate);
    await done("six");
    void run("seven");
    await new Promise(setImmediate);
    assert.equal(created.length, 2);
    assert.deepEqual(created[0].ran.slice(-2), ["six", "seven"]);
    await done("seven");
});

test("a tab the user frees wakes the queue and disposal answers waiting commands", async () => {
    const { created, create, done } = tabs();
    const pool = new TerminalPool(create, () => 1);
    const { replies, reply } = recorder();
    void pool.run("first", reply("first"));
    await done("first");
    created[0].typing = true;
    void pool.run("second", reply("second"));
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["second", { queued: 1 }]);
    created[0].typing = false;
    created[0].wake();
    await new Promise(setImmediate);
    assert.deepEqual(created[0].ran, ["first", "second"]);

    void pool.run("third", reply("third"));
    await new Promise(setImmediate);
    pool.dispose();
    await new Promise(setImmediate);
    assert.deepEqual(replies.at(-1), ["third", { error: "Agent terminal closed" }]);
    assert.ok(created[0].disposed);
    await pool.run("late", reply("late"));
    assert.deepEqual(replies.at(-1), ["late", { error: "Agent terminal closed" }]);
});
