import { CompilerError } from "../../compile-core/src/contracts.ts";
import type { AssetRef, DesignNode, JsonObject, JsonValue, Snapshot, SourceAdapter } from "../../compile-core/src/contracts.ts";

function hasVisibleEffect(effects: JsonValue | undefined, sourceRef: string): boolean {
  if (effects === undefined) return false;
  if (!Array.isArray(effects)) throw new CompilerError("INVALID_SNAPSHOT", sourceRef);
  for (const effect of effects) {
    if (effect === null || typeof effect !== "object" || Array.isArray(effect) ||
        typeof effect["type"] !== "string" || typeof effect["visible"] !== "boolean") {
      throw new CompilerError("INVALID_SNAPSHOT", sourceRef);
    }
    if (effect["visible"]) return true;
  }
  return false;
}

function checkNode(node: DesignNode): void {
  if (hasVisibleEffect(node.facts?.["effects"], node.sourceRef)) {
    throw new CompilerError("UNSUPPORTED_EFFECT", node.sourceRef);
  }
  if (node.facts?.["isMask"] === true) {
    throw new CompilerError("UNSUPPORTED_MASK", node.sourceRef);
  }
  for (const child of node.children) checkNode(child);
}

export const figmaSource: SourceAdapter = {
  id: "figma",
  version: "0.1.0",
  normalize(snapshot: Snapshot): readonly DesignNode[] {
    if (snapshot.source.adapter !== this.id || snapshot.source.version !== this.version) {
      throw new CompilerError("INVALID_SNAPSHOT");
    }
    for (const root of snapshot.roots) checkNode(root);
    return snapshot.roots;
  },
};

export interface FigmaKitAxis {
  readonly name: string;
  readonly value: string;
}

export interface FigmaKitVariant {
  readonly nodeId: string;
  readonly setId: string;
  readonly axes: readonly FigmaKitAxis[];
}

interface FigmaKitTile {
  readonly nodeId: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FigmaKitMode {
  readonly variableId: string;
  readonly collectionId: string;
  readonly modeId: string;
}

export interface FigmaKitColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a?: number;
}

interface FigmaKitOrigin {
  readonly nodeId: string;
  readonly field: string;
}

type FigmaKitVariable = FigmaKitOrigin & {
  readonly kind: "local-variable";
  readonly chain: readonly FigmaKitMode[];
} & ({ readonly type: "FLOAT"; readonly value: number } | { readonly type: "COLOR"; readonly value: FigmaKitColor });

type FigmaKitStyle = FigmaKitOrigin & {
  readonly kind: "local-style";
  readonly styleId: string;
  readonly styleKind: "PAINT" | "TEXT" | "EFFECT";
  readonly styleFactsNode: string;
};

export interface FigmaKitInstance {
  readonly nodeId: string;
  readonly localComponentId: string;
  readonly styleFactsNode: string;
}

export interface FigmaKitAsset {
  readonly nodeId: string;
  readonly assetSha256: string;
  readonly representation: "local-passive-png";
  readonly bytes: number;
  readonly width: number;
  readonly height: number;
}

export type FigmaKitBinding = FigmaKitStyle | FigmaKitVariable;

export interface FigmaKitCaptureV1 {
  readonly schemaVersion: "aik.kit-capture.v1";
  readonly source: {
    readonly kind: "figma";
    readonly pageId: string;
    readonly rootId: string;
    readonly rootKind: "frame" | "component" | "component-set" | "instance";
  };
  readonly enabledVariants: readonly FigmaKitVariant[];
  readonly instances: readonly FigmaKitInstance[];
  readonly bindings: readonly FigmaKitBinding[];
  readonly assets: readonly FigmaKitAsset[];
  readonly setGeometry?: {
    readonly layoutMode: "NONE" | "GRID" | "HORIZONTAL" | "VERTICAL";
    readonly width: number;
    readonly height: number;
    readonly tiles: readonly FigmaKitTile[];
  };
}

export interface NormalizeFigmaKitInput {
  readonly snapshot: Snapshot;
  readonly kitCapture: FigmaKitCaptureV1;
  readonly assets: ReadonlyMap<string, Readonly<AssetRef>>;
}

export interface NormalizedFigmaKit {
  readonly roots: readonly DesignNode[];
  readonly capture: FigmaKitCaptureV1;
  readonly assets: readonly AssetRef[];
}

