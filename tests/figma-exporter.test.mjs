import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { runInNewContext } from "node:vm";
import { crc32, deflateSync } from "node:zlib";
import { Ajv2020 } from "ajv/dist/2020.js";
import { unzipSync } from "fflate";
import { makeArchive, makeKitArchive } from "../integrations/figma-exporter/src/archive.ts";
import { kitRequest, kitResult, limits, record, validatePng } from "../integrations/figma-exporter/src/contract.ts";

const directory = mkdtempSync(join(tmpdir(), "aik-figma-exporter-"));
after(() => rmSync(directory, { recursive: true, force: true }));

/** @param {string} out */
function build(out) {
  execFileSync(process.execPath, [
    "integrations/figma-exporter/src/build.ts", "--plugin-id", "123", "--out", out,
  ]);
}

const first = join(directory, "first");
build(first);
const javascript = readFileSync(join(first, "main.js"), "utf8");
const html = readFileSync(join(first, "ui.html"), "utf8");
const uiScript = /<script>([\s\S]+)<\/script>/u.exec(html)?.[1];
assert.ok(uiScript);

const blue = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgcPgPAAGDAUDj26nXAAAAAElFTkSuQmCC",
  "base64",
);
const color = { type: "SOLID", color: { r: 0, g: 0, b: 0 } };
const imagePaint = { type: "IMAGE", scaleMode: "FILL", imageHash: "synthetic" };
const shared = {
  visible: true, opacity: 1, rotation: 0, isMask: false, blendMode: "NORMAL", effects: [], strokes: [],
  reactions: [], effectStyleId: "", fillStyleId: "", strokeStyleId: "", minWidth: null, minHeight: null,
  maxWidth: null, maxHeight: null, layoutPositioning: "AUTO", layoutAlign: "INHERIT", layoutGrow: 0,
  width: 1, height: 1, cornerRadius: 0,
  layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED",
};

/** @typedef {import("../integrations/figma-exporter/src/contract.ts").Capture} Capture */
/** @typedef {import("../integrations/figma-exporter/src/contract.ts").IssueCode} IssueCode */
/** @typedef {({ kind: "captured"; requestId: number } & Capture) | { kind: "failed"; requestId: number; code: IssueCode }} Response */
/** @typedef {Record<string, unknown> & { id: string; visible: boolean }} Layer */

/** @param {Layer[]} children */
function frame(children = []) {
  return {
    ...shared, type: "FRAME", id: "1:1", parent: { id: "0:1" }, name: "Synthetic export",
    width: 320, height: 100, children, layoutMode: "VERTICAL", layoutWrap: "NO_WRAP", clipsContent: false,
    strokesIncludedInLayout: true, itemReverseZIndex: false, layoutSizingVertical: "HUG",
    primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", itemSpacing: 8, fills: [],
    paddingTop: 0, paddingBottom: 0, paddingLeft: 0, paddingRight: 0,
  };
}

/** @param {string} characters */
function text(characters = "Public  Figma 🌻") {
  return {
    ...shared, type: "TEXT", blendMode: "PASS_THROUGH", id: "1:2", name: "One run", characters,
    fontName: { family: "Inter", style: "Regular" }, fontSize: 16, hasMissingFont: false,
    letterSpacing: { unit: "PIXELS", value: 0 }, lineHeight: { unit: "AUTO" },
    textStyleId: "", textDecoration: "NONE", textCase: "ORIGINAL", hyperlink: null,
    textAlignHorizontal: "LEFT", textAlignVertical: "TOP", textAutoResize: "WIDTH_AND_HEIGHT",
    textTruncation: "DISABLED", leadingTrim: "NONE", paragraphIndent: 0, paragraphSpacing: 0, fills: [color],
    getRangeListOptions: () => ({ type: "NONE" }),
  };
}

/** @param {() => Promise<Uint8Array>} exportAsync */
function rectangle(exportAsync = async () => blue) {
  return { ...shared, type: "RECTANGLE", blendMode: "PASS_THROUGH", id: "1:3", name: "Photo", fills: [imagePaint], exportAsync };
}

/** @template {object} T @param {T} object */
function trapped(object) {
  return new Proxy(object, {
    get(target, key, receiver) {
      assert.ok(Object.hasOwn(target, key) || key === "boundVariables", "Unexpected host read: " + String(key));
      return Reflect.get(target, key, receiver);
    },
  });
}

/** @param {Layer[]} selection */
function host(selection) {
  const listeners = new Map();
  const page = trapped({ id: "0:1", selection });
  let reads = 0;
  /** @type {Response[]} */
  const replies = [];
  const ui = { onmessage: /** @type {(message: unknown) => void} */ (() => {}), postMessage: (/** @type {Response} */ value) => replies.push(value) };
  runInNewContext(javascript, { __html__: html, Uint8Array, figma: trapped({
    get currentPage() { reads += 1; return page; },
    ui,
    showUI: (/** @type {string} */ markup) => assert.equal(markup, html),
    on: (/** @type {string} */ event, /** @type {() => void} */ callback) => {
      assert.ok(!listeners.has(event));
      listeners.set(event, callback);
    },
    off: (/** @type {string} */ event, /** @type {() => void} */ callback) => {
      assert.equal(listeners.get(event), callback);
      listeners.delete(event);
    },
  }) });
  return {
    reads: () => reads, ui, replies,
    signal: (/** @type {string} */ event) => { listeners.get(event)?.(); },
    pending: () => listeners.size,
  };
}

