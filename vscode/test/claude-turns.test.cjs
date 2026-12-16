const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ClaudeTurns, endsTurn } = require("../out/claude-turns");

const row = value => JSON.stringify(value) + "\n";
const assistant = (stop_reason, content = [{ type: "text", text: "Done" }]) => row({ type: "assistant", message: { stop_reason, content } });
const user = content => row({ type: "user", message: { content } });
const interrupted = suffix => user([{ type: "text", text: `[Request interrupted by user${suffix}]` }]);
const toolResult = text => user([{ type: "tool_result", tool_use_id: "t", content: text }]);

function session(t, initial = "") {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "melopita-claude-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session.jsonl");
    fs.writeFileSync(file, initial);
    const turns = new ClaudeTurns();
    let now = 0;
    return {
        file, turns, append: text => fs.appendFileSync(file, text),
        async ended(turn) {
            // Wait for this read to settle before checking either outcome.
            // Keep the simulated clock still so a second read cannot start.
            turn.finished(now += 200);
            const transcript = turns.recent.get(file);
            const deadline = Date.now() + 5000;
            while (transcript.checking) {
                assert.ok(Date.now() < deadline, "timed out reading the Claude transcript");
                await new Promise(resolve => setTimeout(resolve, 5));
            }
            return turn.finished(now + 1);
        }
    };
}

test("only a final response or a real interruption ends a Claude turn", () => {
    for (const end of [assistant("end_turn"), assistant("stop_sequence"), interrupted(""), interrupted(" for tool use"),
        user("[Request interrupted by user]")]) assert.equal(endsTurn(end), true);
    const quoted = assistant("end_turn") + interrupted("");
    for (const other of [assistant("tool_use"), assistant(null), assistant("max_tokens"), "{bad", "", toolResult(quoted),
        toolResult("[Request interrupted by user]"), user(quoted), user("Why [Request interrupted by user]?"),
        row({ type: "user", toolUseResult: { stop_reason: "end_turn" }, message: { content: [] } }),
        assistant("tool_use", [{ type: "tool_use", input: { stop_reason: "end_turn" } }])]) {
        assert.equal(endsTurn(other), false, other);
    }
});

test("an edit ends with its own turn, not with an earlier or a later one", async t => {
    const s = session(t, assistant("end_turn"));
    const { turns } = s;
    const first = turns.edit(s.file);
    assert.equal(await s.ended(first), false, "the previous turn had already ended");
    s.append(toolResult("ok") + assistant("tool_use"));
    const second = turns.edit(s.file);
    assert.equal(await s.ended(first), false);
    s.append(interrupted(""));
    assert.equal(await s.ended(first), true);
    assert.equal(second.finished(), true, "files of one turn share the same read");
    s.append(user("Continue") + assistant("tool_use"));
    const next = turns.edit(s.file);
    assert.equal(await s.ended(next), false);
    assert.equal(first.finished(), true);
    s.append(assistant("end_turn"));
    assert.equal(await s.ended(next), true);
});

test("turns read together keep their own ends, across partial rows and long tool results", async t => {
    const s = session(t);
    const { turns } = s;
    const first = turns.edit(s.file);
    s.append(assistant("end_turn"));
    const second = turns.edit(s.file);
    assert.equal(await s.ended(first), true);
    assert.equal(second.finished(0), false);
    const end = assistant("end_turn", [{ type: "text", text: "Fatto 🦉" }]);
    s.append(toolResult("x".repeat(5 * 1024 * 1024)) + end.slice(0, 30));
    for (let i = 0; i < 4; i++) assert.equal(await s.ended(second), false);
    s.append(end.slice(30));
    assert.equal(await s.ended(second), true);
});

test("a missing transcript leaves the replay running", async t => {
    const s = session(t);
    const { turns } = s;
    for (const invalid of [undefined, "session.jsonl", path.join(path.dirname(s.file), "other.jsonl"), path.dirname(s.file)]) {
        assert.equal(turns.edit(invalid), undefined);
    }
    const turn = turns.edit(s.file);
    fs.rmSync(s.file);
    assert.equal(await s.ended(turn), false);
    s.append(assistant("end_turn"));
    assert.equal(await s.ended(turn), true);
});
