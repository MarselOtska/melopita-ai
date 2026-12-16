// Runs in the extension host, started by run.cjs.
const vscode = require("vscode");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = vscode.workspace.workspaceFolders[0].uri.fsPath;
const cli = path.join(process.env.CARGO_HOME, "bin", process.platform === "win32" ? "melopita.exe" : "melopita");
const log = line => fs.appendFileSync(process.env.MELOPITA_TEST_LOG, line + "\n");
let calls = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function melopita(args, input, env = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(cli, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["pipe", "ignore", "inherit"] });
        child.on("error", reject);
        child.on("exit", resolve);
        child.stdin.end(input.map(line => JSON.stringify(line)).join("\n") + "\n");
    });
}

/** Writes a file, or what replaces `old` in it, piece by piece as the model does,
 * until `stop` is called or the text ends. */
function writer(file, session, text, old, pace = 60) {
    const child = spawn(cli, ["hook", "--agent", "claude-code", "--live"], { cwd: root, stdio: ["pipe", "ignore", "inherit"],
        env: { ...process.env, CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: root } });
    const id = "call-" + ++calls, json = JSON.stringify({ file_path: file, ...old ? { old_string: old, new_string: text } : { content: text } });
    const send = message => child.stdin.write(JSON.stringify({ id, ...message }) + "\n");
    send({ tool: old ? "Edit" : "Write" });
    let at = 0;
    const timer = setInterval(() => {
        if (at >= json.length) return stop();
        send({ json: json.slice(at, at += 30) });
    }, pace);
    const exited = new Promise(resolve => child.on("exit", resolve));
    function stop() { clearInterval(timer); child.stdin.end(); return exited; }
    return { stop, exited, pause: () => clearInterval(timer), progress: () => at / json.length };
}

/** What the read-only preview of a file shows, if its tab is open. */
function preview(file) {
    const open = vscode.window.tabGroups.all.flatMap(group => group.tabs)
        .find(tab => tab.input?.uri?.scheme === "melopita-playback" && tab.input.uri.fsPath === file);
    return open && vscode.workspace.textDocuments.find(doc => doc.uri.toString() === open.input.uri.toString())?.getText();
}
async function shows(file, expected) {
    let seen;
    for (let i = 0; i < 80; i++, await sleep(50)) if ((seen = preview(file)) === expected) return;
    assert.equal(seen, expected);
}

/** As `shows`, and nothing that was still queued replaces it. */
async function stays(file, expected) {
    await shows(file, expected);
    await sleep(700);
    assert.equal(preview(file), expected);
}

async function until(condition) {
    for (let i = 0; i < 100; i++, await sleep(50)) if (condition()) return;
    assert.fail("timed out: " + condition);
}

function project(name, text) {
    const file = path.join(root, name);
    if (text !== undefined) fs.writeFileSync(file, text);
    const claude = (session, tool, input, agent_id) => {
        const id = "call-" + ++calls;
        return melopita(["hook", "--agent", "claude-code", "--live"],
            [{ id, tool, agent_id }, { id, json: JSON.stringify({ file_path: file, ...input }) }],
            { CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: root }).then(() => id);
    };
    const cancel = (session, id) => melopita(["hook", "--agent", "claude-code", "--live"], [{ id, tool: "Edit", cancel: file }],
        { CLAUDE_CODE_SESSION_ID: session, CLAUDE_PROJECT_DIR: root });
    const hook = (session, event) => melopita(["hook", "--agent", "claude-code", "--editor"], [{ session_id: session, cwd: root, ...event }]);
    const codex = (...events) => melopita(["live", "--events"], events);
    return { file, claude, cancel, hook, codex };
}
const patch = (item, file, diff, type = "update") => ({ method: "item/fileChange/patchUpdated",
    params: { threadId: "thread", turnId: "turn", itemId: item, changes: [{ path: file, kind: { type }, diff }] } });
const ended = (item, status) => ({ method: "item/completed",
    params: { threadId: "thread", turnId: "turn", item: { type: "fileChange", id: item, status, changes: [] } } });
const setting = (name, value) => vscode.workspace.getConfiguration("melopita").update(name, value, vscode.ConfigurationTarget.Global);
const toggle = () => vscode.commands.executeCommand("melopita.toggleFollow");