/** @param {ReturnType<typeof host>} fixture @param {number} requestId @param {string} alt */
async function acquire(fixture, requestId = 1, alt = "Blue square") {
  const index = fixture.replies.length;
  fixture.ui.onmessage({ kind: "capture", requestId, alt: alt.trim() ? "present" : "" });
  await new Promise((resolve) => setImmediate(resolve));
  const response = fixture.replies[index];
  assert.ok(response);
  assert.equal(fixture.pending(), 0);
  return response;
}

/** @param {Uint8Array} bytes */
function readArchive(bytes) {
  const files = unzipSync(bytes);
  const decoder = new TextDecoder();
  /** @type {unknown} */
  const snapshot = JSON.parse(decoder.decode(files["snapshot.json"]));
  /** @type {unknown} */
  const overlay = JSON.parse(decoder.decode(files["overlay.json"]));
  const validator = new Ajv2020({ strict: true });
  for (const [name, value] of [["snapshot", snapshot], ["overlay", overlay]]) {
    /** @type {unknown} */
    const schema = JSON.parse(readFileSync("schemas/" + name + ".v1.schema.json", "utf8"));
    assert.ok(record(schema));
    const validate = validator.compile(schema);
    assert.ok(validate(value), JSON.stringify(validate.errors));
  }
  assert.ok(record(snapshot) && Array.isArray(snapshot["roots"]) && record(overlay) && Array.isArray(overlay["rules"]));
  const root = /** @type {unknown} */ (snapshot["roots"][0]);
  assert.ok(record(root) && Array.isArray(root["children"]) && record(root["facts"]));
  /** @type {Record<string, unknown>[]} */
  const children = root["children"].map((/** @type {unknown} */ child) => {
    assert.ok(record(child));
    return child;
  });
  /** @type {Record<string, unknown>[]} */
  const rules = overlay["rules"].map((/** @type {unknown} */ rule) => {
    assert.ok(record(rule));
    return rule;
  });
  return { files, assets: snapshot["assets"], facts: root["facts"], children, rules };
}

void test("build is byte-identical with no requested network access and exact CSP hash", () => {
  const second = join(directory, "second");
  build(second);
  for (const path of ["manifest.json", "main.js", "ui.html"]) {
    assert.deepEqual(readFileSync(join(first, path)), readFileSync(join(second, path)));
  }
  /** @type {unknown} */
  const manifest = JSON.parse(readFileSync(join(first, "manifest.json"), "utf8"));
  assert.ok(record(manifest));
  assert.deepEqual(manifest["networkAccess"], { allowedDomains: ["none"] });
  assert.deepEqual(manifest["editorType"], ["figma"]);
  assert.equal(manifest["documentAccess"], "dynamic-page");
  assert.ok(html.includes("sha256-" + createHash("sha256").update(uiScript).digest("base64")));
});

void test("one owned selection yields the same canonical archive with linked PNG and explicit alt", async () => {
  const fixture = host([trapped(frame([trapped(text()), trapped(rectangle())]))]);
  const result = await acquire(fixture);
  assert.equal(result.kind, "captured");
  const zip = await makeArchive(result, "Blue square");
  const repeated = await acquire(fixture, 2);
  assert.equal(repeated.kind, "captured");
  assert.deepEqual(await makeArchive(repeated, "Blue square"), zip);
  const { files, children, rules } = readArchive(zip);
  const asset = "assets/" + createHash("sha256").update(blue).digest("hex") + ".png";
  assert.deepEqual(Object.keys(files), [asset, "overlay.json", "snapshot.json"]);
  assert.deepEqual(Buffer.from(files[asset] ?? []), blue);
  assert.equal(children[0]?.["text"], "Public  Figma 🌻");
  assert.equal(children[1]?.["asset"], asset);
  assert.equal(rules[0]?.["nodeId"], "1:3");
  assert.equal(rules[0]?.["value"], "Blue square");
});

void test("horizontal no-image frames keep supported padding, paint and order", async () => {
  const root = { ...frame([text("First"), { ...rectangle(), fills: [color] }]),
    layoutMode: "HORIZONTAL", fills: [color], paddingLeft: 12, paddingBottom: 3 };
  const response = await acquire(host([root]));
  assert.equal(response.kind, "captured");
  const { assets, facts, rules, children, files } = readArchive(await makeArchive(response, ""));
  assert.deepEqual(Object.keys(files), ["overlay.json", "snapshot.json"]);
  assert.deepEqual(rules, []);
  assert.deepEqual(assets, []);
  assert.equal(facts["layoutMode"], "HORIZONTAL");
  assert.equal(facts["paddingLeft"], 12);
  assert.deepEqual(children.map((child) => child["id"]), ["1:2", "1:3"]);
  assert.ok(record(children[1]?.["facts"]));
  assert.deepEqual(children[1]["facts"]["fills"], [color]);
});

void test("invalid selection, unsupported facts and multiple images cause no raster", async () => {
  let rasters = 0;
  const picture = rectangle(async () => { rasters += 1; return blue; });
  for (const selection of [[], [frame(), frame()], [{ ...frame(), parent: { id: "1:4" } }]]) {
    const response = await acquire(host(selection));
    assert.equal(response.kind, "failed");
    assert.equal(response.code, "SELECTION");
  }
  for (const node of [
    frame([{ ...picture, type: "VECTOR" }]),
    frame([picture, { ...picture, id: "1:5" }]),
    frame([text(), { ...text(), characters: "Duplicate" }]),
    frame([{ ...picture, strokes: [color] }]),
    frame([{ ...picture, blendMode: "MULTIPLY" }]),
    frame([{ ...text(), fontSize: Symbol("mixed") }]),
    frame([{ ...picture, boundVariables: { fills: ["var"] } }]),
  ]) {
    assert.equal((await acquire(host([node]))).kind, "failed");
  }
  const alt = await acquire(host([frame([picture])]), 1, "   ");
  assert.equal(alt.kind, "failed");
  assert.equal(alt.code, "ALT");
  assert.equal(rasters, 0);
});

