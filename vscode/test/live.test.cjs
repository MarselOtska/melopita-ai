const test = require("node:test");
const assert = require("node:assert/strict");
const { LiveEdit, LiveEdits } = require("../out/live");
const { countNewlines } = require("../out/patch");

test("LF positions use UTF-16 offsets including leading and consecutive newlines", () => {
    const text = "\n🦉\n\nabc\n";
    for (let end = 0; end <= text.length; end++) {
        assert.equal(countNewlines(text, end), text.slice(0, end).split("\n").length - 1);
    }
    assert.equal(countNewlines(text), 4);
});

test("live frames keep the untouched suffix after skipped and rewritten lines", () => {
    const edit = LiveEdit.create("drop\nkeep 🦉\nconst old\n\nlast\n");
    edit.add(0, "keep 🦉\nconst new\n");
    for (let i = 0; i < 10; i++) edit.tick(150);
    assert.equal(edit.text, "keep 🦉\nconst new\n\nlast\n");
    assert.equal(edit.cursor, "keep 🦉\nconst new\n".length);
    edit.add(1, "\nlast\n");
    edit.end();
    for (let i = 0; i < 10; i++) edit.tick(150);
    assert.equal(edit.text, "keep 🦉\nconst new\n\nlast\n");
});

/** Feeds `text` in pieces, ticking in between, and returns every frame shown. */
function write(edit, text, size = 20, after = () => {}) {
    const frames = [edit.text];
    let seq = 0;
    const tick = () => {
        if (edit.tick(40)) { frames.push(edit.text); after(edit); }
        assert.ok(edit.cursor >= 0 && edit.cursor <= edit.text.length);
    };
    for (let at = 0; at < text.length; at += size) {
        assert.equal(edit.add(seq++, text.slice(at, at + size)), true);
        tick();
    }
    edit.end();
    for (let i = 0; !edit.complete; i++) { assert.ok(i < 100); tick(); }
    tick();
    return frames;
}

test("a new file grows with the text received and ends exactly as written", () => {
    const text = "const bee = '🦉';\n\nexport function hoot() {\n    return bee;\n}\n".repeat(8);
    const frames = write(LiveEdit.create(""), text, 7);
    assert.ok(frames.length > 20);
    for (const frame of frames) {
        assert.ok(text.startsWith(frame));
        assert.doesNotMatch(frame, /[\uD800-\uDBFF]$/);
    }
    assert.equal(frames.at(-1), text);
});

test("an edit keeps the rest of the file and steps over the lines it repeats", () => {
    const current = "import a;\n\nfunction one() {\n    return 1;\n}\n\nfunction two() {\n    return 2;\n}\n";
    const old = "function one() {\n    return 1;\n}";
    const next = "function one() {\n    const value = compute();\n    return 1;\n}";
    const edit = LiveEdit.create(current, old);
    assert.equal(edit.text, current);
    const frames = write(edit, next, 6);
    for (const frame of frames) {
        assert.ok(frame.startsWith("import a;\n\nfunction one() {"));
        assert.ok(frame.endsWith("    return 1;\n}\n\nfunction two() {\n    return 2;\n}\n"));
        assert.equal(frame.split("    return 1;").length, 2, "an unchanged line is never shown twice");
    }
    assert.equal(frames.at(-1), current.replace(old, next));
});

test("a changed line replaces its old version and removed lines disappear", () => {
    const current = "a();\nconst limit = 10;\nremoved();\nalso();\nlast();\n";
    const edit = LiveEdit.create(current, "const limit = 10;\nremoved();\nalso();\nlast();");
    const frames = write(edit, "const limit = 25;\nlast();", 3);
    assert.ok(frames.some(frame => /limit = 25?;?\nremoved/.test(frame)), "the old line gives way to the new one");
    assert.ok(frames.every(frame => !/10;\n(.*\n)*const limit/.test(frame)));
    assert.equal(frames.at(-1), "a();\nconst limit = 25;\nlast();\n");
});

