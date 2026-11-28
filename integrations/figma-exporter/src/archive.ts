import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { zipSync } from "fflate";
import type { AssetRef, DesignNode, JsonObject, JsonValue, Snapshot } from "../../../packages/compile-core/src/contracts.ts";
import {
  canonical, id, kitIdentifier, limits, record, requireValue, utf8Length, validString,
} from "./contract.ts";
import type { Capture, KitCapture } from "./contract.ts";
import { normalizeAsset } from "./png.ts";
import { figmaKitLimits, normalizeFigmaKit } from "../../../packages/source-figma/src/index.ts";
import type { FigmaKitAsset, FigmaKitCaptureV1 } from "../../../packages/source-figma/src/index.ts";

type ReadState = { remaining: number; text: number; seen: Set<string>; image?: NonNullable<Capture["image"]>; assetPath?: string };

function between(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum && value <= maximum;
}

function hasKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) =>
    Object.prototype.hasOwnProperty.call(value, key));
}

function solidFills(value: unknown): value is JsonValue {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const paint: unknown = value[0];
  if (!record(paint) || !hasKeys(paint, ["type", "color"]) || paint["type"] !== "SOLID") return false;
  const color = paint["color"];
  return record(color) && hasKeys(color, ["r", "g", "b"]) && ["r", "g", "b"].every((key) => between(color[key], 0, 1));
}

