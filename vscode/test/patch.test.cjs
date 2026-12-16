const { test } = require("node:test");
const assert = require("node:assert/strict");
const { parsePatch, claudeChange, desktopUpdate, resolveEdits } = require("../out/patch");
const changedLines = (file, text) => resolveEdits(file, text).ranges;
const { Replay } = require("../out/replay");

test("Claude Edit and Write events replay the reported file changes", () => {
    const input = { file_path: "demo.ts" };
    const [edit] = claudeChange("Edit", input, { structuredPatch: [{ newStart: 2, lines: ["-old", "+new", " tail"] }] });
    const final = "head\nnew\ntail\n";
    const { edits, complete } = resolveEdits(edit, final);
    const replay = Replay.create(final, edits, false, complete);
    assert.equal(replay.text, "head\nold\ntail\n");
    replay.step(20);
    assert.equal(replay.text, final);
    const [created] = claudeChange("Write", { ...input, content: "first\r\n" }, { type: "create" });
    assert.equal(created.expectedText, "first\n");
    assert.equal(created.added, true);
    assert.deepEqual(claudeChange("Read", input, {}), []);
    assert.deepEqual(claudeChange("Edit", input, { structuredPatch: [{}] }), []);
});

test("inserting lines moves existing code down before the first character is typed", () => {
    const tail = "    return value;\n";
    const final = "    prepare();\n    check();\n" + tail;
    const replay = Replay.create(final, [{ start: 0, removed: [], inserted: ["    prepare();", "    check();"] }], false, true);
    assert.equal(replay.text, tail);
    replay.step(1);
    assert.equal(replay.text, "\n" + tail);
    assert.equal(replay.cursor, 0);
    while (!replay.done) {
        replay.step(1);
        assert.ok(replay.text.endsWith("\n" + tail));
    }
    assert.equal(replay.text, final);
    assert.equal(replay.cursor, final.length - tail.length);
});

test("Gemini snapshots move the complete indented line down before typing", () => {
    const before = "    return value;\n";
    const final = "    return early;\n" + before;
    const replay = Replay.create(final, [], false, false, before);
    replay.step(1);
    assert.equal(replay.text, "\n" + before);
    replay.step(1);
    assert.equal(replay.text, " \n" + before);
    while (!replay.done) replay.step(1);
    assert.equal(replay.text, final);
});

test("a multiline insertion inside an expression keeps its suffix on the next line", () => {
    const before = "call(value);";
    const final = "call(first,\n    value);";
    const replay = Replay.create(final, [], false, false, before);
    replay.step(1);
    assert.equal(replay.text, "call(\nvalue);");
    assert.equal(replay.cursor, "call(".length);
    replay.step(5);
    assert.equal(replay.text, "call(first\nvalue);");
    replay.step(20);
    assert.equal(replay.text, final);
    assert.equal(replay.cursor, final.indexOf("value"));
});

test("the pre-edit preview preserves a missing newline at the end of the original file", () => {
    const final = "head\nnew\n";
    const patch = desktopUpdate("demo", "@@ -1 +1,2 @@\n head\n+new\n");
    const { edits, complete } = resolveEdits(patch, final);
    const replay = Replay.create(final, edits, false, complete, "head");
    assert.equal(replay.text, "head");
    replay.step(1);
    assert.equal(replay.text, "head\n");
    assert.equal(replay.cursor, 5);
    replay.step(8);
    assert.equal(replay.text, final);
});

test("replay reconstructs and types disconnected replacements in document order", () => {
    const change = desktopUpdate("demo", "@@ -1 +1 @@\n-abc\n+axc\n@@ -3 +3,2 @@\n-tail\n+new\n+line\n");
    const final = "axc\nunchanged\nnew\nline\n";
    const { edits, complete } = resolveEdits(change, final);
    const replay = Replay.create(final, edits, false, complete);
    assert.equal(replay.text, "abc\nunchanged\ntail\n");
    replay.step(1);
    assert.equal(replay.text, "ac\nunchanged\ntail\n");
    assert.equal(replay.cursor, 1);
    replay.step(1);
    assert.equal(replay.text, "axc\nunchanged\ntail\n");
    while (!replay.done) replay.step(1);
    assert.equal(replay.text, final);
});

test("deleted lines are selected first, then removed in one step", () => {
    const final = "head\nnext\n";
    const change = desktopUpdate("demo", "@@ -2,2 +1,0 @@\n-bee\n-night\n");
    const { edits, complete } = resolveEdits(change, final);
    const replay = Replay.create(final, edits, false, complete);
    const initial = "head\nbee\nnight\nnext\n";
    assert.equal(replay.text, initial);
    replay.step(20);
    assert.equal(replay.text, initial);
    assert.deepEqual(replay.selection, { start: 5, end: 15 });
    assert.equal(replay.cursor, 15);
    assert.equal(replay.done, false);
    replay.step(1);
    assert.equal(replay.selection, undefined);
    assert.equal(replay.text, final);
    assert.equal(replay.cursor, "head\n".length);
    assert.equal(replay.done, true);
});