void test("an in-flight export latches delivered changes and rejects overlapping requests", async () => {
  for (const event of ["selectionchange", "currentpagechange"]) {
    for (const changeOn of [1, 2]) {
      /** @type {(() => void) | undefined} */
    let finish;
      let rasters = 0;
      const picture = rectangle(() => {
        rasters += 1;
        if (rasters !== changeOn) return Promise.resolve(blue);
        return new Promise((resolve) => { finish = () => resolve(blue); });
      });
      const fixture = host([frame([picture])]);
      fixture.ui.onmessage({ kind: "capture", requestId: 1, alt: "present" });
      await new Promise((resolve) => setImmediate(resolve));
      const before = fixture.reads();
      fixture.ui.onmessage({ kind: "capture", requestId: 2, alt: "present" });
      fixture.signal(event);
      fixture.signal(event);
      assert.ok(finish);
      finish();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fixture.reads(), before);
      assert.equal(rasters, changeOn);
      assert.equal(fixture.replies.length, 1);
      assert.equal(fixture.replies[0]?.kind, "failed");
      assert.equal(fixture.pending(), 0);
    }
  }
});

void test("projection detects crop mutation and child reorder with a stable image hash", async () => {
  for (const mutation of ["crop", "order"]) {
    /** @type {(() => void) | undefined} */
    let finish;
    const picture = rectangle(() => new Promise((resolve) => { finish = () => resolve(blue); }));
    const root = frame([text(), picture]);
    const fixture = host([root]);
    fixture.ui.onmessage({ kind: "capture", requestId: 1, alt: "present" });
    if (mutation === "crop") {
      Object.assign(picture, { fills: [{ ...imagePaint, imageTransform: [[1, 0, 0.2], [0, 1, 0]] }] });
    } else {
      root.children.reverse();
    }
    assert.ok(finish);
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    const response = fixture.replies[0];
    assert.equal(response?.kind, "failed");
    assert.equal(response.code, "CHANGED");
    assert.equal(fixture.pending(), 0);
  }
});

void test("quota edges include hidden slots, Unicode escapes, alt and opaque image hashes", async () => {
  const hidden = { id: "1:4", visible: false };
  const supported = await acquire(host([frame(Array.from({ length: limits.nodes - 1 }, () => hidden))]));
  assert.equal(supported.kind, "captured");
  assert.equal((await acquire(host([frame(Array.from({ length: limits.nodes }, () => hidden))]))).kind, "failed");
  const edge = await acquire(host([frame([text("\u0001".repeat(limits.text))])]));
  assert.equal(edge.kind, "captured");
  assert.ok((await makeArchive(edge, "")).byteLength > limits.text * 6);
  assert.equal((await acquire(host([frame([text("X".repeat(limits.text + 1))])]))).kind, "failed");
  for (const value of [limits.imageHash, limits.imageHash + 1]) {
    const picture = { ...rectangle(), fills: [{ ...imagePaint, imageHash: "x".repeat(value) }] };
    assert.equal((await acquire(host([frame([picture])]))).kind, value === limits.imageHash ? "captured" : "failed");
  }
  const fixture = host([frame()]);
  const invalid = new Proxy({ kind: "invalid", requestId: 1, alt: "present" }, {
    ownKeys() { throw new Error("Invalid messages must not be enumerated."); },
  });
  fixture.ui.onmessage(invalid);
  fixture.ui.onmessage({ kind: "capture", requestId: 1, alt: "present", extra: true });
  fixture.ui.onmessage({ kind: "capture", requestId: 0, alt: "" });
  fixture.ui.onmessage({ kind: "capture", requestId: 1, alt: " ".repeat(limits.alt + 1) });
  assert.equal(fixture.reads(), 0);
  assert.equal((await acquire(fixture, 2, "A".repeat(limits.alt))).kind, "captured");
  const max = new Uint8Array(limits.png);
  max.set(blue);
  validatePng(max, 1, 1);
  assert.throws(() => validatePng(new Uint8Array(limits.png + 1), 1, 1), /exceeds an export limit/u);
  assert.throws(() => validatePng(blue, 2, 1), /supported PNG/u);
});

class Control {
  textContent = "";
  /** @type {Map<string, (event: { isTrusted: boolean }) => void>} */
  handlers = new Map();

  /** @param {string} name @param {(event: { isTrusted: boolean }) => void} handler */
  addEventListener(name, handler) {
    this.handlers.set(name, handler);
  }
}
class Input extends Control {
  value = "";
}
class Button extends Control {
  disabled = false;
}
class Anchor extends Control {
  hidden = true;
  href = "";

  removeAttribute() { this.href = ""; }
}

