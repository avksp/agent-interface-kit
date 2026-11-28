import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const argument = process.argv[2];
assert.ok(argument, "Pass a tarball from tools/pack-npm.mjs");
const tarball = resolve(argument);
/** @type {unknown} */
const manifest = JSON.parse(await readFile(join(dirname(tarball), "manifest.json"), "utf8"));
assert.ok(manifest && typeof manifest === "object" && "tarball" in manifest && typeof manifest.tarball === "string" &&
  "sha256" in manifest && typeof manifest.sha256 === "string" && "addonSha256" in manifest &&
  typeof manifest.addonSha256 === "string" && "files" in manifest && Array.isArray(manifest.files) &&
  manifest.files.every((file) => typeof file === "string"));
const addon = "packages/cli/dist/native/darwin-arm64/secure-fs.node";
const source = fileURLToPath(new URL("../packages/cli/src/bin.ts", import.meta.url));
const sandbox = "(version 1)(allow default)(deny network*)";
const env = { ...process.env };
delete env["NODE_OPTIONS"];
delete env["NODE_PATH"];

/** @param {string} file */
async function digest(file) {
  return createHash("sha256").update(await readFile(file)).digest("hex");
}

assert.equal(basename(tarball), manifest.tarball);
assert.equal(await digest(tarball), manifest.sha256);
const paths = execFileSync("/usr/bin/tar", ["-tf", tarball], { encoding: "utf8" }).trimEnd().split("\n");
assert.deepEqual(paths.toSorted(), manifest.files.map((path) => "package/" + path).toSorted());
const archive = execFileSync("/usr/bin/tar", ["-tvf", tarball], { encoding: "utf8" }).trimEnd().split("\n");
assert.equal(archive.length, paths.length);
assert.ok(archive.every((line) => line.startsWith("-")), "Every archive entry must be a regular file");
const schemaFiles = paths.filter((path) => path.startsWith("package/schemas/")).toSorted();
assert.equal(schemaFiles.length, 11);
for (const path of schemaFiles) {
  const packaged = execFileSync("/usr/bin/tar", ["-xOf", tarball, path]);
  const original = await readFile(new URL("../schemas/" + basename(path), import.meta.url));
  assert.deepEqual(packaged, original, path);
}

const snapshotInfo = {
  schemaVersion: "aik.snapshot.v1", source: { adapter: "figma", version: "0.1.0" }, assets: [],
};
const siteFiles = {
  "snapshot.json": JSON.stringify({ ...snapshotInfo, roots: [{
    id: "root", kind: "frame", sourceRef: "smoke:root", children: [{
      id: "text", kind: "text", sourceRef: "smoke:text", children: [], text: "AIK package smoke",
    }],
  }] }),
  "overlay.json": JSON.stringify({ schemaVersion: "aik.overlay.v1", rules: [] }),
};
const kitFiles = {
  "snapshot.json": JSON.stringify({ ...snapshotInfo, roots: [{
    id: "1:1", kind: "component", sourceRef: "1:1", facts: { width: 112, height: 46 }, children: [{
      id: "1:2", kind: "text", sourceRef: "1:2", children: [], text: "AIK kit smoke",
    }],
  }] }),
  "kit-capture.json": JSON.stringify({
    schemaVersion: "aik.kit-capture.v1", source: { kind: "figma", pageId: "1:0", rootId: "1:1", rootKind: "component" },
    enabledVariants: [], instances: [], bindings: [], assets: [],
  }),
  "catalog.json": JSON.stringify({
    schemaVersion: "aik.ui-kit.v1", tokens: [], components: [{
      key: "button.primary", role: "button", accessibleNameStrategy: "source-text", states: ["disabled"],
      slots: [], props: [], events: [{ id: "activate", trigger: "activate" }],
    }],
  }),
  "overlay.json": JSON.stringify({
    schemaVersion: "aik.kit-overlay.v1",
    bindings: [{ sourceNodeId: "1:1", key: "button.primary", state: "disabled", axes: [],
      accessibleName: { kind: "source-text", nodeId: "1:2" } }],
    eventBindings: [{ sourceNodeId: "1:1", eventId: "activate", actionId: "example.activate" }],
    propBindings: [], slotBindings: [], tokenBindings: [],
  }),
};
/** @param {string} content */
function hash(content) {
  return createHash("sha256").update(content).digest("hex");
}
const approval = JSON.stringify({
  schemaVersion: "aik.kit-approval.v1", approvalId: "npm-smoke", catalogSchema: "aik.ui-kit.v1",
  snapshotSha256: hash(kitFiles["snapshot.json"]), sidecarSha256: hash(kitFiles["kit-capture.json"]),
  catalogSha256: hash(kitFiles["catalog.json"]), overlaySha256: hash(kitFiles["overlay.json"]),
});