test("rewriting a whole file and deleting text end at the new contents", () => {
    const old = "one\ntwo\nthree\n";
    assert.equal(write(LiveEdit.create(old), "one\n2\nthree\nfour\n").at(-1), "one\n2\nthree\nfour\n");
    const edit = LiveEdit.create(old, "two\n");
    edit.add(0, "");
    edit.end();
    edit.tick(40);
    assert.equal(edit.text, "one\nthree\n");
});

test("edits that cannot be followed are left to the replay", () => {
    assert.equal(LiveEdit.create("text", "missing"), undefined);
    assert.equal(LiveEdit.create("text", ""), undefined);
    const edit = LiveEdit.create("");
    assert.equal(edit.add(0, "a"), true);
    assert.equal(edit.add(2, "c"), false);
});

test("pieces are smoothed into steady typing, shortly behind the agent", () => {
    const edit = LiveEdit.create("");
    let received = 0, seq = 0, last = 0, largest = 0, idle = 0, longest = 0;
    // About 360 characters per second, in uneven pieces with a gap.
    for (let ms = 0; ms < 5000; ms += 40) {
        if (ms % 80 === 0 && !(ms > 2000 && ms < 2260)) { edit.add(seq++, "x".repeat(29)); received += 29; }
        edit.tick(40);
        const typed = edit.cursor - last;
        last = edit.cursor;
        largest = Math.max(largest, typed);
        idle = typed ? 0 : idle + 40;
        longest = Math.max(longest, idle);
        assert.ok(received - edit.cursor < 180);
    }
    assert.ok(largest <= 25 && longest <= 120, `${largest} characters, ${longest} ms`);
});

test("an edit that waited its turn is shown quickly, not all at once", () => {
    const edit = LiveEdit.create("");
    edit.add(0, "const value = 1;\n".repeat(120));
    edit.end();
    let ticks = 0;
    for (; !edit.complete; ticks++) edit.tick(40);
    assert.ok(ticks >= 10 && ticks <= 40, `${ticks} ticks`);
});

test("edits of one response build on each other until all are confirmed", () => {
    const lives = new LiveEdits();
    const a = { file: "a.ts", session: "s" };
    const start = (id, old, next) => {
        const edit = LiveEdit.create(lives.text(a) ?? "one\ntwo\n", old);
        lives.start(id, { ...a, edit });
        edit.add(0, next);
        return edit;
    };
    const first = start("1", "one", "1");
    assert.equal(lives.text(a), undefined, "the result is unknown while it is being written");
    first.end();
    // Nothing is on screen yet, and the second edit still starts from the first one's result.
    start("2", "two", "2").end();
    assert.equal(lives.text(a), "1\n2\n");
    assert.equal(lives.confirm("1").edit, first);
    assert.equal(lives.awaits("a.ts"), true);
    assert.equal(lives.drop("2").cancelled, true);
    assert.equal(lives.awaits("a.ts"), false);
    assert.equal(lives.text(a), undefined);
    assert.equal(lives.drop("2"), undefined);
    start("3", "two", "2").end();
    lives.confirm("3");
    assert.equal(lives.text(a), undefined, "an applied edit is read from disk");
});

test("after a cancelled edit the next one builds on those still waiting", () => {
    const lives = new LiveEdits(), a = { file: "a.ts", session: "s" };
    const begin = (id, old, next) => {
        const edit = LiveEdit.create(lives.text(a) ?? "one\ntwo\nthree\n", old);
        lives.start(id, { ...a, edit });
        edit.add(0, next);
        return edit;
    };
    begin("1", "one", "1").end();
    begin("2", "two", "2").end();
    lives.drop("2");
    assert.equal(lives.text(a), "1\ntwo\nthree\n");
    // Also when it is cancelled while it is being written.
    begin("3", "two", "half");
    lives.drop("3");
    begin("4", "three", "3").end();
    assert.equal(lives.text(a), "1\ntwo\n3\n");
    lives.drop("1");
    assert.equal(lives.text(a), "one\ntwo\n3\n");
    lives.drop("4");
    assert.equal(lives.text(a), undefined);
});

