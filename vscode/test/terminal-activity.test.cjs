const test = require("node:test");
const assert = require("node:assert/strict");
const { unixIdle, safeToClose } = require("../out/terminal-activity");

test("a shell needs a known tty and an intact process list", () => {
    for (const tty of ["pts/3", "ttys005"]) {
        const table = " 1 0 ?\n   31    1 " + tty + "\n  72  1 pts/4\n";
        assert.equal(unixIdle(31, table), true);
        assert.equal(unixIdle(31, table + "90 31 ?\n"), false);
        assert.equal(unixIdle(31, table + "90 1 " + tty + "\n"), false);
        assert.equal(unixIdle(31, table + "incomplete"), false);
        assert.equal(unixIdle(41, table), false);
    }
    assert.equal(unixIdle(31, "31 1 ??"), false);
    assert.equal(unixIdle(31, ""), false);
});

test("missing process and job information never authorizes closing a shell", async () => {
    assert.equal(await safeToClose(Promise.resolve(undefined), "", false), false);
    assert.equal(await safeToClose(Promise.reject(Error("closed")), "", false), false);
    assert.equal(await safeToClose(Promise.resolve(31), "", true), false);
});