void test("packaged UI binds the submitted alt, rejects stale messages and revokes previous downloads", { timeout: 2000 }, async () => {
  const input = new Input();
  const button = new Button();
  const link = new Anchor();
  const status = new Control();
  const controls = new Map([
    ["#alt", input], ["#capture", button], ["#save", link], ["#status", status],
    ["#capture-kit", new Button()], ["#variants", new Input()], ["#modes", new Input()], ["#assets", new Input()],
  ]);
  /** @type {unknown[]} */
  const outbound = [];
  /** @type {Blob[]} */
  const blobs = [];
  /** @type {string[]} */
  const revoked = [];
  /** @type {PromiseWithResolvers<void>} */
  let saved = Promise.withResolvers();
  const figmaOrigin = "https://www.figma.com";
  const hostWindow = {};
  const parent = { postMessage: (/** @type {unknown} */ packet) => outbound.push(packet) };
  /** @type {(() => void) | undefined} */
  let expire;
  /** @type {Map<string, (event: { source?: object; origin?: string; data?: object }) => void>} */
  const callbacks = new Map();
  runInNewContext(uiScript, {
    parent, document: { querySelector: (/** @type {string} */ selector) => controls.get(selector) },
    HTMLAnchorElement: Anchor, HTMLElement: Control, HTMLInputElement: Input, HTMLButtonElement: Button,
    Blob, TextEncoder, Uint8Array, ArrayBuffer, AbortController, ReadableStream, DecompressionStream,
    URL: {
      createObjectURL: (/** @type {Blob} */ value) => {
        const url = "blob:" + blobs.push(value);
        saved.resolve();
        return url;
      },
      revokeObjectURL: (/** @type {string} */ value) => revoked.push(value),
    },
    window: {
      top: hostWindow,
      addEventListener: (/** @type {string} */ event, /** @type {(event: object) => void} */ callback) => callbacks.set(event, callback),
      setTimeout: (/** @type {() => void} */ callback) => { expire = callback; return 1; },
      clearTimeout: () => { expire = undefined; },
    },
  });
  const receipt = await acquire(host([frame([rectangle()])]));
  assert.equal(receipt.kind, "captured");
  const click = button.handlers.get("click");
  const receive = callbacks.get("message");
  assert.ok(click && receive);
  input.value = "Синий квадрат";
  click({ isTrusted: false });
  assert.equal(outbound.length, 0);
  click({ isTrusted: true });
  assert.equal(button.disabled, true);
  assert.equal(JSON.stringify(outbound[0]), '{"pluginMessage":{"kind":"capture","requestId":1,"alt":"present"}}');
  input.value = "Changed input";
  receive({ source: {}, origin: figmaOrigin, data: { pluginMessage: receipt } });
  receive({ source: parent, origin: figmaOrigin, data: { pluginMessage: receipt } });
  receive({ source: hostWindow, origin: "https://example.com", data: { pluginMessage: receipt } });
  receive({ source: hostWindow, origin: "null", data: { pluginMessage: receipt } });
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: { ...receipt, requestId: 3 } } });
  assert.ok(link.hidden);
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: receipt } });
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: receipt } });
  await saved.promise;
  assert.ok(!link.hidden);
  assert.equal(blobs.length, 1);
  assert.ok(blobs[0]);
  const { rules } = readArchive(new Uint8Array(await blobs[0].arrayBuffer()));
  assert.equal(rules[0]?.["value"], "Синий квадрат");
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: receipt } });
  assert.equal(blobs.length, 1);
  click({ isTrusted: true });
  assert.ok(link.hidden && link.href === "");
  assert.deepEqual(revoked, ["blob:1"]);
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: receipt } });
  assert.ok(link.hidden);
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: { kind: "failed", requestId: 2, code: "SELECTION" } } });
  assert.ok(link.hidden);
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /Select one visible frame/u);
  click({ isTrusted: true });
  assert.ok(expire);
  expire();
  assert.equal(button.disabled, false);
  assert.match(status.textContent, /timed out/u);
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: { ...receipt, requestId: 3 } } });
  assert.ok(link.hidden);
  click({ isTrusted: true });
  assert.equal(button.disabled, true);
  callbacks.get("pagehide")?.({});
  assert.equal(button.disabled, false);
  click({ isTrusted: true });
  saved = Promise.withResolvers();
  receive({ source: hostWindow, origin: figmaOrigin, data: { pluginMessage: { ...receipt, requestId: 5 } } });
  await saved.promise;
  assert.equal(input.value, "");
  click({ isTrusted: true });
  assert.equal(JSON.stringify(outbound[5]), '{"pluginMessage":{"kind":"capture","requestId":6,"alt":""}}');
});

void test("bridge copies exact PNG bytes and validates complete raster and document facts", async () => {
  const storage = new Uint8Array(blue.byteLength + 12).fill(0xaa);
  storage.set(blue, 5);
  const visible = storage.subarray(5, 5 + blue.byteLength);
  const receipt = await acquire(host([frame([rectangle(async () => visible)])]));
  assert.equal(receipt.kind, "captured");
  const image = receipt.image;
  assert.ok(image);
  assert.equal(image.png.byteOffset, 0);
  assert.equal(image.png.buffer.byteLength, blue.byteLength);
  assert.deepEqual(Buffer.from(image.png), blue);

  const metadata = Buffer.alloc(17);
  metadata.writeUInt32BE(5);
  metadata.write("tEXt", 4);
  metadata.write("x\0abc", 8);
  metadata.writeUInt32BE(crc32(metadata.subarray(4, 13)), 13);
  const withText = Buffer.concat([blue.subarray(0, 33), metadata, blue.subarray(33)]);
  const invalidData = Buffer.from(blue);
  invalidData[43] = (invalidData[43] ?? 0) ^ 2;
  for (const png of [blue.subarray(0, 33), Buffer.concat([blue, Buffer.from([0])]), withText, invalidData]) {
    await assert.rejects(() => makeArchive({ ...receipt, image: { ...image, png } }, "Blue"), /supported PNG/u);
  }
  const compressedLength = blue.readUInt32BE(33);
  const zlib = blue.subarray(41, 41 + compressedLength);
  for (const payload of [
    Buffer.concat([zlib.subarray(0, -4), Buffer.from("test"), zlib.subarray(-4)]),
    deflateSync(new Uint8Array(16_384)),
  ]) {
    const idat = Buffer.alloc(payload.byteLength + 12);
    idat.writeUInt32BE(payload.byteLength, 0);
    idat.write("IDAT", 4);
    payload.copy(idat, 8);
    idat.writeUInt32BE(crc32(idat.subarray(4, -4)), idat.byteLength - 4);
    const png = Buffer.concat([blue.subarray(0, 33), idat, blue.subarray(45 + compressedLength)]);
    await assert.rejects(() => makeArchive({ ...receipt, image: { ...image, png } }, "Blue"), /supported PNG/u);
  }
  const wrongFacts = receipt.document.replace('"facts":{"height":1,"width":1}', '"facts":{"height":1,"width":2}');
  assert.notEqual(wrongFacts, receipt.document);
  await assert.rejects(() => makeArchive({ ...receipt, document: wrongFacts }, "Blue"), /could not be completed/u);
  await assert.rejects(() => makeArchive({
    ...receipt, document: '{"id":"1:1","kind":"frame","sourceRef":"1:1","children":[],"facts":{}}',
  }, "Blue"), /could not be completed/u);
});

