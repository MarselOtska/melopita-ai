const test = require("node:test");
const assert = require("node:assert/strict");
const { closingTime, PlaybackClock } = require("../out/playback-clock");
const { Replay } = require("../out/replay");

const idle = { files: 0, steps: 0 };

function play(text, speed = "auto", waiting = idle, limit = null) {
    const replay = Replay.create(text, [], true, true);
    const clock = new PlaybackClock(replay);
    const frames = [];
    for (let ms = 40; ms <= 120000; ms += 40) {
        const frame = clock.tick(40, speed, limit, waiting);
        if (frame === "text") frames.push({ ms, cursor: replay.cursor });
        if (frame === "expired" || replay.done) {
            if (replay.done) assert.equal(replay.text, text);
            return { ms, frames, expired: frame === "expired" };
        }
    }
    assert.fail("Playback failed to finish");
}

test("Auto gives short edits time to be read and grows slowly with the size of the edit", () => {
    const settings = require("../package.json").contributes.configuration.properties;
    assert.equal(settings["melopita.charactersPerSecond"].default, "auto");
    assert.equal(settings["melopita.maxSecondsPerEdit"].default, null);
    assert.ok(play("x").ms >= 600);
    const short = play("x".repeat(30));
    const medium = play("x".repeat(240));
    const long = play("x".repeat(1000));
    assert.ok(short.ms > 700 && short.ms < 1500);
    assert.ok(short.frames.length >= 15);
    assert.ok(medium.ms > 2000 && medium.ms < 3000);
    assert.ok(play("  process(item);\n".repeat(500)).ms < 4000, "done before an agent writes its next edit");
    assert.ok(long.ms > medium.ms && long.ms < 2 * medium.ms);
    assert.equal(long.expired, false);
});

test("Auto pauses briefly after a newline without speeding through the next line", () => {
    const { frames } = play("first\nsecond");
    const line = frames.findIndex(f => f.cursor === 6);
    assert.ok(line > 0);
    assert.ok(frames[line + 1].ms - frames[line].ms >= 120);
    assert.equal(frames[line + 1].cursor, 7);
    assert.equal(play("first\nsecond", 25).ms, 480);
});

test("Auto types most of a large edit early, then settles into natural typing", () => {
    const text = "x".repeat(1000);
    const { ms, frames } = play(text);
    const at = time => frames.filter(f => f.ms <= time).at(-1).cursor;
    assert.ok(at(1000) > 550, "a short answer should still show most of the edit being typed");
    const first = at(1000), last = 1000 - at(ms - 1000);
    assert.ok(first > 4 * last && last > 100);
});

test("ordinary code flows without stalls or jumps until the replay slows to a typing pace", () => {
    const { frames } = play("        const value = await readSnapshot(directory, id);\n".repeat(12));
    for (let i = 1; i < frames.length; i++) assert.ok(frames[i].cursor - frames[i - 1].cursor <= 20);
    assert.ok(frames.filter((f, i) => i && f.ms - frames[i - 1].ms >= 160).length <= 3);
});

test("edits that arrive during a replay speed it up gradually without expiring it", () => {
    const replay = Replay.create("x".repeat(400), [], true, true);
    const clock = new PlaybackClock(replay);
    for (let i = 0; i < 30; i++) clock.tick(40, "auto", null, idle);
    const advance = waiting => {
        const before = replay.cursor;
        for (let i = 0; i < 5; i++) assert.notEqual(clock.tick(40, "auto", null, waiting), "expired");
        return replay.cursor - before;
    };
    const before = advance(idle);
    const first = advance({ files: 2, steps: 600 });
    assert.ok(before > 0 && first > before && first < 3 * before);
    assert.ok(advance({ files: 2, steps: 600 }) > first);
});

test("a finished turn types what is left of its files quickly, without cutting them", () => {
    const text = "    const value = compute(input);\n".repeat(60);
    for (const [files, typed] of [[1, 1500], [1, 0], [2, 1500], [3, 0], [5, 0]]) {
        let left = closingTime(files);
        assert.ok(left <= 2000);
        for (let waiting = files - 1; waiting >= 0; waiting--) {
            const replay = Replay.create(text, [], true, true);
            const clock = new PlaybackClock(replay);
            if (waiting === files - 1) replay.step(typed);
            let frames = 0;
            while (!replay.done) {
                const before = replay.cursor;
                assert.notEqual(clock.tick(40, "auto", null, { files: waiting, steps: waiting * text.length }, left), "expired");
                left -= 40;
                if (replay.cursor > before) frames++;
                assert.ok(replay.cursor - before < text.length / 3, "each file is still seen being written");
            }
            assert.ok(frames >= 6);
        }
        assert.ok(left >= -40);
    }
});

test("closing never slows typing down and releases selections and pauses", () => {
    assert.ok(closingTime(1) >= 600 && closingTime(1) <= 1000);
    const open = new PlaybackClock(Replay.create("x".repeat(30), [], true, true));
    const closed = new PlaybackClock(Replay.create("x".repeat(30), [], true, true));
    for (let i = 0; i < 10; i++) {
        open.tick(40, "auto", null, idle);
        closed.tick(40, "auto", null, idle, closingTime(1) - i * 40);
    }
    assert.ok(closed.replay.cursor >= open.replay.cursor);
    const replay = Replay.create("keep\n", [{ start: 0, removed: ["old"], inserted: [] }], false, true);
    const clock = new PlaybackClock(replay);
    for (let ms = 0; !replay.done; ms += 40) {
        assert.ok(ms < 600);
        assert.notEqual(clock.tick(40, "auto", null, idle, closingTime(1) - ms), "expired");
    }
});