export const figmaKitLimits = {
  variants: 8,
  depth: 16,
  instanceDepth: 4,
  nodes: 128,
  styles: 32,
  variables: 32,
  aliases: 8,
  bindings: 256,
  assets: 8,
  assetSide: 512,
  assetBytes: 2 * 1024 * 1024,
  totalAssetBytes: 8 * 1024 * 1024,
} as const;

export type FigmaKitIssue =
  | "KIT_VARIANT_UNAVAILABLE"
  | "KIT_REMOTE_REFERENCE"
  | "KIT_REFERENCE_UNRESOLVED"
  | "KIT_MODE_REQUIRED"
  | "KIT_MODE_MISMATCH"
  | "KIT_ALIAS_CYCLE"
  | "KIT_UNSUPPORTED_EFFECT"
  | "KIT_LIMIT_EXCEEDED";

export class FigmaKitError extends CompilerError {
  constructor(code: FigmaKitIssue, sourceRef: string, field: string) {
    super(code, sourceRef);
    this.diagnostic.feature = field;
  }
}

function kitCheck(condition: unknown, code: FigmaKitIssue, node: string, field: string): asserts condition {
  if (!condition) throw new FigmaKitError(code, node, field);
}

function object(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

function ownValue(source: JsonObject | undefined, key: string): JsonValue | undefined {
  return source && Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
}

function collectKitNodes(roots: readonly DesignNode[]): ReadonlyMap<string, DesignNode> {
  const nodes = new Map<string, DesignNode>();
  function visit(node: DesignNode, depth: number, instanceDepth: number): void {
    const nestedInstances = instanceDepth + Number(node.kind === "instance");
    kitCheck(depth <= figmaKitLimits.depth && nestedInstances <= figmaKitLimits.instanceDepth &&
      nodes.size < figmaKitLimits.nodes, "KIT_LIMIT_EXCEEDED", node.sourceRef, "children");
    kitCheck(node.sourceRef === node.id && !nodes.has(node.id), "KIT_REFERENCE_UNRESOLVED", node.sourceRef, "id");
    nodes.set(node.id, node);
    const effects = node.facts?.["effects"];
    if (effects !== undefined) {
      kitCheck(Array.isArray(effects) && effects.every((effect) => {
        const fact = object(effect);
        return fact?.["visible"] === false || (fact?.["visible"] === true &&
          (fact["type"] === "DROP_SHADOW" || fact["type"] === "INNER_SHADOW"));
      }), "KIT_UNSUPPORTED_EFFECT", node.sourceRef, "effects");
    }
    kitCheck(node.facts?.["isMask"] !== true, "KIT_REFERENCE_UNRESOLVED", node.sourceRef, "isMask");
    kitCheck(node.children.length <= figmaKitLimits.nodes - nodes.size, "KIT_LIMIT_EXCEEDED", node.id, "children");
    for (const child of node.children) visit(child, depth + 1, nestedInstances);
  }
  for (const root of roots) visit(root, 1, 0);
  return nodes;
}

function joinKitRoots(snapshot: Snapshot, capture: FigmaKitCaptureV1): void {
  const { source, enabledVariants, setGeometry } = capture;
  kitCheck(enabledVariants.length <= figmaKitLimits.variants, "KIT_LIMIT_EXCEEDED", source.rootId, "enabledVariants");
  if (source.rootKind === "component-set") {
    kitCheck(setGeometry && enabledVariants.length > 0 && enabledVariants.length === snapshot.roots.length &&
      setGeometry.tiles.length === enabledVariants.length, "KIT_VARIANT_UNAVAILABLE", source.rootId, "enabledVariants");
  } else {
    kitCheck(!setGeometry && snapshot.roots.length === 1 && snapshot.roots[0]?.id === source.rootId &&
      snapshot.roots[0].kind === source.rootKind, "KIT_REFERENCE_UNRESOLVED", source.rootId, "rootId");
    kitCheck(enabledVariants.length <= Number(source.rootKind === "component"), "KIT_VARIANT_UNAVAILABLE", source.rootId, "enabledVariants");
  }
  for (const [index, variant] of enabledVariants.entries()) {
    const root = snapshot.roots[index];
    const recordedAxes = object(root?.facts?.["variantProperties"]);
    const axes = new Set(variant.axes.map((axis) => axis.name));
    kitCheck(root?.kind === "component" && root.id === variant.nodeId && root.facts?.["variantSetId"] === variant.setId &&
      (!setGeometry || (variant.setId === source.rootId && setGeometry.tiles[index]?.nodeId === root.id)) &&
      recordedAxes && axes.size > 0 && axes.size === variant.axes.length && axes.size === Object.keys(recordedAxes).length &&
      variant.axes.every(({ name, value }) => ownValue(recordedAxes, name) === value),
    "KIT_VARIANT_UNAVAILABLE", variant.nodeId, "variantProperties");
  }
  if (source.rootKind === "component") {
    const root = snapshot.roots[0];
    kitCheck((root?.facts?.["variantSetId"] !== undefined) === (enabledVariants.length === 1),
      "KIT_VARIANT_UNAVAILABLE", source.rootId, "variantProperties");
  }
}

function joinInstances(nodes: ReadonlyMap<string, DesignNode>, entries: readonly FigmaKitInstance[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    const { nodeId, styleFactsNode, localComponentId } = entry;
    const node = nodes.get(nodeId);
    kitCheck(node?.kind === "instance" && styleFactsNode === nodeId && !seen.has(nodeId) &&
      node.facts?.["localComponentId"] === localComponentId,
    "KIT_REFERENCE_UNRESOLVED", nodeId, "localComponentId");
    seen.add(nodeId);
  }
  for (const node of nodes.values()) {
    kitCheck(node.kind !== "instance" || seen.has(node.id), "KIT_REFERENCE_UNRESOLVED", node.id, "localComponentId");
  }
}

function sameVariableValue(value: JsonValue | undefined, binding: FigmaKitVariable): boolean {
  if (binding.type === "FLOAT") return Number.isFinite(binding.value) && value === binding.value;
  const actual = object(value);
  const expected = binding.value;
  return actual !== undefined && Object.keys(actual).length === Object.keys(expected).length &&
    actual["r"] === expected.r && actual["g"] === expected.g && actual["b"] === expected.b && actual["a"] === expected.a;
}

const styleKinds = new Map([["fillStyleId", "PAINT"], ["strokeStyleId", "PAINT"], ["textStyleId", "TEXT"], ["effectStyleId", "EFFECT"]]);

function joinBindings(nodes: ReadonlyMap<string, DesignNode>, bindings: readonly FigmaKitBinding[], rootId: string): void {
  kitCheck(bindings.length <= figmaKitLimits.bindings, "KIT_LIMIT_EXCEEDED", rootId, "bindings");
  const seen = new Map<string, Map<string, FigmaKitBinding["kind"]>>();
  const styles = new Set<string>();
  const variables = new Set<string>();
  const modes = new Map<string, string>();
  for (const binding of bindings) {
    const { nodeId, field } = binding;
    const node = nodes.get(nodeId);
    const occurrences = seen.get(nodeId) ?? new Map<string, FigmaKitBinding["kind"]>();
    kitCheck(node && !occurrences.has(field), "KIT_REFERENCE_UNRESOLVED", nodeId, field);
    occurrences.set(field, binding.kind);
    seen.set(nodeId, occurrences);
    if (binding.kind === "local-style") {
      styles.add(binding.styleId);
      kitCheck(styles.size <= figmaKitLimits.styles, "KIT_LIMIT_EXCEEDED", nodeId, field);
      kitCheck(binding.styleFactsNode === nodeId && styleKinds.get(field) === binding.styleKind &&
        ownValue(object(node.facts?.["styleIds"]), field) === binding.styleId,
      "KIT_REFERENCE_UNRESOLVED", nodeId, field);
      continue;
    }
    kitCheck(binding.chain.length <= figmaKitLimits.aliases, "KIT_LIMIT_EXCEEDED", nodeId, field);
    const origin = binding.chain[0];
    kitCheck(origin && ownValue(object(node.facts?.["variableIds"]), field) === origin.variableId &&
      sameVariableValue(ownValue(object(node.facts?.["variableValues"]), field), binding),
      "KIT_REFERENCE_UNRESOLVED", nodeId, field);
    const chain = new Set<string>();
    const effectiveModes = object(node.facts?.["variableModes"]);
    for (const { variableId, collectionId, modeId } of binding.chain) {
      const key = variableId + "/" + modeId;
      kitCheck(!chain.has(key), "KIT_ALIAS_CYCLE", nodeId, field);
      chain.add(key);
      variables.add(key);
      kitCheck(variables.size <= figmaKitLimits.variables, "KIT_LIMIT_EXCEEDED", nodeId, field);
      kitCheck(ownValue(effectiveModes, collectionId) === modeId &&
        (!modes.has(collectionId) || modes.get(collectionId) === modeId), "KIT_MODE_MISMATCH", nodeId, field);
      modes.set(collectionId, modeId);
    }
  }
  for (const node of nodes.values()) {
    const occurrences = seen.get(node.id);
    for (const factsKey of ["styleIds", "variableIds", "variableValues"]) {
      const kind = factsKey === "styleIds" ? "local-style" : "local-variable";
      for (const field of Object.keys(object(node.facts?.[factsKey]) ?? {})) {
        kitCheck(occurrences?.get(field) === kind, "KIT_REFERENCE_UNRESOLVED", node.id, field);
      }
    }
  }
}

function joinAssets(input: NormalizeFigmaKitInput, nodes: ReadonlyMap<string, DesignNode>): readonly AssetRef[] {
  const { kitCapture, snapshot, assets } = input;
  const rootId = kitCapture.source.rootId;
  kitCheck(kitCapture.assets.length <= figmaKitLimits.assets && snapshot.assets.length <= figmaKitLimits.assets &&
    assets.size <= figmaKitLimits.assets, "KIT_LIMIT_EXCEEDED", rootId, "assets");
  const byDigest = new Map(snapshot.assets.map((asset) => [asset.sha256, asset]));
  kitCheck(snapshot.assets.length === byDigest.size && byDigest.size === assets.size,
    "KIT_REFERENCE_UNRESOLVED", rootId, "assets");
  const usedNodes = new Set<string>();
  const usedDigests = new Set<string>();
  let bytes = 0;
  for (const entry of kitCapture.assets) {
    const { nodeId, assetSha256, width, height } = entry;
    const node = nodes.get(nodeId);
    const asset = assets.get(assetSha256);
    const declared = byDigest.get(assetSha256);
    const path = "assets/" + assetSha256 + ".png";
    kitCheck(!usedNodes.has(nodeId) && node?.kind === "image" && node.asset === path && node.children.length === 0 &&
      node.facts?.["rasterWidth"] === width && node.facts["rasterHeight"] === height && declared?.path === path &&
      declared.mediaType === "image/png" && asset?.sha256 === assetSha256 && asset.path === path &&
      asset.mediaType === "image/png", "KIT_REFERENCE_UNRESOLVED", nodeId, "asset");
    usedNodes.add(nodeId);
    usedDigests.add(assetSha256);
    bytes += entry.bytes;
    kitCheck(entry.bytes >= 1 && entry.bytes <= figmaKitLimits.assetBytes && bytes <= figmaKitLimits.totalAssetBytes,
      "KIT_LIMIT_EXCEEDED", nodeId, "asset");
  }
  kitCheck(usedDigests.size === assets.size, "KIT_REFERENCE_UNRESOLVED", rootId, "assets");
  for (const node of nodes.values()) {
    kitCheck(node.asset === undefined || usedNodes.has(node.id), "KIT_REFERENCE_UNRESOLVED", node.id, "asset");
  }
  return snapshot.assets;
}

export function normalizeFigmaKit(input: NormalizeFigmaKitInput): NormalizedFigmaKit {
  const { snapshot, kitCapture } = input;
  kitCheck(snapshot.schemaVersion === "aik.snapshot.v1" && snapshot.source.adapter === "figma" &&
    snapshot.source.version === "0.1.0" && kitCapture.schemaVersion === "aik.kit-capture.v1" &&
    kitCapture.source.kind === "figma", "KIT_REFERENCE_UNRESOLVED", kitCapture.source.rootId, "source");
  joinKitRoots(snapshot, kitCapture);
  const nodes = collectKitNodes(snapshot.roots);
  joinInstances(nodes, kitCapture.instances);
  joinBindings(nodes, kitCapture.bindings, kitCapture.source.rootId);
  const assets = joinAssets(input, nodes);
  return { roots: snapshot.roots, capture: kitCapture, assets };
}
