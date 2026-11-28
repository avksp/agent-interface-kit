import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { hash, isDiagnostic, jsonBytes, parseJson } from "@aik/compile-core";
import { runCli } from "@aik/cli";
import { createKitLock, readVersionedLock } from "../../../packages/compile-core/src/build.ts";
import { figmaSource } from "../../../packages/source-figma/src/index.ts";
import { htmlTarget } from "../../../packages/target-html/src/index.ts";
import { tree } from "../0.1.0/support/core-harness.mjs";

const cli = fileURLToPath(new URL("../../../packages/cli/src/bin.ts", import.meta.url));
const exec = promisify(execFile);

/** @param {string} stdout */
function parseResult(stdout) {
  const value = parseJson(Buffer.from(stdout), "INVALID_TEST_OUTPUT");
  assert.ok(value && typeof value === "object" && "status" in value);
  if (value.status === "ok") return { status: value.status, diagnostics: [] };
  assert.equal(value.status, "error");
  assert.ok("diagnostics" in value && Array.isArray(value.diagnostics) &&
    value.diagnostics.every((entry) => isDiagnostic(entry)));
  return { status: value.status, diagnostics: value.diagnostics };
}

/** @param {string} cwd @param {string[]} args */
async function invoke(cwd, args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, ...args], { cwd, timeout: 5000 });
    return parseResult(stdout);
  } catch (error) {
    if (!(error instanceof Error) || !("stdout" in error) || typeof error.stdout !== "string" || !error.stdout) throw error;
    return parseResult(error.stdout);
  }
}

const key = "button.primary";
const nodeId = "1:1";
const textId = "1:2";

function fixture() {
  return {
    "snapshot.json": {
      schemaVersion: "aik.snapshot.v1", source: { adapter: "figma", version: "0.1.0" }, assets: [],
      roots: [{ id: nodeId, sourceRef: nodeId, kind: "component", facts: { width: 100, height: 24 },
        children: [{ id: textId, sourceRef: textId, kind: "text", text: '<img src="https://example.test/">',
          children: [], facts: { styledSegments: [{ fontName: { family: "sans-serif" }, fontSize: 16,
            fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1 } }] }] } }] }],
    },
    "kit-capture.json": {
      schemaVersion: "aik.kit-capture.v1", source: { kind: "figma", pageId: "1:0", rootId: nodeId, rootKind: "component" },
      enabledVariants: [], instances: [], bindings: [], assets: [],
    },
    "catalog.json": {
      schemaVersion: "aik.ui-kit.v1", tokens: [],
      components: [{ key, role: "button", accessibleNameStrategy: "source-text", states: ["disabled"], slots: [], props: [],
        events: [{ id: "activate", trigger: "activate" }] }],
    },
    "overlay.json": {
      schemaVersion: "aik.kit-overlay.v1",
      bindings: [{ sourceNodeId: nodeId, key, state: "disabled", axes: [], accessibleName: { kind: "source-text", nodeId: textId } }],
      eventBindings: [{ sourceNodeId: nodeId, eventId: "activate", actionId: "example.activate" }],
      propBindings: [], slotBindings: [], tokenBindings: [],
      textForegroundOverrides: [{ sourceNodeId: textId, capturedRgbHex: "#ffffff", approvedRgbHex: "#595959" }],
    },
  };
}