test("a manual speed shortens an edit by the files waiting, whatever their size", () => {
    const text = "x".repeat(1000);
    assert.equal(play(text, 30, { files: 2, steps: 10 }).ms, play(text, 30, { files: 2, steps: 9000 }).ms);
});

test("very large edits reveal groups of complete lines and unbroken text keeps moving", () => {
    const line = "  process(item);\n";
    const { frames, expired } = play(line.repeat(200));
    assert.equal(expired, false);
    assert.ok(frames.length > 10);
    assert.ok(frames.slice(0, 10).every(f => f.cursor % line.length === 0));
    const wide = play("x".repeat(4000));
    assert.ok(wide.frames[0].ms <= 300);
    assert.equal(wide.expired, false);
});

test("every file of a large patch is shown, and the whole patch is typed before it goes stale", () => {
    const content = "  process(item);\n".repeat(45);
    const steps = content.length;
    let total = 0;
    for (let files = 9; files >= 0; files--) {
        const { ms, expired } = play(content, "auto", { files, steps: files * steps });
        assert.ok(ms >= 400 && !expired);
        total += ms;
    }
    assert.ok(total < 16000);
    const last = play(content).ms;
    assert.ok(total - last < 10000, "the last file starts before the stale limit");
});

test("line batches preserve a partially typed line, Unicode, and the original suffix", () => {
    const tail = "return;\n";
    const final = "log('🦉');\nnext();\n" + tail;
    const replay = Replay.create(final, [], false, false, tail);
    replay.step(3);
    assert.equal(replay.text, "lo\n" + tail);
    assert.equal(replay.stepLines(2), 0);
    assert.equal(replay.stepLines(10), Array.from("g('🦉');\n").length);
    assert.equal(replay.text, "log('🦉');\n" + tail);
    replay.stepLines(100);
    assert.equal(replay.text, final);
    assert.equal(replay.cursor, final.length - tail.length);
    assert.equal(replay.done, true);
});

test("line budgets count code points and keep UTF-16 cursor offsets", () => {
    const replay = Replay.create("🦉\nabc", [], true, true);
    assert.equal(replay.remaining, 5);
    assert.equal(replay.stepLines(1), 0);
    assert.equal(replay.stepLines(2), 2);
    assert.equal(replay.text, "🦉\n");
    assert.equal(replay.cursor, 3);
    assert.equal(replay.remaining, 3);
    replay.step(3);
    assert.equal(replay.remaining, 0);
    assert.equal(replay.done, true);
});

test("batched steps match single steps across replacements, selections and newlines", () => {
    const final = "new🦉\nsecond\nkeep\nend\n";
    const edits = [
        { start: 0, removed: ["old🌙"], inserted: ["new🦉", "second"] },
        { start: 3, removed: ["removed"], inserted: [] }
    ];
    const single = Replay.create(final, edits, false, true);
    const batch = Replay.create(final, edits, false, true);
    for (let frame = 0; frame < 20 && !single.done; frame++) {
        batch.step(4);
        for (let step = 0; step < 4 && !single.done; step++) {
            single.step(1);
            if (single.selection) break;
        }
        assert.equal(batch.text, single.text);
        assert.equal(batch.cursor, single.cursor);
        assert.deepEqual(batch.selection, single.selection);
        assert.equal(batch.remaining, single.remaining);
    }
    assert.equal(batch.text, final);
    assert.equal(batch.remaining, 0);
});

test("numeric speed and time limits still apply and can change mid-edit", () => {
    assert.equal(play("x".repeat(40), 10).ms, 4000);
    assert.ok(play("x".repeat(1000), 30).ms <= 6000);
    assert.ok(play("x".repeat(1000), 30, { files: 2, steps: 0 }).ms <= 2000);
    assert.ok(play("x".repeat(1000), "auto", idle, 2).ms <= 2000);
    const replay = Replay.create("x".repeat(60), [], true, true);
    const clock = new PlaybackClock(replay);
    for (let i = 0; i < 25; i++) clock.tick(40, "auto", null, idle);
    const cursor = replay.cursor;
    for (let i = 0; i < 25; i++) clock.tick(40, 10, null, idle);
    assert.equal(replay.cursor - cursor, 10);
    assert.equal(clock.tick(4000, 10, null, idle), "expired");
});

test("whole-line selections stay visible, then disappear without a burst of typing", () => {
    const edits = [
        { start: 0, removed: ["old"], inserted: [] },
        { start: 1, removed: [], inserted: ["new"] }
    ];
    const replay = Replay.create("keep\nnew\n", edits, false, true);
    const clock = new PlaybackClock(replay);
    clock.tick(100, "auto", null, idle);
    assert.ok(clock.hold && replay.selection);
    assert.equal(clock.tick(100, "auto", null, idle), "cursor");
    while (clock.hold) clock.tick(40, "auto", null, idle);
    assert.equal(replay.selection, undefined);
    assert.equal(replay.text, "keep\n");
    assert.equal(clock.tick(40, "auto", null, idle), undefined);
});
