const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { installedCli, resolveCli, bundledInstaller } = require("../out/cli");
const { inspectCli, discoverAgents } = require("../out/cli-status");
const fs = require("node:fs/promises");
const os = require("node:os");

function host(platform, files, env = {}) {
    const home = platform === "win32" ? "C:\\Users\\me" : "/home/me";
    return { platform, env, home, exists: file => files.includes(file) };
}

const ext = path.join("ext", "melopita-1.0.0");
const winInstalled = path.join("C:\\Users\\me", ".cargo", "bin", "melopita.exe");
const winBundled = path.join(ext, "bin", "melopita.exe");

test("the installed CLI wins over the bundled copy, so hooks and the editor agree", () => {
    assert.equal(resolveCli(ext, host("win32", [winInstalled, winBundled])), winInstalled);
});

test("before setup the extension runs the CLI it ships with", () => {
    assert.equal(resolveCli(ext, host("win32", [winBundled])), winBundled);
});

test("without an installed or bundled CLI, PATH decides", () => {
    assert.equal(resolveCli(ext, host("linux", [])), "melopita");
    assert.equal(resolveCli(ext, host("win32", [])), "melopita.exe");
});

test("CARGO_HOME moves the installed CLI", () => {
    const cargo = path.join("D:\\tools", "cargo");
    assert.equal(installedCli(host("win32", [], { CARGO_HOME: cargo })), path.join(cargo, "bin", "melopita.exe"));
});

test("Windows offers its own installer only in the platform package", () => {
    const installer = path.join(ext, "bin", "melopita-setup.exe");
    assert.deepEqual(bundledInstaller(ext, host("win32", [installer])), { kind: "windows", file: installer });
    assert.equal(bundledInstaller(ext, host("win32", [])), undefined);
    assert.equal(bundledInstaller(ext, host("linux", [installer])), undefined);
});

for (const platform of ["darwin", "linux"]) test(platform + " runs the bundle and can install it over an older copy", () => {
    const file = path.join(ext, "bin", "melopita");
    const cargo = path.resolve("custom cargo");
    const installed = path.join(cargo, "bin", "melopita");
    const fresh = host(platform, [file]);
    const upgrade = host(platform, [installed, file], { CARGO_HOME: cargo });
    assert.equal(resolveCli(ext, fresh), file);
    assert.equal(resolveCli(ext, upgrade), installed);
    for (const system of [fresh, upgrade]) {
        assert.deepEqual(bundledInstaller(ext, system), { kind: "unix", file });
    }
    assert.equal(bundledInstaller(ext, host(platform, [])), undefined);
    assert.equal(installedCli(host(platform, [], { CARGO_HOME: "." })), installedCli(fresh));
});

test("the panel compares CLI versions and offers install, update or repair only when needed", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "melopita-versions-"));
    const original = process.env.CARGO_HOME;
    process.env.CARGO_HOME = path.join(root, "cargo");
    t.after(async () => {
        if (original === undefined) delete process.env.CARGO_HOME;
        else process.env.CARGO_HOME = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    const installed = installedCli();
    const bundle = path.join(root, "bin", path.basename(installed));
    const check = current => inspectCli(root, async file => file === bundle
        ? { version: "0.1.10", build: "test" } : current && { version: current });
    assert.equal((await check("0.1.2")).action, undefined);
    await fs.mkdir(path.dirname(bundle));
    await fs.writeFile(bundle, "");
    if (process.platform === "win32") await fs.writeFile(path.join(root, "bin", "melopita-setup.exe"), "");
    assert.equal((await check()).action, "Install CLI Globally");
    const bundled = await check();
    assert.equal(bundled.label, "Bundled v0.1.10");
    assert.equal(bundled.build.channel, "Test");
    assert.equal(bundled.bundled, undefined);
    await fs.mkdir(path.dirname(installed), { recursive: true });
    await fs.writeFile(installed, "");
    assert.equal((await check()).action, "Reinstall CLI");
    assert.equal((await check("0.1.9")).action, "Update CLI");
    assert.equal((await check("0.1.10-beta.1")).action, "Update CLI");
    assert.equal((await check("0.1.10")).detail, "Up to date");
    assert.equal((await check("0.1.10")).canReinstall, true);
    assert.equal((await check("0.2.0")).canReinstall, false);
    assert.equal((await check("0.2.0")).action, undefined);
    // Same semver is not evidence that installing the VSIX updated the global CLI.
    await fs.writeFile(installed, "previous build");
    const different = await check("0.1.10");
    assert.equal(different.label, "Global v0.1.10");
    assert.equal(different.build.channel, "Unmarked");
    assert.equal(different.bundled.build.channel, "Test");
    assert.notEqual(different.build.id, different.bundled.build.id);
    assert.equal(different.detail, "Same version, different builds.");
    assert.equal(different.action, undefined);
    const local = await inspectCli(root, async file => ({
        version: "0.1.10", build: file === installed ? "Auto" : "release"
    }));
    assert.equal(local.build.channel, "Test");
    assert.equal(local.build.name, "Auto");
    assert.equal(local.bundled.build.channel, "Release");
});