void test("the kit CLI emits static semantic HTML, seals all inputs, and produces byte-identical clean outputs", async (context) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "aik-kit-cli-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const input = join(root, "input");
  const staging = join(root, "staging");
  await mkdir(input, { mode: 0o700 });
  await mkdir(staging, { mode: 0o700 });
  const fields = fixture();
  for (const [file, value] of Object.entries(fields)) await writeFile(join(input, file), jsonBytes(value));
  const approval = {
    schemaVersion: "aik.kit-approval.v1", approvalId: "test-fixture",
    catalogSchema: "aik.ui-kit.v1", snapshotSha256: hash(jsonBytes(fields["snapshot.json"])),
    sidecarSha256: hash(jsonBytes(fields["kit-capture.json"])), overlaySha256: hash(jsonBytes(fields["overlay.json"])),
    catalogSha256: hash(jsonBytes(fields["catalog.json"])),
  };
  await writeFile(join(input, "approval.json"), jsonBytes({ ...approval, catalogSha256: "0".repeat(64) }));
  const lock = join(input, "build.lock.json");
  const args = ["lock", "--input", input, "--overlay", join(input, "overlay.json"), "--catalog", join(input, "catalog.json"),
    "--approval", join(input, "approval.json"), "--profile", "kit-v1", "--staging-root", staging, "--out", lock];
  const notApproved = await invoke(root, args);
  assert.equal(notApproved.status, "error");
  assert.deepEqual(notApproved.diagnostics, [{ code: "KIT_APPROVAL_MISMATCH", severity: "error", sourceRef: nodeId }]);
  await assert.rejects(lstat(lock), { code: "ENOENT" });
  const changedPaint = { ...fields["overlay.json"],
    textForegroundOverrides: [{ sourceNodeId: textId, capturedRgbHex: "#000000", approvedRgbHex: "#595959" }] };
  await writeFile(join(input, "overlay.json"), jsonBytes(changedPaint));
  await writeFile(join(input, "approval.json"), jsonBytes(approval));
  assert.equal((await invoke(root, args)).diagnostics[0]?.code, "KIT_APPROVAL_MISMATCH");
  await writeFile(join(input, "approval.json"), jsonBytes({ ...approval, overlaySha256: hash(jsonBytes(changedPaint)) }));
  assert.deepEqual((await invoke(root, args)).diagnostics, [{ code: "KIT_FOREGROUND_MISMATCH", severity: "error", sourceRef: textId }]);
  await assert.rejects(lstat(lock), { code: "ENOENT" });
  await writeFile(join(input, "overlay.json"), jsonBytes(fields["overlay.json"]));
  const originalSnapshot = fields["snapshot.json"];
  const snapshotRoot = originalSnapshot.roots[0];
  const sourceText = snapshotRoot?.children[0];
  const sourceSegment = sourceText?.facts.styledSegments[0];
  const sourcePaint = sourceSegment?.fills[0];
  assert.ok(snapshotRoot && sourceText && sourceSegment && sourcePaint);
  for (const paint of [
    { ...sourcePaint, visible: "true" }, { ...sourcePaint, opacity: null },
    { ...sourcePaint, color: { ...sourcePaint.color, a: null } },
  ]) {
    const snapshot = { ...originalSnapshot, roots: [{ ...snapshotRoot, children: [{ ...sourceText,
      facts: { styledSegments: [{ ...sourceSegment, fills: [paint] }] } }] }] };
    const bytes = jsonBytes(snapshot);
    await writeFile(join(input, "snapshot.json"), bytes);
    await writeFile(join(input, "approval.json"), jsonBytes({ ...approval, snapshotSha256: hash(bytes) }));
    assert.deepEqual((await invoke(root, args)).diagnostics,
      [{ code: "KIT_UNSUPPORTED_FOREGROUND", severity: "error", sourceRef: textId }]);
    await assert.rejects(lstat(lock), { code: "ENOENT" });
  }
  await writeFile(join(input, "snapshot.json"), jsonBytes(originalSnapshot));
  for (const [type, value, code] of /** @type {const} */ ([
    ["string", "disabled", "KIT_INVALID_PROP"], ["boolean", false, "KIT_INVALID_STATE"],
  ])) {
    const catalog = { ...fields["catalog.json"], components: fields["catalog.json"].components.map((definition) => ({
      ...definition, props: [{ key: "disabled", type, required: true }],
    })) };
    const overlay = { ...fields["overlay.json"], propBindings: [{ sourceNodeId: nodeId, propKey: "disabled", value }] };
    await writeFile(join(input, "catalog.json"), jsonBytes(catalog));
    await writeFile(join(input, "overlay.json"), jsonBytes(overlay));
    await writeFile(join(input, "approval.json"), jsonBytes({ ...approval, catalogSha256: hash(jsonBytes(catalog)),
      overlaySha256: hash(jsonBytes(overlay)) }));
    assert.deepEqual((await invoke(root, args)).diagnostics, [{ code, severity: "error", sourceRef: nodeId }]);
    await assert.rejects(lstat(lock), { code: "ENOENT" });
  }
  await writeFile(join(input, "catalog.json"), jsonBytes(fields["catalog.json"]));
  await writeFile(join(input, "overlay.json"), jsonBytes(fields["overlay.json"]));
  await writeFile(join(input, "approval.json"), jsonBytes(approval));
  const substitution = await runCli(args, {
    sources: [{ ...figmaSource, normalize() { throw new Error("An unrelated implementation must not run"); } }],
    targets: [htmlTarget], nodeVersion: process.version, trustedOutputParent: root,
    writer: { pid: process.pid, bootId: "aik-test" },
  });
  assert.equal(substitution.status, "error");
  assert.deepEqual(substitution.diagnostics, [{ code: "UNSUPPORTED_PLUGIN", severity: "error", sourceRef: null }]);
  await assert.rejects(lstat(lock), { code: "ENOENT" });
  assert.equal((await invoke(root, args)).status, "ok");
  const sealed = readVersionedLock(await readFile(lock));
  assert.equal(sealed.schemaVersion, "aik.build-lock.v2");
  const provisional = join(input, "provisional.lock.json");
  await writeFile(provisional, jsonBytes(createKitLock(sealed.inputs, { ...sealed.toolchain, core: "0.2.0", target: "html@0.2.0" })));
  const provisionalOutput = join(root, "provisional");
  const rejected = await invoke(root, ["compile", "--lock", provisional, "--out", provisionalOutput]);
  assert.deepEqual(rejected.diagnostics, [{ code: "INVALID_LOCK", severity: "error", sourceRef: null }]);
  await assert.rejects(lstat(provisionalOutput), { code: "ENOENT" });

  const one = join(root, "one");
  const two = join(root, "two");
  for (const out of [one, two]) assert.equal((await invoke(root, ["compile", "--lock", lock, "--out", out])).status, "ok");
  const inventory = await tree(one);
  assert.deepEqual(inventory, await tree(two));
  assert.deepEqual(inventory.map(({ path }) => path), ["artifact-manifest.json", "index.html", "kit.json", "styles.css"]);
  const html = await readFile(join(one, "index.html"), "utf8");
  assert.match(html, /<button [^>]*type="button" disabled>/u);
  assert.match(html, /&lt;img src=/u);
  assert.doesNotMatch(html, /<img\b|<script\b/u);
  assert.match(await readFile(join(one, "styles.css"), "utf8"), /color:#595959/u);
  const manifest = join(one, "artifact-manifest.json");
  assert.equal((await invoke(root, ["verify", "--manifest", manifest])).status, "ok");

  await writeFile(join(input, "approval.json"), jsonBytes({ ...approval, approvalId: "modified" }));
  const untouched = join(root, "untouched");
  const drift = await invoke(root, ["compile", "--lock", lock, "--out", untouched]);
  assert.equal(drift.status, "error");
  assert.equal(drift.diagnostics[0]?.code, "INPUT_DIGEST_MISMATCH");
  await assert.rejects(lstat(untouched), { code: "ENOENT" });
});