void test("the exact Figma software marker is stripped after both raw observations match", async () => {
  const marker = Buffer.from("Software\0Figma", "ascii");
  const textChunk = Buffer.alloc(marker.byteLength + 12);
  textChunk.writeUInt32BE(marker.byteLength);
  textChunk.write("tEXt", 4);
  marker.copy(textChunk, 8);
  textChunk.writeUInt32BE(crc32(textChunk.subarray(4, -4)), textChunk.byteLength - 4);
  const prefix = blue.subarray(0, 33);
  const remainder = blue.subarray(33);
  const marked = Buffer.concat([prefix, textChunk, remainder]);
  const original = await acquire(host([frame([rectangle()])]));
  const matching = await acquire(host([frame([rectangle(async () => marked)])]));
  assert.equal(original.kind, "captured");
  assert.equal(matching.kind, "captured");
  assert.deepEqual(await makeArchive(matching, "Blue"), await makeArchive(original, "Blue"));
  let calls = 0;
  const changed = await acquire(host([frame([rectangle(async () => calls++ === 0 ? blue : marked)])]));
  assert.equal(changed.kind, "failed");
  assert.equal(changed.code, "CHANGED");
  const wrongCrc = Buffer.from(textChunk);
  wrongCrc[wrongCrc.byteLength - 1] = (wrongCrc[wrongCrc.byteLength - 1] ?? 0) ^ 1;
  const image = original.image;
  assert.ok(image);
  for (const png of [
    Buffer.concat([prefix, textChunk, textChunk, remainder]),
    Buffer.concat([prefix, wrongCrc, remainder]),
    Buffer.concat([blue.subarray(0, -12), textChunk, blue.subarray(-12)]),
  ]) {
    await assert.rejects(() => makeArchive({ ...original, image: { ...image, png } }, "Blue"), /supported PNG/u);
  }
});

/** @param {Layer[]} selection @param {Record<string, unknown>} api */
function kitHost(selection, api = {}) {
  /** @type {unknown[]} */
  const replies = [];
  /** @type {Map<string, () => void>} */
  const listeners = new Map();
  const ui = {
    onmessage: (/** @type {unknown} */ _message) => {},
    postMessage: (/** @type {unknown} */ message) => { replies.push(message); },
  };
  const subscriptions = {
    on: (/** @type {string} */ event, /** @type {() => void} */ callback) => {
      assert.ok(!listeners.has(event));
      listeners.set(event, callback);
    },
    off: (/** @type {string} */ event, /** @type {() => void} */ callback) => {
      assert.equal(listeners.get(event), callback);
      listeners.delete(event);
    },
  };
  runInNewContext(javascript, { __html__: html, Uint8Array, figma: {
    currentPage: { type: "PAGE", id: "0:1", selection, ...subscriptions }, ui, ...api,
    showUI: () => {},
    ...subscriptions,
  } });
  return {
    dispatch: async (/** @type {unknown} */ message) => {
      const index = replies.length;
      ui.onmessage(message);
      await new Promise((resolve) => setImmediate(resolve));
      const reply = replies[index];
      assert.ok(record(reply));
      return reply;
    },
    listeners,
  };
}

/** @param {object} fields */
function requestKit(fields = {}) {
  return { kind: "capture-kit", requestId: 1, variants: [], modes: [], assets: [], ...fields };
}

/** @param {Record<string, unknown>} result */
function capturedKit(result) {
  assert.equal(result["kind"], "kit-captured", JSON.stringify(result));
  const value = kitResult(result, 1);
  assert.ok(value && typeof value !== "string");
  return value;
}

/** @param {Record<string, Uint8Array>} files @param {string} name */
function readKitMember(files, name) {
  const member = files[name + ".json"];
  assert.ok(member);
  /** @type {unknown} */
  const value = JSON.parse(new TextDecoder().decode(member));
  /** @type {unknown} */
  const schema = JSON.parse(readFileSync("schemas/" + name + ".v1.schema.json", "utf8"));
  assert.ok(record(schema));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  assert.ok(validate(value), JSON.stringify(validate.errors));
  assert.ok(record(value));
  return value;
}