test("CLI checks share probes, retry failures and notice an atomic same-size replacement", async t => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "melopita-probe-"));
    const original = process.env.CARGO_HOME;
    process.env.CARGO_HOME = root;
    t.after(async () => {
        if (original === undefined) delete process.env.CARGO_HOME;
        else process.env.CARGO_HOME = original;
        await fs.rm(root, { recursive: true, force: true });
    });
    const file = installedCli();
    await fs.mkdir(path.dirname(file));
    await fs.writeFile(file, "first");
    let attempts = 0;
    const reader = async file => {
        if (++attempts === 1) return undefined;
        return { version: "1.0.0", build: await fs.readFile(file, "utf8") };
    };
    const check = () => inspectCli(path.join(root, "universal"), reader);
    assert.equal((await check()).build, undefined);
    const [a, b] = await Promise.all([check(), check()]);
    assert.equal(a.build.name, "first");
    assert.deepEqual(b, a);
    assert.deepEqual(await check(), a);
    assert.equal(attempts, 2);
    await fs.writeFile(file + ".next", "other");
    await fs.rename(file + ".next", file);
    const updated = await check();
    assert.equal(updated.build.name, "other");
    assert.notEqual(updated.build.id, a.build.id);
    assert.equal(attempts, 3);
});

test("the panel reads the CLI's own test label and still accepts legacy --version",
    { skip: process.platform === "win32" }, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "melopita-build-"));
        const original = process.env.CARGO_HOME;
        process.env.CARGO_HOME = root;
        t.after(async () => {
            if (original === undefined) delete process.env.CARGO_HOME;
            else process.env.CARGO_HOME = original;
            await fs.rm(root, { recursive: true, force: true });
        });
        const cli = installedCli();
        await fs.mkdir(path.dirname(cli));
        await fs.writeFile(cli, `#!/bin/sh
[ "$*" = "--version --json" ] || exit 1
echo '{"version":"1.0.0-beta.2+local","build":"Timing"}'
`, { mode: 0o755 });
        const active = await inspectCli(path.join(root, "universal"));
        assert.equal(active.label, "Global v1.0.0-beta.2");
        assert.equal(active.build.channel, "Test");
        assert.equal(active.build.name, "Timing");
        assert.match(active.build.id, /^[a-f0-9]{8}$/);
        await fs.writeFile(cli, '#!/bin/sh\n[ "$*" = "--version" ] || exit 1\necho "melopita 1.0.0+local"\n');
        const legacy = await inspectCli(path.join(root, "universal"));
        assert.equal(legacy.build.channel, "Unmarked");
        assert.equal(legacy.label, "Global v1.0.0");
    });

test("CLI discovery keeps Desktop separate from Gemini CLI and distinguishes empty results from errors",
    { skip: process.platform === "win32" }, async t => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "melopita-agents-"));
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        await fs.mkdir(path.join(root, "bin"));
        const scan = async output => {
            await fs.writeFile(path.join(root, "bin", "melopita"),
                "#!/bin/sh\n[ \"$*\" = 'agents --json' ] || exit 1\necho '" + output + "'\n", { mode: 0o755 });
            return discoverAgents(root);
        };
        assert.deepEqual(await scan('{"agents":["antigravity","claude-code"]}'), new Map([["antigravity", "cli"], ["claude-code", "cli"]]));
        assert.deepEqual(await scan('{"agents":["claude-code","codex"],"desktop":["claude-code"]}'),
            new Map([["claude-code", "desktop"], ["codex", "cli"]]));
        assert.deepEqual(await scan('{"agents":["gemini"]}'), new Map([["gemini", "cli"]]));
        assert.deepEqual(await scan('{"agents":[]}'), new Map());
        assert.equal(await scan('{"agents":[42]}'), undefined);
        assert.equal(await scan("unknown command"), undefined);
    });
