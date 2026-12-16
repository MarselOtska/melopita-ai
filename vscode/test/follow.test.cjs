const { test } = require("node:test");
const assert = require("node:assert/strict");
const { defaultFollow, isFinished, projectFollow, matches, Tracker, MAIN, STICKY_MS, ACTIVE_MS } = require("../out/follow");

test("ending a session or child signals only its own replays, even after activity resumes", () => {
    const tracker = new Tracker("auto");
    const main = { agent: "claude-code", session: "one" };
    const child = { ...main, subagent: "child" };
    tracker.observe(main);
    tracker.observe(child);
    tracker.observe({ ...main, session: "two" });
    const first = tracker.entry(main.agent, main.session);
    const worker = tracker.entry(child.agent, child.session, child.subagent);
    tracker.observe(child, { ended: true });
    assert.ok(worker.ended);
    assert.ok(!first.ended);
    tracker.endSession(main.agent, main.session);
    tracker.observe(main);
    assert.ok(first.ended);
    assert.ok(!tracker.entry(main.agent, main.session).ended);
    assert.ok(!tracker.entry(main.agent, "two").ended);
});

test("the end of a turn stops the main thread's replays without closing the session", () => {
    const tracker = new Tracker("auto");
    const main = { agent: "claude-code", session: "one" };
    const child = { ...main, subagent: "background" };
    tracker.endTurn(main.agent, main.session);
    assert.equal(tracker.entry(main.agent, main.session), undefined, "an unknown session is not listed");
    tracker.observe(main, {}, 0);
    tracker.observe(child, {}, 0);
    assert.ok(tracker.accept(main, 0));
    const first = tracker.entry(main.agent, main.session);
    tracker.endTurn(main.agent, main.session);
    assert.ok(isFinished(first));
    assert.ok(!first.ended && tracker.isActive(first, 1));
    assert.ok(!tracker.accept(child, 1), "the session keeps Auto's lock between turns");
    assert.ok(!isFinished(tracker.entry(child.agent, child.session, child.subagent)));
    tracker.observe(main, {}, 2);
    assert.ok(isFinished(first));
    assert.ok(!isFinished(tracker.entry(main.agent, main.session)));
    assert.ok(!isFinished(undefined));
});

test("the playback cursor identifies the writer by name and provider", () => {
    const tracker = new Tracker("auto");
    const codex = { agent: "codex", session: "s", subagent: "child-a" };
    const claude = { agent: "claude-code", session: "s", subagent: "child-b" };
    tracker.observe(codex, { kind: "default", title: "anteprima_hook" });
    tracker.observe(claude, { kind: "reviewer", title: "Review the hook" });
    assert.equal(tracker.cursorLabel(codex), "anteprima_hook (Codex)");
    assert.equal(tracker.cursorLabel(claude), "reviewer (Claude Code)");
    assert.equal(tracker.cursorLabel({ agent: "codex", session: "s" }), "Codex");
    assert.equal(tracker.cursorLabel({ ...claude, subagent: MAIN }), "Claude Code");
});

test("follow filters distinguish simultaneous sessions and unattributed legacy previews", () => {
    const target = { agent: "codex", session: "one" };
    assert.ok(matches(target, "codex", "one"));
    assert.ok(!matches(target, "codex", "two"));
    assert.ok(!matches(target, "claude-code", "one"));
    assert.ok(!matches(target, "codex"));
    assert.ok(!matches({ agent: "codex" }));
    assert.ok(matches({ agent: "codex" }, "codex", "two"));
    assert.ok(!matches("auto"));
    assert.ok(!matches("off", "codex", "one"));
});

test("a session target includes its subagents, a thread target only that thread", () => {
    const session = { agent: "claude-code", session: "s" };
    assert.ok(matches(session, "claude-code", "s", "a1"));
    assert.ok(matches(session, "claude-code", "s"));
    const main = { ...session, subagent: MAIN };
    assert.ok(matches(main, "claude-code", "s"));
    assert.ok(!matches(main, "claude-code", "s", "a1"));
    const sub = { ...session, subagent: "a1" };
    assert.ok(matches(sub, "claude-code", "s", "a1"));
    assert.ok(!matches(sub, "claude-code", "s", "a2"));
    assert.ok(!matches(sub, "claude-code", "s"));
});