/** Edits of one response, each typed to the end. */
function response(disk) {
    const lives = new LiveEdits(), a = { file: "a.ts", session: "s" };
    const edit = (id, old, next, all) => {
        const edit = LiveEdit.create(lives.text(a) ?? disk, old);
        lives.start(id, { ...a, edit });
        edit.add(0, next);
        edit.end(all);
        for (let i = 0; !edit.complete; i++) { assert.ok(i < 100); edit.tick(40); }
        edit.tick(40);
        return edit;
    };
    return { lives, edit, text: () => lives.text(a) };
}

test("cancelling any edit takes it out of those written after it", () => {
    const words = ["one", "two", "three", "four"], disk = words.join("\n") + "\n";
    for (let cancelled = 1; cancelled < 2 ** words.length - 1; cancelled++) {
        const { lives, edit, text } = response(disk);
        // Each one adds a line, so that those below it move.
        const edits = words.map(word => edit(word, word, word.toUpperCase() + "\nnew"));
        const gone = words.filter((_, i) => cancelled & 1 << i), kept = words.filter(word => !gone.includes(word));
        gone.forEach(word => lives.drop(word));
        const expected = disk.replace(/\w+/g, word => kept.includes(word) ? word.toUpperCase() + "\nnew" : word);
        assert.equal(text(), expected);
        const last = edits[words.indexOf(kept.at(-1))];
        assert.equal(last.text, expected, "the preview shows it too");
        assert.ok(expected.slice(0, last.cursor).endsWith("new"));
        let marked;
        for (const word of kept) { const live = lives.confirm(word); marked = [...live.earlier, ...live.edit.lines]; }
        const written = expected.split("\n");
        assert.deepEqual(marked.map(([from, to]) => written.slice(from, to + 1).join("\n")), kept.map(word => word.toUpperCase() + "\nnew"));
        assert.equal(text(), undefined);
    }
});

test("a cancelled edit is taken out of one still being written", () => {
    const { lives, edit, text } = response("one\ntwo\nthree\n");
    edit("1", "one", "1");
    const second = LiveEdit.create(text(), "two");
    lives.start("2", { file: "a.ts", session: "s", edit: second });
    second.add(0, "sec");
    for (let i = 0; i < 20; i++) second.tick(40);
    lives.drop("1");
    assert.equal(second.text, "one\nsec\ntwo\nthree\n");
    assert.equal(second.cursor, "one\nsec".length);
    assert.equal(second.tick(40), true, "the preview is redrawn without waiting for more text");
    assert.equal(second.tick(40), false);
    second.add(1, "ond");
    second.end();
    for (let i = 0; i < 20; i++) second.tick(40);
    assert.equal(second.text, "one\nsecond\nthree\n");
});

test("cancelling an edit reaches every occurrence, whole files and edits that needed it", () => {
    let { lives, edit, text } = response("a\nx\nb\nx\n");
    edit("1", "a", "a\nadded");
    const all = edit("2", "x", "y", true);
    lives.drop("1");
    assert.equal(all.text, "a\ny\nb\ny\n");
    assert.deepEqual(all.lines, [[1, 1], [3, 3]]);

    ({ lives, edit, text } = response("one\ntwo\n"));
    edit("1", "one", "1");
    edit("2", undefined, "whole\ntwo\n");
    edit("3", "two", "2");
    lives.drop("1");
    assert.equal(text(), "whole\n2\n");
    lives.drop("2");
    assert.equal(text(), "one\n2\n");

    // The old lines still waiting below a file being rewritten change too.
    ({ lives, edit, text } = response("one\ntwo\nthree\n"));
    edit("1", "two", "CANCELLED");
    const whole = LiveEdit.create(text());
    lives.start("2", { file: "a.ts", session: "s", edit: whole });
    whole.add(0, "one\nnew");
    for (let i = 0; i < 20; i++) whole.tick(40);
    lives.drop("1");
    assert.equal(whole.text, "one\nnew\ntwo\nthree\n");
    whole.add(1, "\nthree\n");
    whole.end();
    for (let i = 0; i < 20; i++) whole.tick(40);
    assert.equal(whole.text, "one\nnew\nthree\n");
    assert.deepEqual(whole.lines, [[1, 1]]);

    ({ lives, edit, text } = response("one\ntwo\n"));
    edit("1", "one", "first");
    const needs = edit("2", "first", "second");
    edit("3", "two", "2");
    lives.drop("1");
    assert.equal(needs.text, "one\ntwo\n", "it cannot be applied any more");
    assert.equal(text(), "one\n2\n");
    lives.drop("2");
    assert.equal(text(), "one\n2\n");
});