void test("kit archives retain only enabled direct variants and validate both members", async () => {
  const set = { type: "COMPONENT_SET", id: "2:1", parent: { type: "PAGE", id: "0:1" },
    visible: true, layoutMode: "GRID", width: 420, height: 80 };
  const firstVariant = { ...frame([{ ...text("First"), x: 0, y: 0 }]), type: "COMPONENT", id: "2:2", parent: set,
    x: 0, y: 0, variantProperties: { Size: "Normal", State: "Default" } };
  const secondVariant = { ...frame(), type: "COMPONENT", id: "2:3", parent: set,
    x: 120, y: 0, variantProperties: { Size: "Normal", State: "Disabled" } };
  /** @type {string[]} */
  const lookups = [];
  const fixture = kitHost([set], {
    getNodeByIdAsync: (/** @type {string} */ id) => {
      lookups.push(id);
      return Promise.resolve([firstVariant, secondVariant].find((node) => node.id === id));
    },
  });
  const request = requestKit({ variants: ["2:3", "2:2"] });
  const capture = capturedKit(await fixture.dispatch(request));
  const zip = await makeKitArchive(capture);
  assert.equal((await fixture.dispatch({ kind: "confirm-kit", requestId: 1 }))["kind"], "kit-confirmed");
  assert.equal(fixture.listeners.size, 0);
  assert.deepEqual(lookups, ["2:3", "2:2", "2:3", "2:2"]);
  const repeated = capturedKit(await fixture.dispatch(request));
  assert.deepEqual(zip, await makeKitArchive(repeated));
  const files = unzipSync(zip);
  assert.deepEqual(Object.keys(files), ["kit-capture.json", "snapshot.json"]);
  const member = readKitMember(files, "kit-capture");
  const snapshot = readKitMember(files, "snapshot");
  assert.ok(Array.isArray(snapshot["roots"]));
  const roots = /** @type {unknown[]} */ (snapshot["roots"]);
  assert.deepEqual(roots.map((root) => {
    assert.ok(record(root) && record(root["facts"]));
    assert.equal(root["facts"]["x"], undefined);
    return root["id"];
  }), ["2:3", "2:2"]);
  assert.deepEqual(member["setGeometry"], { layoutMode: "GRID", width: 420, height: 80, tiles: [
    { nodeId: "2:3", x: 120, y: 0, width: 320, height: 100 },
    { nodeId: "2:2", x: 0, y: 0, width: 320, height: 100 },
  ] });
  /** @type {unknown} */
  const altered = JSON.parse(capture.document);
  assert.ok(record(altered) && record(altered["sidecar"]) && Array.isArray(altered["sidecar"]["enabledVariants"]));
  altered["sidecar"]["enabledVariants"].reverse();
  await assert.rejects(makeKitArchive({ ...capture, document: JSON.stringify(altered) }), /KIT_VARIANT_UNAVAILABLE/u);

  secondVariant.variantProperties = { Size: "", State: "Disabled" };
  const invalid = await fixture.dispatch(request);
  assert.equal(invalid["code"], "KIT_VARIANT_UNAVAILABLE");
  assert.equal(invalid["sourceRef"], "2:3");
  assert.equal(invalid["field"], "variantProperties");
});

