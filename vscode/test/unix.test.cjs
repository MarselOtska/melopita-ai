const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { installUnixCli, shellProfile, addToShellPath, stripZshMarker, unixShell } = require("../out/unix");

test("Linux prefers Bash and falls back to shells with VS Code integration", () => {
    const shell = (...files) => unixShell("linux", file => files.includes(file));
    assert.equal(shell("/bin/bash", "/usr/bin/zsh"), "/bin/bash");
    assert.equal(shell("/usr/bin/zsh"), "/usr/bin/zsh");
    assert.equal(shell("/usr/bin/pwsh"), "/usr/bin/pwsh");
    assert.equal(shell("/bin/sh"), undefined);
    assert.equal(unixShell("darwin"), "/bin/zsh");
    assert.equal(unixShell("win32"), undefined);
});

test("the zsh prompt redraw stays out of command output, including after printf", () => {
    const marker = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m      \r \r";
    for (const text of ["", "100%", "one\r\ntwo\r\n", "%      \r \r"]) {
        assert.equal(stripZshMarker(text + marker), text);
        assert.equal(stripZshMarker(text), text);
    }
});

async function tempDir(t) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "melopita cli-"));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    return root;
}

test("agent zsh keeps the user's tools and hooks without Oh My Posh prompt events", {
    skip: process.platform !== "darwin"
}, async t => {
    const root = await tempDir(t);
    await fs.writeFile(path.join(root, ".zshenv"), "export PROBE=loaded\n");
    await fs.writeFile(path.join(root, ".zshrc"),
        'export PROBE="$PROBE-rc"\nprecmd_functions=(first _omp_precmd last)\npreexec_functions=(_omp_preexec other)\n');
    const shell = path.resolve(__dirname, "../shell");
    const output = execFileSync("/bin/zsh", ["-fc",
        'source "$ZDOTDIR/.zshrc"; print -r -- "$PROBE|$precmd_functions|$preexec_functions|$ZDOTDIR|$USER_ZDOTDIR"'], {
        env: { ...process.env, ZDOTDIR: shell, MELOPITA_USER_ZDOTDIR: root, VSCODE_INJECTION: "1" }, encoding: "utf8"
    });
    assert.equal(output.trim(), `loaded-rc|first last|other|${root}|${root}`);
});

test("the CLI is executable after installation and a failed upgrade keeps the old binary", {
    skip: process.platform === "win32"
}, async t => {
    const root = await tempDir(t);
    const source = path.join(root, "bundle");
    const bin = path.join(root, "new cargo", "bin");
    const destination = path.join(bin, "melopita");
    for (const version of ["0.1.2", "0.1.3"]) {
        await fs.writeFile(source, '#!/bin/sh\necho "melopita ' + version + '"\n', { mode: 0o644 });
        await installUnixCli(source, destination);
        assert.equal(execFileSync(destination, ["--version"], { encoding: "utf8" }).trim(), "melopita " + version);
    }
    await fs.writeFile(source, "#!/bin/sh\necho invalid\n");
    await assert.rejects(installUnixCli(source, destination), /version check/);
    assert.equal(execFileSync(destination, ["--version"], { encoding: "utf8" }).trim(), "melopita 0.1.3");
    assert.deepEqual(await fs.readdir(bin), ["melopita"]);
    await assert.rejects(installUnixCli(source, "bin/melopita"), /absolute/);
});

test("the optional PATH prompt honors ZDOTDIR and skips other shells and existing entries", () => {
    const bin = "/tmp/cargo/bin";
    const env = { SHELL: "/bin/zsh", ZDOTDIR: "/tmp/settings", PATH: "/usr/bin" };
    assert.equal(shellProfile(bin, env, "darwin"), path.join(env.ZDOTDIR, ".zprofile"));
    assert.equal(shellProfile(bin, env, "linux"), path.join(env.ZDOTDIR, ".zshrc"));
    assert.equal(shellProfile(bin, { ...env, HOME: "/home/me", SHELL: "/bin/bash" }, "linux"), path.join("/home/me", ".bashrc"));
    assert.equal(shellProfile(bin, { ...env, PATH: env.PATH + ":" + bin }), undefined);
    assert.equal(shellProfile(bin, { ...env, SHELL: "/bin/sh" }, "linux"), undefined);
    assert.equal(shellProfile("/tmp/bin:bad", env), undefined);
});

test("the shell profile preserves existing content and quotes the CLI path literally once", {
    skip: !require("node:fs").existsSync("/bin/bash")
}, async t => {
    const root = await tempDir(t);
    const profile = path.join(root, ".bashrc");
    const bin = path.join(root, "O'Neil $HOME (test)", "bin");
    await fs.writeFile(profile, "export EXISTING=ok");
    await addToShellPath(profile, bin);
    await addToShellPath(profile, bin);
    for (const shell of process.platform === "darwin" ? ["/bin/zsh", "/bin/bash"] : ["/bin/bash"]) {
        // macOS runners can modify PATH in /etc/zshenv even with zsh -f.
        const output = execFileSync(shell, ["-fc", 'export PATH=/usr/bin; source "$1" && echo "$EXISTING $PATH"', shell, profile],
            { encoding: "utf8", env: { HOME: root, PATH: "/usr/bin:/bin" } });
        assert.equal(output.trim(), "ok /usr/bin:" + bin);
    }
});