test("an edit applied before the previous one is reported as cancelled stays", () => {
    const { lives, edit, text } = response("one\ntwo\nthree\n");
    edit("1", "one", "1\n1");
    edit("2", "two", "2");
    edit("3", "three", "3");
    lives.confirm("2");
    lives.drop("1");
    assert.equal(text(), "one\n2\n3\n");
    assert.deepEqual(lives.confirm("3").earlier, [[1, 1]]);
});

test("a conversation never sees what another one has not applied yet", () => {
    const lives = new LiveEdits();
    const writers = [{ session: "a" }, { session: "b" }, { session: "a", subagent: "s" }].map(w => ({ ...w, file: "a.ts", root: "/" }));
    const begin = (id, writer) => {
        const edit = LiveEdit.create(lives.text(writer) ?? "one\n", "one");
        lives.start(id, { ...writer, edit });
        edit.add(0, id);
        edit.end();
    };
    writers.forEach((writer, i) => {
        assert.equal(lives.text(writer), undefined);
        begin("w" + i, writer);
        assert.equal(lives.text(writer), `w${i}\n`);
    });
    lives.confirm("w0");
    assert.equal(lives.continues(writers[0]), false);
    assert.equal(lives.awaits("a.ts"), true);
    lives.drop("w1");
    assert.equal(lives.text(writers[2]), "w2\n");
    assert.deepEqual(lives.ids(live => live.session === "a" && !live.subagent), []);
    assert.deepEqual(lives.ids(live => live.session === "a"), ["w2"]);
});

test("replacing every occurrence shows and marks all of them", () => {
    const current = "apple\npie\napple, apple\nlast\napple\n";
    for (const next of ["orange", "red\norange", ""]) {
        const lives = new LiveEdits(), file = { file: "a.ts", session: "s" };
        const result = current.split("apple").join(next);
        const all = LiveEdit.create(current, "apple");
        lives.start("1", { ...file, edit: all });
        all.add(0, next);
        all.end(true);
        for (let i = 0; !all.complete && i < 50; i++) all.tick(40);
        all.tick(40);
        assert.equal(all.text, result);
        assert.equal(all.result, result);
        const written = result.split("\n");
        for (const [first, last] of all.lines) {
            assert.equal(written.slice(first, last + 1).join("\n").includes(next), true);
        }
        assert.equal(all.lines.length, 4);
        // Lines marked earlier move with the text around them.
        assert.deepEqual(all.move([[0, 0], [1, 1], [3, 3]]).map(([line]) => written[line]), ["pie", "last"]);
    }
    const single = LiveEdit.create(current, "apple");
    assert.equal(write(single, "orange").at(-1), current.replace("apple", "orange"));
});

test("the lines written by every edit of a response are marked in the final file", () => {
    const lives = new LiveEdits(), a = { file: "a.ts", session: "s" };
    const apply = (id, old, next) => {
        const edit = LiveEdit.create(lives.text(a) ?? "a\nb\nc\nd\ne\nf\n", old);
        lives.start(id, { ...a, edit });
        edit.add(0, next);
        edit.end();
    };
    apply("1", "d\ne", "d\nD1\nD2\ne");
    // Its context overlaps the first edit, which stays marked.
    apply("2", "b\nc\nd\nD1", "b\nB\nc\nd\nD1");
    apply("3", "f", "F");
    assert.equal(lives.text(a), "a\nb\nB\nc\nd\nD1\nD2\ne\nF\n");
    assert.deepEqual(lives.confirm("1").earlier, []);
    assert.deepEqual(lives.confirm("2").earlier, [[5, 6]]);
    assert.deepEqual(lives.confirm("3").earlier, [[5, 6], [2, 2]]);
    apply("4", "f", "");
    assert.deepEqual(lives.confirm("4").earlier, []);
});
