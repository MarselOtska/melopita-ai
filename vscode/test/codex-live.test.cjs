const test = require("node:test");
const assert = require("node:assert/strict");
const { CodexDraft, draftResult } = require("../out/codex-live");

function finish(draft) {
    for (let i = 0; !draft.complete && i < 80; i++) draft.tick(40);
    assert.ok(draft.complete);
    return draft.text;
}

test("Desktop blocks follow the arrival rate until the save ends the animation", t => {
    let now = 0;
    t.mock.method(performance, "now", () => now);
    const block = "x".repeat(900);
    const draft = new CodexDraft("a", undefined, undefined, undefined, block);
    for (; now < 4000; now += 40) draft.tick(40);
    assert.equal(draft.text.length, 600);
    for (; now < 6000; now += 40) draft.tick(40);
    assert.equal(draft.text, block);
    draft.update(block + block);
    draft.tick(100);
    assert.equal(draft.text.length, 915);
    assert.ok(draft.confirm(block + block));
    assert.ok(draft.complete);
    assert.equal(draft.tick(40), false);
});

test("native snapshots keep their streaming pace", () => {
    const draft = new CodexDraft("a", "turn", "tool", undefined, "x".repeat(900));
    for (let i = 0; i < 15; i++) draft.tick(40);
    assert.ok(draft.complete);
});

test("a draft resolves the original lines, with context, multiple hunks and repeated snapshots", () => {
    const source = "head\none\nmiddle\ntwo\nend\n";
    const diff = "@@\n head\n-one\n+first\n+extra\n@@\n-two\n+second\n end\n";
    const result = "head\nfirst\nextra\nmiddle\nsecond\nend\n";
    assert.equal(draftResult(source, false, diff), result);
    assert.equal(draftResult(undefined, true, "new\n"), "new\n");
    const draft = new CodexDraft("a", "turn", "tool", source, result);
    assert.equal(finish(draft), result);
    assert.equal(draft.update(result), false);
    assert.equal(draft.confirm(result), true);
});

test("incomplete, ambiguous or stale changes cannot suppress Auto", () => {
    assert.equal(draftResult("one\none\n", false, "@@\n-one\n+two\n"), undefined);
    assert.equal(draftResult("one\n", false, "@@\n-other\n+two\n"), undefined);
    assert.equal(draftResult("exists\n", true, "new\n"), undefined);
    assert.equal(draftResult(undefined, false, "@@\n-one\n+two\n"), undefined);
    const draft = new CodexDraft("a", undefined, undefined, undefined, "partial\n");
    assert.equal(finish(draft), "partial\n");
    assert.equal(draft.confirm("partial\nrest\n"), false);
    const queued = new CodexDraft("a", undefined, undefined, undefined, "all\n");
    assert.equal(queued.confirm("all\n"), false);
    assert.equal(queued.tick(40), false);
});

test("end-of-file markers and unified diffs resolve like plain hunks", () => {
    const source = "a\nsame\nb\nsame\n";
    assert.equal(draftResult(source, false, "@@\n b\n-same\n+new\n*** End of File\n"), "a\nsame\nb\nnew\n");
    assert.equal(draftResult(source, false, "@@\r\n-same\r\n+new\r\n*** End of File\r\n"), "a\nsame\nb\nnew\n");
    const headers = "--- a/file.txt\n+++ b/file.txt\n";
    assert.equal(draftResult(source, false, headers + "@@\n a\n-same\n+new\n"), "a\nnew\nb\nsame\n");
    for (const prefix of ["", headers, "diff --git a/file.txt b/file.txt\nindex 1..2 100644\n" + headers]) {
        // Only the line number says which of the two is meant.
        assert.equal(draftResult(source, false, prefix + "@@ -4 +4,2 @@\n-same\n+new\n+more\n\\ No newline at end of file\n"),
            "a\nsame\nb\nnew\nmore\n");
    }
    assert.equal(draftResult(source, false, "@@ -2,0 +3 @@ a\n+new\n"), "a\nsame\nnew\nb\nsame\n");
    // A wrong number falls back to unique context.
    assert.equal(draftResult(source, false, "@@ -9,2 +9,2 @@\n b\n-same\n+new\n"), "a\nsame\nb\nnew\n");
    // Code that looks like a header, and sections of another file.
    assert.equal(draftResult("-- a\nb\n", false, "@@\n--- a\n+++ c\n b\n"), "++ c\nb\n");
    assert.equal(draftResult(source, false, "@@\n-b\n+c\n*** Move to: other\n"), undefined);
});

test("another call of the same conversation replaces a preview", () => {
    const draft = new CodexDraft("thread", "turn", "first", undefined, "a\n");
    assert.ok(draft.replacedBy("thread", "second"));
    assert.ok(!draft.replacedBy("thread", "first"));
    assert.ok(!draft.replacedBy("thread", undefined));
    assert.ok(!draft.replacedBy("other", "second"));
    assert.ok(!new CodexDraft("thread", "turn", undefined, undefined, "a\n").replacedBy("thread", "second"));
});

test("new partial results replace the pending tail and preserve surrogate pairs", () => {
    const draft = new CodexDraft("thread", "turn", "item", undefined, "hello 🦊\n");
    assert.equal(finish(draft), "hello 🦊\n");
    draft.update("hello 🦉\n" + "x".repeat(300));
    draft.tick(40);
    draft.update("hello 🦉\nnext\n");
    assert.equal(finish(draft), "hello 🦉\nnext\n");
    assert.ok(!draft.matches("other", "turn", "item"));
    assert.ok(!draft.matches("thread", "else", "item"));
    assert.ok(!draft.matches("thread", "turn", "different"));
    assert.ok(draft.matches("thread", "turn", "item"));
    assert.equal(draft.confirm("hello 🦉\nnext\n"), true);
    assert.equal(draft.update("late"), false);
});