void test("kit capture joins local styles, aliases, instance identity and passive PNG bytes", async () => {
  const leaf = { ...rectangle(), x: 0, y: 0, width: 0.8, height: 0.8 };
  const instance = {
    ...frame([leaf]), type: "INSTANCE", id: "3:1",
    parent: { type: "SECTION", id: "0:5", visible: true, parent: { type: "PAGE", id: "0:1" } },
    fillStyleId: "S:local", boundVariables: { cornerRadius: { type: "VARIABLE_ALIAS", id: "VariableID:1:1" } },
    resolvedVariableModes: { "VariableCollectionId:1:1": "1:1" },
    getMainComponentAsync: () => Promise.resolve({ id: "3:2", remote: false, get children() { throw new Error("Master body read"); } }),
  };
  const collection = { id: "VariableCollectionId:1:1", remote: false, modes: [{ modeId: "1:1" }, { modeId: "1:2" }] };
  const alias = { type: "VARIABLE_ALIAS", id: "VariableID:1:2" };
  /** @type {number | typeof alias} */
  let terminal = 8;
  let remote = false;
  const fixture = kitHost([instance], {
    getStyleByIdAsync: () => Promise.resolve({ type: "PAINT", remote: false }),
    variables: {
      getVariableByIdAsync: (/** @type {string} */ id) => Promise.resolve({
        remote, resolvedType: "FLOAT", variableCollectionId: collection.id,
        resolveForConsumer: () => ({ resolvedType: "FLOAT", value: 8 }),
        valuesByMode: { "1:1": id === alias.id ? terminal : alias },
      }),
      getVariableCollectionByIdAsync: () => Promise.resolve(collection),
    },
  });
  const request = requestKit({ assets: ["1:3"], modes: [[collection.id, "1:1"]] });
  const capture = capturedKit(await fixture.dispatch(request));
  const zip = await makeKitArchive(capture);
  const path = "assets/" + createHash("sha256").update(blue).digest("hex") + ".png";
  const files = unzipSync(zip);
  assert.deepEqual(Object.keys(files), [path, "kit-capture.json", "snapshot.json"]);
  assert.deepEqual(Buffer.from(files[path] ?? []), blue);
  const manifest = readKitMember(files, "kit-capture");
  assert.deepEqual(manifest["instances"], [{ nodeId: "3:1", localComponentId: "3:2", styleFactsNode: "3:1" }]);
  assert.deepEqual(manifest["bindings"], [
    { kind: "local-style", nodeId: "3:1", field: "fillStyleId", styleId: "S:local", styleKind: "PAINT", styleFactsNode: "3:1" },
    { kind: "local-variable", nodeId: "3:1", field: "cornerRadius", type: "FLOAT", value: 8, chain: [
      { variableId: "VariableID:1:1", collectionId: collection.id, modeId: "1:1" },
      { variableId: "VariableID:1:2", collectionId: collection.id, modeId: "1:1" },
    ] },
  ]);
  const capturedSnapshot = readKitMember(files, "snapshot");
  assert.ok(Array.isArray(capturedSnapshot["roots"]));
  const capturedRoot = /** @type {unknown} */ (capturedSnapshot["roots"][0]);
  assert.ok(record(capturedRoot) && Array.isArray(capturedRoot["children"]));
  const capturedLeaf = /** @type {unknown} */ (capturedRoot["children"][0]);
  assert.ok(record(capturedLeaf) && record(capturedLeaf["facts"]));
  assert.equal(capturedLeaf["facts"]["width"], 0.8);
  assert.equal(capturedLeaf["facts"]["height"], 0.8);
  assert.equal(capturedLeaf["facts"]["rasterWidth"], 1);
  assert.equal(capturedLeaf["facts"]["rasterHeight"], 1);
  assert.equal(capturedLeaf["asset"], path);
  assert.deepEqual(manifest["assets"], [{
    nodeId: leaf.id, width: 1, height: 1, bytes: blue.byteLength,
    assetSha256: createHash("sha256").update(blue).digest("hex"), representation: "local-passive-png",
  }]);
  /** @type {unknown} */
  const altered = JSON.parse(capture.document);
  assert.ok(record(altered) && record(altered["sidecar"]) && Array.isArray(altered["sidecar"]["bindings"]));
  const variable = /** @type {unknown} */ (altered["sidecar"]["bindings"][1]);
  assert.ok(record(variable) && Array.isArray(variable["chain"]));
  const origin = /** @type {unknown} */ (variable["chain"][0]);
  assert.ok(record(origin));
  origin["variableId"] = "VariableID:9:9";
  await assert.rejects(makeKitArchive({ ...capture, document: JSON.stringify(altered) }), /KIT_REFERENCE_UNRESOLVED/u);
  origin["variableId"] = "VariableID:1:1";
  assert.ok(Array.isArray(altered["roots"]));
  const root = /** @type {unknown} */ (altered["roots"][0]);
  assert.ok(record(root) && record(root["facts"]) && record(root["facts"]["variableIds"]) &&
    record(root["facts"]["variableValues"]));
  root["facts"]["variableIds"]["fillStyleId"] = "VariableID:9:9";
  root["facts"]["variableValues"]["fillStyleId"] = 8;
  await assert.rejects(makeKitArchive({ ...capture, document: JSON.stringify(altered) }), /KIT_REFERENCE_UNRESOLVED/u);
  fixture.listeners.get("selectionchange")?.();
  assert.equal((await fixture.dispatch({ kind: "confirm-kit", requestId: 1 }))["code"], "CHANGED");
  assert.equal(fixture.listeners.size, 0);
  assert.equal((await fixture.dispatch(requestKit()))["code"], "KIT_MODE_REQUIRED");
  assert.equal((await fixture.dispatch(requestKit({ modes: [[collection.id, "1:2"]] })))["code"], "KIT_MODE_MISMATCH");
  terminal = { ...alias, id: "VariableID:1:1" };
  assert.equal((await fixture.dispatch(request))["code"], "KIT_ALIAS_CYCLE");
  remote = true;
  assert.deepEqual(JSON.parse(JSON.stringify(await fixture.dispatch(request))), {
    kind: "kit-failed", requestId: 1, code: "KIT_REMOTE_REFERENCE", sourceRef: "3:1", field: "cornerRadius",
  });
});

void test("kit capture refuses invisible ancestry, glass effects and over-limit requests", async () => {
  const root = { ...frame(), parent: { type: "SECTION", id: "0:5", visible: false,
    parent: { type: "PAGE", id: "0:1" } }, effects: [{ type: "GLASS", visible: true }] };
  const fixture = kitHost([root]);
  assert.equal((await fixture.dispatch(requestKit()))["code"], "KIT_SELECTION");
  root.parent.visible = true;
  assert.deepEqual(JSON.parse(JSON.stringify(await fixture.dispatch(requestKit()))), {
    kind: "kit-failed", requestId: 1, code: "KIT_UNSUPPORTED_EFFECT", sourceRef: "1:1", field: "effects",
  });
  const variants = Array.from({ length: 8 }, (_, index) => "2:" + index.toString(10));
  assert.ok(kitRequest(requestKit({ variants })));
  assert.equal(kitRequest(requestKit({ variants: [...variants, "2:8"] })), undefined);
});

void test("kit confirmation observes page changes during a later image export", async () => {
  const firstImage = { ...rectangle(), x: 0, y: 0 };
  /** @type {(() => void) | undefined} */
  let edit;
  let exports = 0;
  const secondImage = { ...rectangle(() => {
    exports += 1;
    if (exports === 2) edit?.();
    return Promise.resolve(blue);
  }), id: "1:4", x: 2, y: 0 };
  const root = { ...frame([firstImage, secondImage]), parent: { type: "PAGE", id: "0:1" } };
  const fixture = kitHost([root]);
  const request = requestKit({ assets: [firstImage.id, secondImage.id] });
  const capture = capturedKit(await fixture.dispatch(request));
  assert.equal((await fixture.dispatch({ kind: "confirm-kit", requestId: 1 }))["kind"], "kit-confirmed");
  const archive = unzipSync(await makeKitArchive(capture));
  assert.equal(Object.keys(archive).length, 3);

  exports = 0;
  edit = () => { fixture.listeners.get("nodechange")?.(); };
  capturedKit(await fixture.dispatch(request));
  assert.equal((await fixture.dispatch({ kind: "confirm-kit", requestId: 1 }))["code"], "CHANGED");
  assert.equal(fixture.listeners.size, 0);
});