test("legacy all restores as Auto without changing explicit targets or turning on Off", () => {
    const tracker = new Tracker("all");
    assert.equal(tracker.target, "auto");
    assert.equal(tracker.describe(tracker.target), "Auto");
    assert.ok(tracker.accept({ agent: "codex", session: "a" }, 0));
    assert.ok(!tracker.accept({ agent: "claude-code", session: "b" }, 1));
    assert.equal(tracker.describe(tracker.target), "Auto");
    assert.equal(new Tracker("off").target, "off");
    const agent = { agent: "codex", session: "a" };
    assert.deepEqual(new Tracker(agent).target, agent);
});

test("auto follows one agent until it is quiet, and frees the lock when it stops", () => {
    const t = new Tracker("auto");
    const a = { agent: "claude-code", session: "s", subagent: "a1" };
    const b = { agent: "claude-code", session: "s", subagent: "a2" };
    assert.ok(t.accept(a, 0));
    assert.ok(!t.accept(b, 1000));
    assert.ok(t.accept(a, 5000));
    assert.ok(!t.accept(b, 5000 + STICKY_MS - 1));
    assert.ok(!t.accept({}, 5001), "an unattributed preview waits while an agent holds the lock");
    assert.ok(t.accept(b, 5000 + STICKY_MS));
    t.observe(b, { ended: true }, 5000 + STICKY_MS + 1);
    assert.ok(t.accept(a, 5000 + STICKY_MS + 2), "a stopped subagent releases the lock at once");
    t.setTarget("off");
    t.setTarget("auto");
    assert.ok(t.accept(b, 5000 + STICKY_MS + 3));
});

test("hidden lists active agents the target leaves out, and the status timer stops when idle", () => {
    const t = new Tracker({ agent: "claude-code", session: "s", subagent: "a1" });
    t.observe({ agent: "claude-code", session: "s", subagent: "a1" }, {}, 0);
    t.observe({ agent: "claude-code", session: "s", subagent: "a2" }, { kind: "Explore" }, 100);
    t.observe({ agent: "codex", session: "c" }, {}, 200);
    assert.deepEqual(t.hidden(300).map(e => e.subagent + "@" + e.session), ["a2@s", MAIN + "@c"]);
    assert.equal(t.hidden(200 + ACTIVE_MS).length, 0);
    assert.ok(t.nextChange(300) > 0);
    assert.equal(t.nextChange(200 + ACTIVE_MS), undefined);
    t.setTarget("auto");
    assert.equal(t.hidden(300).length, 0);
    t.endSession("codex", "c");
    t.setTarget("off");
    assert.equal(t.hidden(300).length, 2);
});

test("sessions group threads, names use titles, and saved activity is bounded and sanitized", () => {
    const t = new Tracker("auto");
    t.observe({ agent: "claude-code", session: "session-1" }, { title: "Refactor hook" }, 10);
    t.observe({ agent: "claude-code", session: "session-1", subagent: "a1b2c3d4e5" }, { kind: "Explore", title: "Find parser" }, 20);
    const [session] = t.sessions();
    assert.deepEqual(session.threads.map(e => e.subagent), [MAIN, "a1b2c3d4e5"]);
    assert.equal(t.describe({ agent: "claude-code", session: "session-1" }), "Claude Code · Refactor hook");
    assert.equal(t.describe({ agent: "claude-code", session: "session-1", subagent: "a1b2c3d4e5" }), "Claude Code › Explore · a1b2c3d4");
    for (let i = 0; i < 100; i++) t.observe({ agent: "codex", session: "c" + i }, {}, 100 + i);
    assert.equal(t.sessions().length, 64);
    const saved = t.saved();
    assert.equal(saved.length, 32);
    const restored = new Tracker("auto", [...saved, { agent: "evil", session: "x", subagent: MAIN, seen: 1 }, null], 200);
    assert.equal(restored.sessions().length, 32);
    assert.equal(new Tracker("auto", saved, 200 + 25 * 3600_000).sessions().length, 0);
    assert.equal(new Tracker("auto", "garbage").sessions().length, 0);
});

test("projects inherit only without an explicit mode, including legacy choices", () => {
    const target = { agent: "custom", session: "s" };
    assert.equal(projectFollow(undefined), undefined);
    assert.equal(projectFollow(undefined, false), "off");
    assert.equal(projectFollow(undefined, true), "auto");
    assert.equal(projectFollow("all"), "auto");
    assert.equal(projectFollow("off", true), "off");
    assert.equal(projectFollow(target), target);
    assert.equal(defaultFollow("auto"), "auto");
    assert.deepEqual(defaultFollow("agent:custom-1"), { agent: "custom-1" });
    for (const value of ["off", "agent:", "agent:codex/session", null, 5]) {
        assert.equal(defaultFollow(value), "off");
    }
});