const spacing = ["itemSpacing", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft"] as const;
const sizing = ["layoutSizingHorizontal", "layoutSizingVertical"] as const;
const alignment = ["primaryAxisAlignItems", "counterAxisAlignItems"] as const;

function frameFacts(facts: Record<string, unknown>): boolean {
  const keys = ["width", "height", "name", "layoutMode", ...sizing, ...alignment, ...spacing];
  if (facts["fills"] !== undefined) {
    if (!solidFills(facts["fills"])) return false;
    keys.push("fills");
  }
  return hasKeys(facts, keys) && validString(facts["name"], limits.name) &&
    (facts["layoutMode"] === "HORIZONTAL" || facts["layoutMode"] === "VERTICAL") &&
    sizing.every((key) => facts[key] === "FIXED" || facts[key] === "HUG") &&
    alignment.every((key) => facts[key] === "MIN" || facts[key] === "CENTER" || facts[key] === "MAX") &&
    spacing.every((key) => between(facts[key], 0, 4096));
}

function textFacts(facts: Record<string, unknown>): boolean {
  const segments = facts["styledSegments"];
  if (!hasKeys(facts, ["styledSegments"]) || !Array.isArray(segments) || segments.length !== 1) return false;
  const segment: unknown = segments[0];
  if (!record(segment) || !hasKeys(segment, ["fontName", "fontSize", "fills"])) return false;
  const font = segment["fontName"];
  return record(font) && hasKeys(font, ["family"]) && typeof font["family"] === "string" &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(font["family"]) &&
    between(segment["fontSize"], 1, 128) && solidFills(segment["fills"]);
}

function permittedFacts(facts: Record<string, unknown>, kind: string, image?: Capture["image"]): facts is JsonObject {
  if (kind === "text") return textFacts(facts);
  const { width, height } = facts;
  if (!between(width, Number.MIN_VALUE, 4096) || !between(height, Number.MIN_VALUE, 4096)) return false;
  if (kind === "frame") return frameFacts(facts);
  if (image) return hasKeys(facts, ["width", "height"]) && width === image.width && height === image.height;
  return hasKeys(facts, ["width", "height", ...sizing, "fills"]) &&
    sizing.every((axis) => facts[axis] === "FIXED") && solidFills(facts["fills"]);
}

function readNode(value: unknown, depth: number, state: ReadState): JsonObject {
  requireValue(depth <= limits.depth && --state.remaining >= 0, "LIMIT");
  requireValue(record(value), "CAPTURE");
  const { id: nodeId, sourceRef, kind, text, children, facts } = value;
  requireValue(id(nodeId) && sourceRef === nodeId && !state.seen.has(nodeId) &&
    (kind === "frame" || kind === "text" || kind === "rectangle") && (depth !== 1 || kind === "frame") &&
    Array.isArray(children) && (kind === "frame" || children.length === 0) &&
    record(facts), "CAPTURE");
  requireValue(children.length <= state.remaining, "LIMIT");
  state.seen.add(nodeId);
  if (kind === "text") {
    requireValue(validString(text, state.text) && text.length > 0, "CAPTURE");
    state.text -= text.length;
  } else {
    requireValue(text === undefined, "CAPTURE");
  }
  const image = state.image?.nodeId === nodeId ? state.image : undefined;
  requireValue((!image || kind === "rectangle") && permittedFacts(facts, kind, image), "CAPTURE");
  return {
    id: nodeId, kind, sourceRef, facts,
    children: children.map((child: unknown) => readNode(child, depth + 1, state)),
    ...(text === undefined ? {} : { text }),
    ...(image && state.assetPath !== undefined ? { asset: state.assetPath } : {}),
  };
}

function jsonFile(value: unknown): Uint8Array {
  const text = canonical(value) + "\n";
  requireValue(utf8Length(text) <= limits.metadata, "LIMIT");
  return new TextEncoder().encode(text);
}

export async function makeArchive(capture: Capture, alt: string, signal?: AbortSignal): Promise<Uint8Array> {
  const { image, document } = capture;
  requireValue(validString(document, limits.metadata) && utf8Length(document) <= limits.metadata, "LIMIT");
  const value: unknown = JSON.parse(document);
  const state: ReadState = { remaining: limits.nodes, text: limits.text, seen: new Set() };
  const files: Record<string, Uint8Array> = {};
  const assets: JsonObject[] = [];
  const rules: JsonObject[] = [];
  if (image) {
    requireValue(validString(alt, limits.alt) && alt.trim() === alt && alt.length > 0, "ALT");
    const png = await normalizeAsset(image.png, image.width, image.height, signal);
    const digest = bytesToHex(sha256(png));
    const path = "assets/" + digest + ".png";
    state.image = image;
    state.assetPath = path;
    assets.push({ path, sha256: digest, mediaType: "image/png" });
    rules.push({ id: "image-alt", nodeId: image.nodeId, property: "image-alt", value: alt, precedence: 100 });
    files[path] = png;
  }
  const root = readNode(value, 1, state);
  requireValue(!image || state.seen.has(image.nodeId), "CAPTURE");
  // Keys are inserted in ASCII order. All paths use ASCII and STORE has no data expansion.
  files["overlay.json"] = jsonFile({ schemaVersion: "aik.overlay.v1", rules });
  files["snapshot.json"] = jsonFile({
    schemaVersion: "aik.snapshot.v1", source: { adapter: "figma", version: "0.1.0" }, roots: [root], assets,
  });
  const size = Object.entries(files).reduce((sum, [path, data]) => sum + 76 + path.length * 2 + data.byteLength, 22);
  requireValue(size <= limits.archive, "LIMIT");
  // The ZIP library writes local calendar fields. Use the same fields in every timezone.
  const archive = zipSync(files, { level: 0, mtime: new Date(1980, 0, 2) });
  requireValue(archive.byteLength === size, "CAPTURE");
  return archive;
}

export async function makeKitArchive(capture: KitCapture, signal?: AbortSignal): Promise<Uint8Array> {
  const { document, images } = capture;
  requireValue(validString(document, limits.metadata) && utf8Length(document) <= limits.metadata &&
    images.length <= figmaKitLimits.assets, "KIT_LIMIT_EXCEEDED");
  const parsed: unknown = JSON.parse(document);
  requireValue(record(parsed) && record(parsed["sidecar"]) && Array.isArray(parsed["roots"]), "CAPTURE");
  const roots: readonly unknown[] = parsed["roots"];
  const sidecar = parsed["sidecar"];
  requireValue(isKitSidecar(sidecar), "CAPTURE");
  const assetsByDigest = new Map<string, AssetRef>();
  const assets: FigmaKitAsset[] = [];
  const files = new Map<string, Uint8Array>();
  const imageByNode = new Map<string, { path: string; width: number; height: number }>();
  let bytes = 0;
  let sourceBytes = 0;
  for (const { nodeId, width, height, png } of images) {
    sourceBytes += png.byteLength;
    requireValue(sourceBytes <= figmaKitLimits.totalAssetBytes, "KIT_LIMIT_EXCEEDED");
    requireValue(!imageByNode.has(nodeId), "CAPTURE");
    const normalized = await normalizeAsset(png, width, height, signal);
    const assetSha256 = bytesToHex(sha256(normalized));
    const path = "assets/" + assetSha256 + ".png";
    bytes += normalized.byteLength;
    requireValue(normalized.byteLength <= figmaKitLimits.assetBytes && bytes <= figmaKitLimits.totalAssetBytes,
      "KIT_LIMIT_EXCEEDED");
    assetsByDigest.set(assetSha256, { path, sha256: assetSha256, mediaType: "image/png" });
    files.set(path, normalized);
    imageByNode.set(nodeId, { path, width, height });
    assets.push({ nodeId, assetSha256, representation: "local-passive-png", bytes: normalized.byteLength, width, height });
  }

  let seen = 0;
  function attach(node: unknown, depth: number): DesignNode {
    requireValue(depth <= figmaKitLimits.depth && ++seen <= figmaKitLimits.nodes, "KIT_LIMIT_EXCEEDED");
    requireValue(record(node), "CAPTURE");
    const { id: nodeId, kind, sourceRef, children, facts, text } = node;
    requireValue(hasKeys(node, ["id", "kind", "sourceRef", "children", "facts", ...(text === undefined ? [] : ["text"])]) &&
      kitIdentifier(nodeId) && sourceRef === nodeId && typeof kind === "string" && kitNodeKinds.has(kind) &&
      record(facts) && jsonFact(facts) && Array.isArray(children) &&
      (text === undefined || validString(text, limits.text)), "CAPTURE");
    requireValue(kind === "text" ? typeof text === "string" && text.length > 0 && children.length === 0 : text === undefined, "CAPTURE");
    requireValue(children.length <= figmaKitLimits.nodes - seen, "KIT_LIMIT_EXCEEDED");
    const image = imageByNode.get(nodeId);
    requireValue((kind === "image") === (image !== undefined) &&
      facts["rasterWidth"] === undefined && facts["rasterHeight"] === undefined, "CAPTURE");
    return {
      id: nodeId, kind, sourceRef,
      facts: image ? { ...facts, rasterWidth: image.width, rasterHeight: image.height } : facts,
      children: children.map((child: unknown) => attach(child, depth + 1)),
      ...(text === undefined ? {} : { text }), ...(image ? { asset: image.path } : {}),
    };
  }

  // Sort fresh arrays in place for the plugin iframe's ES2020 baseline.
  const sortedAssets = [...assetsByDigest.values()];
  sortedAssets.sort((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  const snapshot: Snapshot = {
    schemaVersion: "aik.snapshot.v1", source: { adapter: "figma", version: "0.1.0" },
    roots: roots.map((root) => attach(root, 1)),
    assets: sortedAssets,
  };
  const kitCapture: FigmaKitCaptureV1 = { ...sidecar, assets };
  normalizeFigmaKit({ snapshot, kitCapture, assets: assetsByDigest });
  files.set("kit-capture.json", jsonFile(kitCapture));
  files.set("snapshot.json", jsonFile(snapshot));
  // oxlint-disable-next-line unicorn/no-array-sort
  const entries = [...files.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const size = entries.reduce((sum, [path, content]) => sum + 76 + path.length * 2 + content.byteLength, 22);
  requireValue(size <= figmaKitLimits.totalAssetBytes + 2 * limits.metadata + 4096, "KIT_LIMIT_EXCEEDED");
  const archive = zipSync(Object.fromEntries(entries), { level: 0, mtime: new Date(1980, 0, 2) });
  requireValue(archive.byteLength === size, "CAPTURE");
  return archive;
}

const kitNodeKinds = new Set(["frame", "component", "instance", "group", "text", "rectangle", "image"]);
const kitRootKinds = new Set(["frame", "component", "component-set", "instance"]);
const layoutModes = new Set(["NONE", "GRID", "HORIZONTAL", "VERTICAL"]);

function jsonFact(value: unknown, depth = 0): value is JsonValue {
  if (depth > 8) return false;
  if (value === null || typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((entry: unknown) => jsonFact(entry, depth + 1));
  return record(value) && Object.values(value).every((entry) => jsonFact(entry, depth + 1));
}

function list(value: unknown, maximum: number, check: (entry: unknown) => boolean): boolean {
  return Array.isArray(value) && value.length <= maximum && value.every(check);
}

function variantFact(value: unknown): boolean {
  return record(value) && hasKeys(value, ["nodeId", "setId", "axes"]) &&
    kitIdentifier(value["nodeId"]) && kitIdentifier(value["setId"]) &&
    Array.isArray(value["axes"]) && value["axes"].length > 0 &&
    list(value["axes"], figmaKitLimits.variants, (axis) =>
      record(axis) && hasKeys(axis, ["name", "value"]) && label(axis["name"]) && label(axis["value"]));
}

function label(value: unknown): boolean {
  return validString(value, 128) && value.length > 0;
}

function instanceFact(value: unknown): boolean {
  return record(value) && hasKeys(value, ["nodeId", "localComponentId", "styleFactsNode"]) &&
    kitIdentifier(value["nodeId"]) && kitIdentifier(value["localComponentId"]) && kitIdentifier(value["styleFactsNode"]);
}

function bindingFact(value: unknown): boolean {
  if (!record(value) || !kitIdentifier(value["nodeId"]) || typeof value["field"] !== "string" ||
    !/^[A-Za-z0-9._-]{1,128}$/u.test(value["field"])) return false;
  if (value["kind"] === "local-style") {
    return hasKeys(value, ["nodeId", "field", "kind", "styleId", "styleKind", "styleFactsNode"]) &&
      kitIdentifier(value["styleId"]) && kitIdentifier(value["styleFactsNode"]) &&
      (value["styleKind"] === "PAINT" || value["styleKind"] === "TEXT" || value["styleKind"] === "EFFECT");
  }
  if (value["kind"] !== "local-variable" || !hasKeys(value, ["nodeId", "field", "kind", "chain", "type", "value"]) ||
    !Array.isArray(value["chain"]) || value["chain"].length === 0 || !list(value["chain"], figmaKitLimits.aliases, (link) =>
      record(link) && hasKeys(link, ["variableId", "collectionId", "modeId"]) &&
      kitIdentifier(link["variableId"]) && kitIdentifier(link["collectionId"]) && kitIdentifier(link["modeId"]))) return false;
  const result = value["value"];
  if (value["type"] === "FLOAT") return typeof result === "number" && Number.isFinite(result);
  if (value["type"] !== "COLOR" || !record(result)) return false;
  const keys = Object.prototype.hasOwnProperty.call(result, "a") ? ["r", "g", "b", "a"] : ["r", "g", "b"];
  return hasKeys(result, keys) && keys.every((key) => between(result[key], 0, 1));
}

function geometryFact(value: unknown): boolean {
  return record(value) && hasKeys(value, ["layoutMode", "width", "height", "tiles"]) &&
    typeof value["layoutMode"] === "string" && layoutModes.has(value["layoutMode"]) &&
    between(value["width"], 0, 1_000_000) && between(value["height"], 0, 1_000_000) &&
    Array.isArray(value["tiles"]) && value["tiles"].length > 0 &&
    list(value["tiles"], figmaKitLimits.variants, (tile) =>
      record(tile) && hasKeys(tile, ["nodeId", "x", "y", "width", "height"]) &&
      kitIdentifier(tile["nodeId"]) && between(tile["x"], -1_000_000, 1_000_000) && between(tile["y"], -1_000_000, 1_000_000) &&
      between(tile["width"], 0, 1_000_000) && between(tile["height"], 0, 1_000_000));
}

function isKitSidecar(value: Record<string, unknown>): value is Record<string, unknown> & Omit<FigmaKitCaptureV1, "assets"> {
  const { source, setGeometry } = value;
  return hasKeys(value, [
    "schemaVersion", "source", "enabledVariants", "instances", "bindings", ...(setGeometry === undefined ? [] : ["setGeometry"]),
  ]) && value["schemaVersion"] === "aik.kit-capture.v1" && record(source) &&
    hasKeys(source, ["kind", "pageId", "rootId", "rootKind"]) && source["kind"] === "figma" &&
    kitIdentifier(source["pageId"]) && kitIdentifier(source["rootId"]) &&
    typeof source["rootKind"] === "string" && kitRootKinds.has(source["rootKind"]) &&
    (source["rootKind"] === "component-set" ? geometryFact(setGeometry) : setGeometry === undefined) &&
    list(value["enabledVariants"], figmaKitLimits.variants, variantFact) &&
    list(value["instances"], figmaKitLimits.nodes, instanceFact) &&
    list(value["bindings"], figmaKitLimits.bindings, bindingFact);
}
