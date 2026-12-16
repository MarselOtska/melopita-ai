const test = require("node:test");
const assert = require("node:assert/strict");
const { macCodex } = require("../out/codex-client");

const home = "/Users/Test User";
const chat = "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex";
const standalone = "/Applications/Codex.app/Contents/Resources/codex";

test("macOS finds bundled Codex in system and user Applications without a shell PATH", async () => {
    for (const app of [chat, standalone, home + chat, home + standalone]) {
        assert.equal(await macCodex("", home, async file => file === app), app);
    }
});

test("macOS respects absolute PATH entries before falling back to app bundles", async () => {
    const installed = ["/opt/tools/codex", chat, "bin/codex", "codex"];
    assert.equal(await macCodex(":bin:/opt/tools", home, async file => installed.includes(file)), installed[0]);
    assert.equal(await macCodex("", home, async () => false), "codex");
});
