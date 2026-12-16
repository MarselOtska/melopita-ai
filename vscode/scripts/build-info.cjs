// The extension and its bundled CLI can change independently. Fingerprint
// the extension's runtime files only, including uncommitted changes.
const { createHash } = require("node:crypto");
const { readFileSync, readdirSync, writeFileSync } = require("node:fs");

const build = process.env.MELOPITA_BUILD || "test";
const hash = createHash("sha256");
const files = ["package.json", ...readdirSync("out").filter(f => f.endsWith(".js")).map(f => "out/" + f)];
for (const dir of ["media", "shell"]) {
    for (const file of readdirSync(dir, { withFileTypes: true })) {
        if (file.isFile()) files.push(dir + "/" + file.name);
    }
}
for (const file of files.sort()) hash.update(file).update("\0").update(readFileSync(file));
const id = hash.digest("hex").slice(0, 8);

// An older test CLI has no embedded build label. Only identify the exact
// binary explicitly supplied by the tester, never every CLI of that version.
const legacy = process.env.MELOPITA_TEST_CLI;
const legacyTestHash = legacy && build !== "release"
    ? createHash("sha256").update(readFileSync(legacy)).digest("hex") : undefined;
writeFileSync("out/build-info.json", JSON.stringify({ build, id, legacyTestHash }) + "\n");
