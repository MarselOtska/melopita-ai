// Opens a separate VS Code with this extension and the CLI from target/debug,
// and runs live.cjs inside it. Agents are simulated: nothing leaves the temporary folder.
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const extension = path.resolve(__dirname, "../..");
const exe = process.platform === "win32" ? "melopita.exe" : "melopita";
const cli = path.resolve(extension, "../target/debug", exe);

function editor() {
    if (process.env.VSCODE_EXECUTABLE) return process.env.VSCODE_EXECUTABLE;
    if (process.platform === "darwin") {
        // The `code` command is a script inside the application.
        const contents = path.resolve(fs.realpathSync(execFileSync("which", ["code"], { encoding: "utf8" }).trim()), "../../../..");
        const [name] = fs.readdirSync(path.join(contents, "MacOS"));
        return path.join(contents, "MacOS", name);
    }
    throw Error("Set VSCODE_EXECUTABLE to the VS Code program.");
}

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "melopita-")));
const at = (...parts) => path.join(dir, ...parts);
for (const folder of ["cargo/bin", "user/User", "workspace", "home"]) fs.mkdirSync(at(folder), { recursive: true });
fs.copyFileSync(cli, at("cargo/bin", exe));
fs.writeFileSync(at("user/User/settings.json"), JSON.stringify({
    "melopita.defaultFollow": "auto", "melopita.structureSnapshots": false, "workbench.startupEditor": "none",
    "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoCheckUpdates": false
}));
const env = { ...process.env, HOME: at("home"), USERPROFILE: at("home"), CARGO_HOME: at("cargo"),
    CODEX_HOME: at("home/.codex"), CLAUDE_CONFIG_DIR: at("home/.claude"), MELOPITA_TEST_LOG: at("result.log") };
for (const name of Object.keys(env)) if (/^(ELECTRON_|VSCODE_|CLAUDE_CODE|MELOPITA_PORT)/.test(name)) delete env[name];
const child = spawn(editor(), [at("workspace"), "--extensionDevelopmentPath=" + extension,
    "--extensionTestsPath=" + path.join(__dirname, "live.cjs"), "--user-data-dir=" + at("user"), "--extensions-dir=" + at("extensions"),
    "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--use-inmemory-secretstorage"], { env, stdio: "ignore" });
const deadline = setTimeout(() => child.kill(), 180_000);
child.on("exit", code => {
    clearTimeout(deadline);
    const log = fs.existsSync(at("result.log")) ? fs.readFileSync(at("result.log"), "utf8") : "VS Code did not run the tests.\n";
    process.stdout.write(log);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    process.exitCode = code === 0 && /^done$/m.test(log) ? 0 : 1;
});