void test("kit capture bounds child inspection before reading visibility", async () => {
  let reads = 0;
  const hidden = {
    id: "5:1",
    get visible() {
      reads += 1;
      return false;
    },
  };
  const parent = { type: "PAGE", id: "0:1" };
  const within = { ...frame(Array.from({ length: 512 }, () => hidden)), parent };
  const over = { ...frame([...within.children, hidden]), parent };
  const invalid = await kitHost([over]).dispatch(requestKit());
  assert.equal(invalid["code"], "KIT_LIMIT_EXCEEDED");
  assert.equal(invalid["field"], "children");
  assert.equal(reads, 0);
  capturedKit(await kitHost([within]).dispatch(requestKit()));
  assert.equal(reads, 512);
});

void test("kit capture excludes a hidden paint alias from aggregate bindings", async () => {
  const visibleAlias = { type: "VARIABLE_ALIAS", id: "VariableID:1:1" };
  const hiddenAlias = { type: "VARIABLE_ALIAS", id: "VariableID:1:2" };
  const collection = "VariableCollectionId:1:1";
  const root = {
    ...frame(),
    parent: { type: "PAGE", id: "0:1" },
    fills: [
      { ...color, boundVariables: { color: visibleAlias } },
      { ...color, visible: false, boundVariables: { color: hiddenAlias } },
    ],
    boundVariables: { fills: [visibleAlias, hiddenAlias] },
    resolvedVariableModes: { [collection]: "1:1" },
  };
  const fixture = kitHost([root], {
    variables: {
      getVariableByIdAsync: (/** @type {string} */ id) => {
        assert.equal(id, visibleAlias.id);
        return Promise.resolve({
          remote: false, resolvedType: "COLOR", variableCollectionId: collection,
          resolveForConsumer: () => ({ resolvedType: "COLOR", value: color.color }),
          valuesByMode: { "1:1": color.color },
        });
      },
      getVariableCollectionByIdAsync: () => Promise.resolve({ remote: false, modes: [{ modeId: "1:1" }] }),
    },
  });
  const capture = capturedKit(await fixture.dispatch(requestKit()));
  const files = unzipSync(await makeKitArchive(capture));
  const sidecar = readKitMember(files, "kit-capture");
  assert.deepEqual(sidecar["bindings"], [{
    kind: "local-variable", nodeId: "1:1", field: "fills.0.color", type: "COLOR", value: color.color,
    chain: [{ collectionId: collection, modeId: "1:1", variableId: visibleAlias.id }],
  }]);
  assert.ok(!capture.document.includes(hiddenAlias.id));
});


void test("kit capture retains individual weights for a mixed stroke", async () => {
  const root = {
    ...frame(),
    parent: { type: "PAGE", id: "0:1" },
    strokes: [color],
    strokeWeight: Symbol("mixed"),
    strokeTopWeight: 2,
    strokeRightWeight: 0,
    strokeBottomWeight: 3,
    strokeLeftWeight: 0,
    strokeAlign: "INSIDE",
  };
  const capture = capturedKit(await kitHost([root]).dispatch(requestKit()));
  const snapshot = readKitMember(unzipSync(await makeKitArchive(capture)), "snapshot");
  assert.ok(Array.isArray(snapshot["roots"]));
  const node = /** @type {unknown} */ (snapshot["roots"][0]);
  assert.ok(record(node) && record(node["facts"]));
  assert.equal(node["facts"]["strokeWeight"], undefined);
  assert.equal(node["facts"]["strokeTopWeight"], 2);
  assert.equal(node["facts"]["strokeRightWeight"], 0);
  assert.equal(node["facts"]["strokeBottomWeight"], 3);
  assert.equal(node["facts"]["strokeLeftWeight"], 0);
  assert.equal(node["facts"]["strokeAlign"], "INSIDE");
});

void test("kit capture resolves a scoped remote alias before unsupported shapes", async () => {
  const vector = { ...rectangle(), type: "VECTOR", x: 0, y: 0 };
  const remoteId = "VariableID:" + "0".repeat(40) + "/1:2";
  const label = {
    ...text("Remote style"),
    x: 0, y: 2,
    boundVariables: { fontSize: { type: "VARIABLE_ALIAS", id: remoteId } },
  };
  const root = { ...frame([vector, label]), parent: { type: "PAGE", id: "0:1" } };
  const fixture = kitHost([root], {
    variables: {
      getVariableByIdAsync: (/** @type {string} */ id) => {
        assert.equal(id, remoteId);
        return Promise.resolve({ remote: true });
      },
    },
  });
  const refusal = await fixture.dispatch(requestKit());
  assert.equal(refusal["code"], "KIT_REMOTE_REFERENCE");
  assert.equal(refusal["sourceRef"], label.id);
  assert.equal(refusal["field"], "fontSize");
  const nonlocalId = await kitHost([root], {
    variables: { getVariableByIdAsync: () => Promise.resolve({ remote: false }) },
  }).dispatch(requestKit());
  assert.equal(nonlocalId["code"], "KIT_REFERENCE_UNRESOLVED");
  assert.equal(nonlocalId["sourceRef"], label.id);
  assert.equal(nonlocalId["field"], "fontSize");
  const noAlias = await kitHost([{ ...root, children: [vector, { ...label, visible: false }] }]).dispatch(requestKit());
  assert.equal(noAlias["code"], "KIT_REFERENCE_UNRESOLVED");
  assert.equal(noAlias["sourceRef"], vector.id);
  assert.equal(noAlias["field"], "kind");
});