test("a deleted block shifted by the diff is selected from the start of its line", () => {
    const replay = Replay.create("a2\nb\n", [], false, false, "a1\na2\nb\n");
    replay.step(1);
    assert.deepEqual(replay.selection, { start: 0, end: 3 });
    replay.step(1);
    assert.equal(replay.text, "a2\nb\n");
    assert.equal(replay.done, true);
});

test("the last lines of a file without a final newline are selected as a block", () => {
    const replay = Replay.create("a\nb", [], false, false, "a\nb\nc\nd");
    replay.step(1);
    assert.deepEqual(replay.selection, { start: 3, end: 7 });
    replay.step(1);
    assert.equal(replay.text, "a\nb");
});

test("deletions within a line, or of a line break alone, are still backspaced", () => {
    const words = Replay.create("keep\n", [], false, false, "keep this\n");
    words.step(1);
    assert.equal(words.selection, undefined);
    assert.equal(words.text, "keep thi\n");
    const join = Replay.create("ab", [], false, false, "a\nb");
    join.step(1);
    assert.equal(join.selection, undefined);
    assert.equal(join.text, "ab");
    const replaced = Replay.create("x\n", [], false, false, "one\ntwo\n");
    replaced.step(1);
    assert.equal(replaced.selection, undefined);
});

test("a new file is typed into an empty preview and ends at the final cursor", () => {
    const final = "fn main() {\n    println!(\"hello, melopita\");\n}\n";
    const replay = Replay.create(final, [], true, true);
    assert.equal(replay.text, "");
    replay.step(2);
    assert.equal(replay.text, "fn");
    assert.equal(replay.cursor, 2);
    replay.step(500);
    assert.equal(replay.text, final);
    assert.equal(replay.cursor, final.length);
    assert.equal(replay.done, true);
});

test("snapshot fallback, Unicode and an ambiguous patch without a snapshot", () => {
    assert.equal(Replay.create("same", [], false, false), undefined);
    const replay = Replay.create("🌙\n", [], false, false, "🦉");
    replay.step(1);
    assert.equal(replay.text, "");
    replay.step(1);
    assert.equal(replay.text, "🌙");
    assert.equal(replay.cursor, 2);
    replay.step(1);
    assert.equal(replay.text, "🌙\n");
    assert.equal(replay.done, true);
});

test("Desktop uses the completed diff coordinates when added text is duplicated", () => {
    const file = desktopUpdate("src/main.rs", "@@ -3,2 +3,2 @@\n-old\n-older\n+one\n+two\n");
    assert.deepEqual(changedLines(file, "one\ntwo\none\ntwo\n"), [[2, 3]]);
    assert.deepEqual(changedLines(file, "one\ntwo\nnewer\ntext\n"), []);
    assert.deepEqual(changedLines(desktopUpdate("file", "@@ -2,1 +1,0 @@\n-old\n"), "head\nend\n"), [[1, 1]]);
});

test("multiple hunks resolve against post-edit lines and exclude context", () => {
    const [file] = parsePatch([
        "*** Begin Patch", "*** Update File: src/main.rs", "@@", " before",
        "-old", "+one", "+two", " middle", "@@", " gap", "-old2", "+new", "*** End Patch"
    ].join("\r\n"));
    assert.deepEqual(changedLines(file, "before\none\ntwo\nmiddle\ngap\nnew\n"), [[1, 2], [5, 5]]);
});

test("move, create, delete and deletion-only hunks", () => {
    const [moved, added] = parsePatch([
        "*** Begin Patch", "*** Update File: old", "*** Move to: new", "@@", " head", "-gone",
        "*** End of File", "*** Add File: second", "+hello", "+world", "*** Delete File: gone",
        "*** End Patch"
    ].join("\n"));
    assert.equal(moved.path, "new");
    assert.deepEqual(changedLines(moved, "head\n"), [[0, 0]]);
    assert.deepEqual(changedLines(added, "hello\r\nworld\r\n"), [[0, 1]]);
});

test("ambiguous hunks leave the file without a guessed highlight", () => {
    const [file] = parsePatch("*** Begin Patch\n*** Update File: file\n@@\n-old\n+same\n*** End Patch");
    assert.deepEqual(changedLines(file, "same\nsame\n"), []);
    assert.deepEqual(changedLines(file, "other\n"), []);
    assert.deepEqual(changedLines(file, "other\nsame\n"), [[1, 1]]);
    assert.deepEqual(parsePatch("invalid"), []);
});

test("remaining counts down to zero as the replay is played", () => {
    const replay = Replay.create("head\nnew line\ntail\n", [], false, false, "head\nold\ntail\n");
    let left = replay.remaining, steps = 0;
    assert.ok(left > 0);
    while (!replay.done) {
        replay.step(1);
        steps++;
        assert.ok(replay.remaining <= left);
        left = replay.remaining;
    }
    assert.equal(replay.remaining, 0);
    assert.ok(steps >= 3);
});