const tests = {
    async "Claude: an applied edit opens the file"() {
        const { file, claude, hook } = project("applied.txt", "one\ntwo\n");
        const id = await claude("applied", "Edit", { old_string: "two", new_string: "2" });
        await shows(file, "one\n2\n");
        assert.equal(fs.readFileSync(file, "utf8"), "one\ntwo\n");
        fs.writeFileSync(file, "one\n2\n");
        await hook("applied", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_use_id: id,
            tool_input: { file_path: file, old_string: "two", new_string: "2" },
            tool_response: { structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" one", "-two", "+2"] }] } });
        await shows(file, undefined);
        assert.equal(vscode.window.activeTextEditor?.document.uri.fsPath, file);
    },
    async "Claude: replace_all changes every occurrence"() {
        const { file, claude, hook } = project("all.txt", "apple\npie\napple\n");
        await claude("all", "Edit", { old_string: "apple", new_string: "orange", replace_all: true });
        await shows(file, "orange\npie\norange\n");
        await hook("all", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: turning Follow off closes the preview, and another session starts from disk"() {
        const { file, claude, hook } = project("sessions.txt", "one\ntwo\n");
        await claude("first", "Edit", { old_string: "two", new_string: "unconfirmed" });
        await shows(file, "one\nunconfirmed\n");
        await toggle();
        await shows(file, undefined);
        await toggle();
        await shows(file, "one\nunconfirmed\n");
        await claude("second", "Edit", { old_string: "one", new_string: "ONE" });
        await shows(file, "ONE\ntwo\n");
        await hook("first", { hook_event_name: "Stop" });
        await hook("second", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: following again in the middle of a file continues with what is being written"() {
        const { file, hook } = project("resume.txt");
        const text = Array.from({ length: 120 }, (_, i) => `line ${i} of a long file\n`).join("");
        const writing = writer(file, "resume", text);
        await until(() => preview(file)?.length > 100);
        await toggle();
        await shows(file, undefined);
        await sleep(1000);
        assert.equal(preview(file), undefined);
        await toggle();
        await until(() => preview(file)?.length > 300);
        assert.ok(writing.progress() < 0.9, "it has to resume before the file is complete");
        assert.ok(text.startsWith(preview(file)));
        await writing.exited;
        await shows(file, text);
        // Waiting to be applied, it also comes back without any further piece.
        await toggle();
        await shows(file, undefined);
        await toggle();
        await shows(file, text);
        await hook("resume", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: a preview the user closes stays closed"() {
        const { file } = project("closed.txt");
        const writing = writer(file, "closed", "some text to write\n".repeat(80));
        await until(() => preview(file)?.length > 100);
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
        await sleep(1500);
        assert.ok(writing.progress() < 1);
        assert.equal(preview(file), undefined);
        await writing.stop();
    },
    async "Claude: a response cut short closes the preview"() {
        const { file } = project("stopped.txt");
        const writing = writer(file, "stopped", "some text to write\n".repeat(80));
        await until(() => preview(file)?.length > 100);
        await writing.stop();
        await shows(file, undefined);
        assert.equal(fs.existsSync(file), false);
    },
    async "Claude: two sessions waiting on the same file stay apart"() {
        const { file, claude, hook } = project("both.txt", "one\ntwo\n");
        await claude("left", "Edit", { old_string: "two", new_string: "unconfirmed" });
        await shows(file, "one\nunconfirmed\n");
        await claude("right", "Edit", { old_string: "one", new_string: "ONE" });
        await shows(file, "ONE\ntwo\n");
        await hook("left", { hook_event_name: "Stop" });
        await hook("right", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: edits waiting together come back in the order they were written"() {
        const { file, claude, hook } = project("order.txt", "one\ntwo\n");
        await claude("order", "Edit", { old_string: "one", new_string: "ONE" });
        await shows(file, "ONE\ntwo\n");
        await claude("order", "Edit", { old_string: "two", new_string: "TWO" });
        await shows(file, "ONE\nTWO\n");
        await toggle();
        await shows(file, undefined);
        await toggle();
        await stays(file, "ONE\nTWO\n");
        await setting("charactersPerSecond", 80);
        try { await shows(file, undefined); } finally { await setting("charactersPerSecond", undefined); }
        await stays(file, "ONE\nTWO\n");
        await hook("order", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: a cancelled edit gives way to the one still waiting"() {
        const { file, claude, cancel, hook } = project("cancelled.txt", "one\ntwo\n");
        await claude("below", "Edit", { old_string: "one", new_string: "LEFT" });
        await shows(file, "LEFT\ntwo\n");
        const above = await claude("above", "Edit", { old_string: "two", new_string: "RIGHT" });
        await shows(file, "one\nRIGHT\n");
        await cancel("above", above);
        await stays(file, "LEFT\ntwo\n");
        // The same while the second one is still being written.
        const writing = writer(file, "above", "some text to write\n".repeat(80));
        await until(() => preview(file)?.startsWith("some text"));
        await writing.stop();
        await stays(file, "LEFT\ntwo\n");
        // And within one conversation.
        const next = await claude("below", "Edit", { old_string: "two", new_string: "2" });
        await shows(file, "LEFT\n2\n");
        await cancel("below", next);
        await stays(file, "LEFT\ntwo\n");
        await claude("below", "Edit", { old_string: "two", new_string: "again" });
        await stays(file, "LEFT\nagain\n");
        await hook("below", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: cancelling the first of two edits leaves only the second"() {
        const { file, claude, cancel, hook } = project("first.txt", "one\ntwo\n");
        const first = await claude("below", "Edit", { old_string: "one", new_string: "ONE" });
        await shows(file, "ONE\ntwo\n");
        await claude("below", "Edit", { old_string: "two", new_string: "SECOND" });
        await shows(file, "ONE\nSECOND\n");
        await cancel("below", first);
        await stays(file, "one\nSECOND\n");
        await toggle();
        await shows(file, undefined);
        await toggle();
        await stays(file, "one\nSECOND\n");
        await hook("below", { hook_event_name: "Stop" });
        await shows(file, undefined);
        // While the second one is being written and the model pauses.
        const next = await claude("below", "Edit", { old_string: "one", new_string: "ONE" });
        await shows(file, "ONE\ntwo\n");
        const writing = writer(file, "below", "some text to write\n".repeat(80), "two");
        await until(() => preview(file)?.length > 100);
        writing.pause();
        await sleep(700);
        const paused = preview(file);
        assert.ok(paused.startsWith("ONE\nsome text"));
        await cancel("below", next);
        await stays(file, "one" + paused.slice(3));
        await writing.stop();
        await shows(file, undefined);
        await hook("below", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: Manual speed closes the preview"() {
        const { file, claude, hook } = project("manual.txt", "one\n");
        await claude("manual", "Edit", { old_string: "one", new_string: "two" });
        await shows(file, "two\n");
        await setting("charactersPerSecond", 80);
        try { await shows(file, undefined); } finally { await setting("charactersPerSecond", undefined); }
        await shows(file, "two\n");
        await hook("manual", { hook_event_name: "Stop" });
        await shows(file, undefined);
    },
    async "Claude: the end of a session closes what its subagents were writing"() {
        const { file, claude, hook } = project("subagent.txt", "one\n");
        await claude("parent", "Edit", { old_string: "one", new_string: "two" }, "a1b2");
        await shows(file, "two\n");
        await hook("parent", { hook_event_name: "Stop" });
        await sleep(500);
        assert.equal(preview(file), "two\n", "a subagent outlives the turn");
        await hook("parent", { hook_event_name: "SessionEnd" });
        await shows(file, undefined);
    },
    async "Codex: a failed patch closes and the next attempt is shown"() {
        const { file, codex } = project("retry.txt");
        await codex(patch("bad", file, "first\n", "add"));
        await shows(file, "first\n");
        await codex(patch("bad", file, "first\n", "add"), ended("bad", "failed"));
        await shows(file, undefined);
        await codex(patch("good", file, "second\n", "add"));
        await shows(file, "second\n");
        // This client never reported the outcome of the previous call.
        await codex(patch("better", file, "third\n", "add"));
        await shows(file, "third\n");
        await codex(patch("good", file, "late\n", "add"));
        await sleep(500);
        assert.equal(preview(file), "third\n");
        await codex(patch("better", file, "third\n", "add"), ended("better", "declined"));
        await shows(file, undefined);
        assert.equal(fs.existsSync(file), false);
    },
    async "Codex: end-of-file markers and unified diffs are shown"() {
        for (const [name, diff] of [["eof", "@@\n-same\n+new\n*** End of File\n"],
            ["unified", "--- a/x\n+++ b/x\n@@ -3 +3 @@\n-same\n+new\n"]]) {
            const { file, codex } = project(name + ".txt", "same\nb\nsame\n");
            await codex(patch(name, file, diff));
            await shows(file, "same\nb\nnew\n");
            await codex(patch(name, file, diff), ended(name, "failed"));
            await shows(file, undefined);
        }
    }
};

exports.run = async () => {
    log(`VS Code ${vscode.version} on ${process.platform}`);
    // The first edit waits for the listener.
    await vscode.extensions.getExtension("MarselOtska.melopita").activate();
    await sleep(4000);
    let failed = 0;
    // Auto stays with one session for a while. Codex goes first: toggling Follow
    // keeps a choice for this workspace that overrides the default.
    for (const [name, run] of Object.entries(tests).sort(([a], [b]) => b.startsWith("Codex") - a.startsWith("Codex"))) {
        await setting("defaultFollow", name.startsWith("Codex") ? "agent:codex" : "agent:claude-code");
        try { await run(); log("ok   " + name); }
        catch (error) { failed++; log(`FAIL ${name}\n     ${String(error.message).replace(/\n/g, "\n     ")}`); }
        await vscode.commands.executeCommand("workbench.action.closeAllEditors");
    }
    log("done");
    if (failed) throw Error(failed + " failed");
};
