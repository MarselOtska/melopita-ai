const test = require("node:test");
const assert = require("node:assert/strict");
const { parsePatch, desktopUpdate, resolveEdits } = require("../out/patch");
const { codexEditKey } = require("../out/replay");
const { CodexReplays } = require("../out/codex-replays");

test("the hook and Desktop describe the same insertion on opposite sides of a blank line", () => {
    const final = "head\n\nnote\n\nend\n";
    const [hook] = parsePatch("*** Begin Patch\n*** Update File: demo\n@@\n head\n+\n+note\n \n end\n*** End Patch");
    const desktop = desktopUpdate("demo", "@@ -1,3 +1,5 @@\n head\n \n+note\n+\n end");
    const resolve = change => {
        const { edits, ranges, complete } = resolveEdits(change, final);
        assert.ok(complete);
        return { ranges, effect: codexEditKey(final, edits, change.added, complete) };
    };
    const a = resolve(hook), b = resolve(desktop);
    assert.notDeepEqual(a.ranges, b.ranges);
    assert.equal(a.effect, b.effect);
    const hookReport = { source: "Codex", group: "thread/turn", id: "hook-id", effect: a.effect };
    const desktopReport = { source: "Codex Desktop", group: "thread/turn", id: "item-id", effect: b.effect };
    for (const [first, second] of [[hookReport, desktopReport], [desktopReport, hookReport]]) {
        const history = new CodexReplays();
        const doc = { version: 3 };
        assert.equal(history.match(doc, first), undefined);
        history.record(doc, first, "first replay");
        assert.equal(history.match(doc, { ...second, group: "other/turn" }), undefined);
        assert.equal(history.match(doc, { ...first, id: "different-call" }), undefined);
        assert.equal(history.match({ version: 3 }, second), undefined);
        assert.equal(history.match(doc, second), "first replay");
        assert.equal(history.match(doc, second), "first replay");
        doc.version++;
        assert.equal(history.match(doc, second), undefined);
    }
});

test("matching ranges with different original text, and unresolved diffs, do not match", () => {
    const final = "new\n";
    const key = old => codexEditKey(final, [{ start: 0, removed: [old], inserted: ["new"] }], false, true);
    const doc = { version: 1 };
    const history = new CodexReplays();
    history.record(doc, { source: "Codex", group: "g", id: "a", effect: key("old") }, true);
    for (const effect of [key("another"), codexEditKey(final, [], false, false), codexEditKey(final, [], true, true)]) {
        assert.equal(history.match(doc, { source: "Codex Desktop", group: "g", id: "b", effect }), undefined);
    }
});