const profiles = [
  { id: "site-v1", files: siteFiles, lockArgs: [], content: /AIK package smoke/u,
    outputs: ["artifact-manifest.json", "index.html", "styles.css"] },
  { id: "kit-v1", files: { ...kitFiles, "approval.json": approval },
    lockArgs: ["--catalog", "capture/catalog.json", "--approval", "capture/approval.json"],
    content: /<button[^>]*aria-label="AIK kit smoke"[^>]*disabled/u,
    outputs: ["artifact-manifest.json", "index.html", "kit.json", "styles.css"] },
];

/** @param {string[]} command @param {string} cwd @param {(typeof profiles)[number]} profile */
async function exercise(command, cwd, profile) {
  const capture = join(cwd, "capture");
  await mkdir(capture, { recursive: true });
  await mkdir(join(cwd, "staging"), { mode: 0o700 });
  for (const [file, bytes] of Object.entries(profile.files)) {
    await writeFile(join(capture, file), bytes, { flag: "wx" });
  }
  const lock = join(cwd, "capture", "build.lock.json");
  const site = join(cwd, "site");
  const commands = [
    ["lock", "--profile", profile.id, "--input", capture, "--overlay", join(capture, "overlay.json"),
      "--out", lock, "--staging-root", join(cwd, "staging"), ...profile.lockArgs],
    ["compile", "--lock", lock, "--out", site],
    ["verify", "--manifest", join(site, "artifact-manifest.json")],
  ];
  const receipts = commands.map((args) => {
    const output = execFileSync("/usr/bin/sandbox-exec", ["-p", sandbox, ...command, ...args], { cwd, env, encoding: "utf8" });
    /** @type {unknown} */
    const result = JSON.parse(output);
    assert.ok(result && typeof result === "object" && "status" in result && result.status === "ok", output);
    return output;
  });
  assert.match(await readFile(join(site, "index.html"), "utf8"), profile.content);
  const outputs = (await readdir(site)).toSorted();
  assert.deepEqual(outputs, profile.outputs);
  const bytes = [await readFile(lock), ...await Promise.all(outputs.map((file) => readFile(join(site, file))))];
  return { bytes, receipts };
}

const scratch = await mkdtemp(join(await realpath(tmpdir()), "aik-npm-smoke-"));
try {
  const installation = join(scratch, "installation");
  await mkdir(installation);
  await writeFile(join(installation, "package.json"), '{"private":true}\n');
  execFileSync("/usr/bin/sandbox-exec", ["-p", sandbox, "npm", "install", "--offline", "--cache",
    join(scratch, "empty-cache"), "--no-audit", "--no-fund", "--ignore-scripts", tarball],
    { cwd: installation, env, stdio: "inherit" });
  execFileSync("npm", ["ls", "--all", "--omit=dev"], { cwd: installation, env, stdio: "inherit" });
  const installed = join(installation, "node_modules", "agent-interface-kit");
  assert.equal(await digest(join(installed, addon)), manifest.addonSha256);
  const installedBin = join(installation, "node_modules", ".bin", "aik");
  assert.equal(await realpath(installedBin), join(installed, "packages", "cli", "src", "bin.js"));
  for (const profile of profiles) {
    const baseline = await exercise([process.execPath, source], join(scratch, "source", profile.id), profile);
    const packaged = await exercise([installedBin], join(scratch, "package", profile.id), profile);
    assert.deepEqual(packaged, baseline);
  }
  const parity = Object.fromEntries(profiles.map((profile) => [profile.id, ["build.lock.json", ...profile.outputs]]));
  console.info(JSON.stringify({ status: "PASS", tarballSha256: manifest.sha256, addonSha256: manifest.addonSha256,
    schemaFiles: schemaFiles.map((path) => basename(path)), parity,
    cacheAtInstallation: "empty", network: "denied", installScripts: "disabled" }));
} finally {
  await rm(scratch, { recursive: true, force: true });
}
