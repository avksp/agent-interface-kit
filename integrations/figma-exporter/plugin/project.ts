import { FigmaKitError, figmaKitLimits } from "../../../packages/source-figma/src/index.ts";
import type {
  FigmaKitBinding, FigmaKitCaptureV1, FigmaKitInstance, FigmaKitIssue, FigmaKitMode, FigmaKitVariant,
} from "../../../packages/source-figma/src/index.ts";
import type { KitRequest } from "../src/contract.ts";
import type { JsonObject } from "../../../packages/compile-core/src/contracts.ts";
import { canonical, id, kitIdentifier, limits, pngSide, requireValue, utf8Length, validString } from "../src/contract.ts";
import type { IssueCode } from "../src/contract.ts";

type Supported = FrameNode | TextNode | RectangleNode;
type ImageRect = { node: RectangleNode; width: number; height: number; paint: JsonObject };
type Walk = { remaining: number; text: number; seen: Set<string>; image?: ImageRect };
type Projection = { pageId: string; document: string; image?: ImageRect };
type Host = Pick<PluginAPI, "currentPage">;

function quantity(value: number, minimum = 0, maximum = 4096): number {
  requireValue(Number.isFinite(value) && value >= minimum && value <= maximum, "LIMIT");
  return value;
}

function noBindings(value: object | undefined): boolean {
  return value === undefined || Object.keys(value).length === 0;
}

function bounds(node: Supported): JsonObject {
  requireValue(node.width > 0 && node.height > 0, "UNSUPPORTED");
  return { width: quantity(node.width), height: quantity(node.height) };
}

function common(node: Supported, depth: number): void {
  requireValue(node.opacity === 1 && node.rotation === 0 && !node.isMask &&
    (node.blendMode === "NORMAL" || node.blendMode === "PASS_THROUGH") &&
    node.effects.length === 0 && node.strokes.length === 0 && node.reactions.length === 0 &&
    node.effectStyleId === "" && node.fillStyleId === "" && node.strokeStyleId === "" &&
    noBindings(node.boundVariables) && node.minWidth === null && node.minHeight === null &&
    node.maxWidth === null && node.maxHeight === null, "UNSUPPORTED");
  if (depth > 1) {
    requireValue(node.layoutPositioning === "AUTO" && node.layoutAlign === "INHERIT" && node.layoutGrow === 0, "UNSUPPORTED");
  }
}

function paintFor(node: Supported, emptyAllowed: boolean): SolidPaint | ImagePaint | undefined {
  const paints = node.fills;
  requireValue(typeof paints !== "symbol" && paints.length <= 1, "UNSUPPORTED");
  const paint = paints[0];
  if (paint === undefined && emptyAllowed) return undefined;
  requireValue(paint && (paint.type === "SOLID" || paint.type === "IMAGE") && (paint.visible ?? true) &&
    (paint.blendMode ?? "NORMAL") === "NORMAL" && (paint.opacity ?? 1) === 1, "UNSUPPORTED");
  return paint;
}

function solid(paint: SolidPaint): JsonObject {
  requireValue(noBindings(paint.boundVariables) && paint.color.sourceColor === undefined, "UNSUPPORTED");
  const { r, g, b } = paint.color;
  return { type: "SOLID", color: { r: quantity(r, 0, 1), g: quantity(g, 0, 1), b: quantity(b, 0, 1) } };
}

function frameFacts(node: FrameNode): JsonObject {
  const {
    layoutMode, layoutWrap, layoutSizingHorizontal, layoutSizingVertical, primaryAxisAlignItems, counterAxisAlignItems,
    paddingTop, paddingRight, paddingBottom, paddingLeft, itemSpacing,
  } = node;
  requireValue((layoutMode === "HORIZONTAL" || layoutMode === "VERTICAL") && layoutWrap === "NO_WRAP" &&
    !node.clipsContent && !node.itemReverseZIndex && node.cornerRadius === 0 &&
    (layoutSizingHorizontal === "FIXED" || layoutSizingHorizontal === "HUG") &&
    (layoutSizingVertical === "FIXED" || layoutSizingVertical === "HUG") &&
    (primaryAxisAlignItems === "MIN" || primaryAxisAlignItems === "CENTER" || primaryAxisAlignItems === "MAX") &&
    (counterAxisAlignItems === "MIN" || counterAxisAlignItems === "CENTER" || counterAxisAlignItems === "MAX"), "UNSUPPORTED");
  const fill = paintFor(node, true);
  requireValue(!fill || fill.type === "SOLID", "UNSUPPORTED");
  return {
    ...bounds(node), name: node.name, layoutMode, layoutSizingHorizontal, layoutSizingVertical,
    primaryAxisAlignItems, counterAxisAlignItems, itemSpacing: quantity(itemSpacing),
    paddingTop: quantity(paddingTop), paddingRight: quantity(paddingRight), paddingBottom: quantity(paddingBottom),
    paddingLeft: quantity(paddingLeft), ...(fill?.type === "SOLID" ? { fills: [solid(fill)] } : {}),
  };
}

const axisDefaults = new Map<string, number>([["wght", 400], ["wdth", 100], ["slnt", 0], ["ital", 0]]);
function textFacts(node: TextNode, text: string): JsonObject {
  const { fontName, fontSize, letterSpacing, lineHeight } = node;
  requireValue(typeof fontName !== "symbol" && fontName.style === "Regular" &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,63}$/u.test(fontName.family) &&
    Object.entries(fontName.variationSettings ?? {}).every(([axis, value]) => axisDefaults.get(axis) === value) &&
    typeof fontSize === "number" && typeof lineHeight !== "symbol" && lineHeight.unit === "AUTO" &&
    typeof letterSpacing !== "symbol" && letterSpacing.value === 0 &&
    !node.hasMissingFont && node.leadingTrim === "NONE" && node.textStyleId === "" &&
    node.textDecoration === "NONE" && node.textCase === "ORIGINAL" && node.hyperlink === null &&
    node.textAlignHorizontal === "LEFT" && node.textAlignVertical === "TOP" &&
    node.textAutoResize === "WIDTH_AND_HEIGHT" && node.textTruncation === "DISABLED" &&
    node.paragraphIndent === 0 && node.paragraphSpacing === 0, "UNSUPPORTED");
  const list = node.getRangeListOptions(0, text.length);
  requireValue(typeof list !== "symbol" && list.type === "NONE", "UNSUPPORTED");
  const paint = paintFor(node, false);
  requireValue(paint?.type === "SOLID", "UNSUPPORTED");
  return {
    styledSegments: [{
      fontName: { family: fontName.family }, fontSize: quantity(fontSize, 1, 128), fills: [solid(paint)],
    }],
  };
}

function fingerprint(paint: ImagePaint): JsonObject {
  const { imageHash, imageTransform, filters } = paint;
  requireValue(validString(imageHash, limits.imageHash) && imageHash.length > 0, "LIMIT");
  requireValue(paint.scaleMode === "FILL" && (paint.rotation ?? 0) === 0 && (paint.scalingFactor ?? 1) === 1 &&
    (imageTransform === undefined || (imageTransform[0][0] === 1 && imageTransform[0][1] === 0 &&
      imageTransform[0][2] === 0 && imageTransform[1][0] === 0 && imageTransform[1][1] === 1 &&
      imageTransform[1][2] === 0)) &&
    Object.values(filters ?? {}).every((value) => value === 0), "UNSUPPORTED");
  return {
    imageHash, scaleMode: paint.scaleMode, imageTransform: imageTransform?.map((row) => [...row]) ?? null,
    opacity: paint.opacity ?? null, blendMode: paint.blendMode ?? null, visible: paint.visible ?? null,
    rotation: paint.rotation ?? null, scalingFactor: paint.scalingFactor ?? null,
    filters: filters ? { ...filters } : null,
  };
}

function rectangleFacts(node: RectangleNode, walk: Walk): JsonObject {
  requireValue(node.cornerRadius === 0 &&
    node.layoutSizingHorizontal === "FIXED" && node.layoutSizingVertical === "FIXED", "UNSUPPORTED");
  const facts = bounds(node);
  const paint = paintFor(node, false);
  requireValue(paint !== undefined, "UNSUPPORTED");
  if (paint.type === "SOLID") {
    return { ...facts, layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED", fills: [solid(paint)] };
  }
  requireValue(walk.image === undefined, "UNSUPPORTED");
  const { width, height } = node;
  requireValue(pngSide(width) && pngSide(height), "LIMIT");
  walk.image = { node, width, height, paint: fingerprint(paint) };
  return facts;
}

function projectNode(node: SceneNode, depth: number, walk: Walk): JsonObject {
  requireValue(depth <= limits.depth, "LIMIT");
  requireValue(node.type === "FRAME" || node.type === "TEXT" || node.type === "RECTANGLE", "UNSUPPORTED");
  requireValue(id(node.id) && validString(node.name, limits.name), "LIMIT");
  requireValue(!walk.seen.has(node.id), "UNSUPPORTED");
  walk.seen.add(node.id);
  common(node, depth);
  const base = { id: node.id, sourceRef: node.id };
  if (node.type === "TEXT") {
    const text = node.characters;
    requireValue(text.length > 0 && validString(text, walk.text), "LIMIT");
    walk.text -= text.length;
    return { ...base, kind: "text", children: [], text, facts: textFacts(node, text) };
  }
  if (node.type === "RECTANGLE") {
    return { ...base, kind: "rectangle", children: [], facts: rectangleFacts(node, walk) };
  }
  const facts = frameFacts(node);
  const children = node.children;
  requireValue(children.length <= walk.remaining, "LIMIT");
  walk.remaining -= children.length;
  const included: JsonObject[] = [];
  for (const child of children) {
    if (child.visible) included.push(projectNode(child, depth + 1, walk));
  }
  return { ...base, kind: "frame", children: included, facts };
}

export function project(host: Host, issue: IssueCode = "SELECTION"): Projection {
  const page = host.currentPage;
  const selection = page.selection;
  requireValue(selection.length === 1, issue);
  const root = selection[0];
  requireValue(root?.type === "FRAME" && root.visible && root.parent?.id === page.id && id(page.id), issue);
  const walk: Walk = { remaining: limits.nodes - 1, text: limits.text, seen: new Set() };
  const document = canonical(projectNode(root, 1, walk));
  requireValue(utf8Length(document) <= limits.metadata, "LIMIT");
  return walk.image ? { pageId: page.id, document, image: walk.image } : { pageId: page.id, document };
}

type KitRoot = FrameNode | ComponentNode | InstanceNode | ComponentSetNode;
type KitHost = Pick<PluginAPI, "currentPage" | "variables" | "getStyleByIdAsync" | "getNodeByIdAsync">;
type KitLeaf = SceneNode & ExportMixin;
type KitImage = { node: KitLeaf };
type KitScopedNode = {
  node: SceneNode;
  effects: JsonObject[];
  referenceFacts: JsonObject;
  children: readonly KitScopedNode[];
};
type KitWalk = {
  host: KitHost;
  request: KitRequest;
  bindings: FigmaKitBinding[];
  instances: FigmaKitInstance[];
  images: KitImage[];
  nodes: Set<string>;
  styles: Map<string, Promise<BaseStyle | null>>;
  variables: Map<string, Promise<Variable | null>>;
  collections: Map<string, Promise<VariableCollection | null>>;
  variableModes: Set<string>;
  textBytes: number;
  childEntries: number;
};

export interface KitProjection {
  readonly pageId: string;
  readonly rootId: string;
  readonly document: string;
  readonly images: readonly KitImage[];
}

function expectKit(condition: unknown, code: FigmaKitIssue, node: string, field: string): asserts condition {
  if (!condition) throw new FigmaKitError(code, node, field);
}

async function kitRead<T>(operation: () => Promise<T>, code: FigmaKitIssue, node: string, field: string): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new FigmaKitError(code, node, field);
  }
}

function kitNumber(value: number, node: string, field: string, min = -1_000_000, max = 1_000_000): number {
  expectKit(Number.isFinite(value) && value >= min && value <= max, "KIT_LIMIT_EXCEEDED", node, field);
  return value;
}

function kitLabel(value: string, node: string, field: string): string {
  expectKit(validString(value, 128) && value.length > 0, "KIT_LIMIT_EXCEEDED", node, field);
  return value;
}

function kitId(value: string, node: string, field: string): string {
  expectKit(kitIdentifier(value), "KIT_REFERENCE_UNRESOLVED", node, field);
  return value;
}

function kitVisibleOnPage(node: SceneNode, page: PageNode): boolean {
  let current: BaseNode | null = node;
  // The selection may be nested. Bound the ancestry walk separately.
  for (let depth = 0; current && depth <= figmaKitLimits.depth; depth += 1) {
    if (current.type === "PAGE") return current.id === page.id;
    if ("visible" in current && !current.visible) return false;
    current = current.parent;
  }
  return false;
}

function kitRoot(node: SceneNode | undefined): node is KitRoot {
  return node?.type === "FRAME" || node?.type === "COMPONENT" || node?.type === "COMPONENT_SET" || node?.type === "INSTANCE";
}

const kitRootKinds = {
  FRAME: "frame", COMPONENT: "component", COMPONENT_SET: "component-set", INSTANCE: "instance",
} as const;

function kitVariant(node: ComponentNode, parent: ComponentSetNode): FigmaKitVariant {
  let properties: ComponentNode["variantProperties"];
  try {
    properties = node.variantProperties;
  } catch {
    throw new FigmaKitError("KIT_VARIANT_UNAVAILABLE", node.id, "variantProperties");
  }
  // Figma main uses ES2020. Sort the new entries array in place.
  // oxlint-disable-next-line unicorn/no-array-sort
  const axes = Object.entries(properties ?? {}).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  expectKit(axes.length >= 1 && axes.length <= figmaKitLimits.variants && axes.every(([name, value]) =>
    name.length > 0 && value.length > 0 && validString(name, 128) && validString(value, 128)),
  "KIT_VARIANT_UNAVAILABLE", node.id, "variantProperties");
  return {
    nodeId: node.id,
    setId: kitId(parent.id, node.id, "setId"),
    axes: axes.map(([name, value]) => ({ name, value })),
  };
}

async function kitRoots(host: KitHost, root: KitRoot, request: KitRequest): Promise<{ nodes: readonly KitRoot[]; variants: readonly FigmaKitVariant[] }> {
  if (root.type !== "COMPONENT_SET") {
    expectKit(request.variants.length === 0, "KIT_VARIANT_UNAVAILABLE", root.id, "enabledVariants");
    const variant = root.type === "COMPONENT" && root.parent?.type === "COMPONENT_SET" ? kitVariant(root, root.parent) : undefined;
    return { nodes: [root], variants: variant ? [variant] : [] };
  }
  expectKit(request.variants.length > 0, "KIT_VARIANT_UNAVAILABLE", root.id, "enabledVariants");
  expectKit(request.variants.length <= figmaKitLimits.variants, "KIT_LIMIT_EXCEEDED", root.id, "enabledVariants");
  const seen = new Set<string>();
  const nodes: ComponentNode[] = [];
  for (const nodeId of request.variants) {
    const member = await kitRead(() => host.getNodeByIdAsync(nodeId), "KIT_VARIANT_UNAVAILABLE", nodeId, "enabledVariants");
    expectKit(!seen.has(nodeId) && member?.type === "COMPONENT" && member.visible && member.parent?.id === root.id,
      "KIT_VARIANT_UNAVAILABLE", nodeId, "enabledVariants");
    seen.add(nodeId);
    nodes.push(member);
  }
  return { nodes, variants: nodes.map((node) => kitVariant(node, root)) };
}

function kitSetGeometry(root: ComponentSetNode, selected: readonly KitRoot[]): NonNullable<FigmaKitCaptureV1["setGeometry"]> {
  return {
    layoutMode: root.layoutMode,
    width: kitNumber(root.width, root.id, "width", 0),
    height: kitNumber(root.height, root.id, "height", 0),
    tiles: selected.map((node) => ({
      nodeId: node.id, x: kitNumber(node.x, node.id, "x"), y: kitNumber(node.y, node.id, "y"),
      width: kitNumber(node.width, node.id, "width", 0), height: kitNumber(node.height, node.id, "height", 0),
    })),
  };
}

function kitColor(value: RGB | RGBA, node: string, field: string): JsonObject & { r: number; g: number; b: number; a?: number } {
  const { r, g, b } = value;
  const a = "a" in value ? kitNumber(value.a, node, field, 0, 1) : undefined;
  return {
    r: kitNumber(r, node, field, 0, 1), g: kitNumber(g, node, field, 0, 1), b: kitNumber(b, node, field, 0, 1),
    ...(a === undefined ? {} : { a }),
  };
}

function kitPaints(paints: readonly Paint[] | PluginAPI["mixed"], node: string, field: string): JsonObject[] {
  expectKit(typeof paints !== "symbol", "KIT_REFERENCE_UNRESOLVED", node, field);
  expectKit(paints.length <= 8, "KIT_LIMIT_EXCEEDED", node, field);
  return paints.flatMap((paint) => {
    if (paint.visible === false) return [];
    expectKit(paint.type === "SOLID" && (paint.blendMode ?? "NORMAL") === "NORMAL" && !paint.color.sourceColor,
      "KIT_REFERENCE_UNRESOLVED", node, field);
    return [{ type: paint.type, color: kitColor(paint.color, node, field), opacity: kitNumber(paint.opacity ?? 1, node, field, 0, 1) }];
  });
}

function kitEffects(node: SceneNode): JsonObject[] {
  if (!("effects" in node)) return [];
  expectKit(node.effects.length <= 8, "KIT_LIMIT_EXCEEDED", node.id, "effects");
  return node.effects.map((effect) => {
    if (!effect.visible) return { type: effect.type, visible: false };
    expectKit((effect.type === "DROP_SHADOW" || effect.type === "INNER_SHADOW") && effect.blendMode === "NORMAL" &&
      !effect.color.sourceColor && (effect.type !== "DROP_SHADOW" || !effect.showShadowBehindNode),
    "KIT_UNSUPPORTED_EFFECT", node.id, "effects");
    return {
      type: effect.type, visible: true, color: kitColor(effect.color, node.id, "effects.color"),
      offset: { x: kitNumber(effect.offset.x, node.id, "effects.x"), y: kitNumber(effect.offset.y, node.id, "effects.y") },
      radius: kitNumber(effect.radius, node.id, "effects.radius", 0),
      spread: kitNumber(effect.spread ?? 0, node.id, "effects.spread"),
    };
  });
}

function kitAlias(value: unknown): value is VariableAlias {
  return value !== null && typeof value === "object" && "type" in value && value.type === "VARIABLE_ALIAS" &&
    "id" in value && typeof value.id === "string" &&
    ((value.id.length <= 128 && /^VariableID:[A-Za-z0-9_-]+\/[0-9]+:[0-9]+$/u.test(value.id)) ||
      kitIdentifier(value.id));
}

function kitAliases(node: SceneNode): readonly { field: string; alias: VariableAlias }[] {
  const entries: { field: string; alias: VariableAlias }[] = [];
  const indexed = new Map<string, Set<string>>();
  const properties = [
    ["fills", "fills" in node && typeof node.fills !== "symbol" ? node.fills : []],
    ["strokes", "strokes" in node && typeof node.strokes !== "symbol" ? node.strokes : []],
    ["effects", "effects" in node ? node.effects : []],
  ] as const;
  for (const [field, items] of properties) {
    expectKit(items.length <= 8, "KIT_LIMIT_EXCEEDED", node.id, field);
    const ids = new Set<string>();
    for (const [index, item] of items.entries()) {
      if (!("boundVariables" in item)) continue;
      for (const [member, alias] of Object.entries(item.boundVariables ?? {})) {
        expectKit(kitAlias(alias), "KIT_REFERENCE_UNRESOLVED", node.id, field);
        ids.add(alias.id);
        if (item.visible !== false) {
          const path = field + "." + index.toString(10) + "." + member;
          entries.push({ field: path, alias });
        }
      }
    }
    indexed.set(field, ids);
  }
  for (const [field, value] of Object.entries(node.boundVariables ?? {})) {
    if (kitAlias(value)) {
      entries.push({ field, alias: value });
      continue;
    }
    expectKit(Array.isArray(value) && value.length <= figmaKitLimits.bindings, "KIT_REFERENCE_UNRESOLVED", node.id, field);
    for (const [index, alias] of value.entries()) {
      if (alias === null || alias === undefined) continue;
      expectKit(kitAlias(alias), "KIT_REFERENCE_UNRESOLVED", node.id, field);
      if (!indexed.get(field)?.has(alias.id)) entries.push({ field: field + "." + index.toString(10), alias });
    }
  }
  // oxlint-disable-next-line unicorn/no-array-sort
  return entries.sort((left, right) => left.field < right.field ? -1 : left.field > right.field ? 1 : 0);
}

async function kitResolveVariable(
  node: SceneNode, field: string, alias: VariableAlias, state: KitWalk, modes: Map<string, string>,
): Promise<FigmaKitBinding & { kind: "local-variable" }> {
  const chain: FigmaKitMode[] = [];
  const visited = new Set<string>();
  let variableId = alias.id;
  let resolvedType: "FLOAT" | "COLOR" | undefined;
  let consumerReference: Variable | undefined;
  while (true) {
    expectKit(!visited.has(variableId), "KIT_ALIAS_CYCLE", node.id, field);
    expectKit(chain.length < figmaKitLimits.aliases, "KIT_LIMIT_EXCEEDED", node.id, field);
    visited.add(variableId);
    let next = state.variables.get(variableId);
    if (!next) {
      expectKit(state.variables.size < figmaKitLimits.variables, "KIT_LIMIT_EXCEEDED", node.id, field);
      next = kitRead(() => state.host.variables.getVariableByIdAsync(variableId), "KIT_REFERENCE_UNRESOLVED", node.id, field);
      state.variables.set(variableId, next);
    }
    const variable = await next;
    expectKit(variable, "KIT_REFERENCE_UNRESOLVED", node.id, field);
    expectKit(!variable.remote, "KIT_REMOTE_REFERENCE", node.id, field);
    kitId(variableId, node.id, field);
    consumerReference ??= variable;
    const { resolvedType: type, variableCollectionId: collectionId } = variable;
    expectKit((type === "FLOAT" || type === "COLOR") && (resolvedType === undefined || resolvedType === type),
      "KIT_REFERENCE_UNRESOLVED", node.id, field);
    resolvedType = type;
    kitId(collectionId, node.id, field);
    let lookup = state.collections.get(collectionId);
    if (!lookup) {
      lookup = kitRead(() => state.host.variables.getVariableCollectionByIdAsync(collectionId), "KIT_REFERENCE_UNRESOLVED", node.id, field);
      state.collections.set(collectionId, lookup);
    }
    const collection = await lookup;
    expectKit(collection, "KIT_REFERENCE_UNRESOLVED", node.id, field);
    expectKit(!collection.remote, "KIT_REMOTE_REFERENCE", node.id, field);
    const soleMode = collection.modes.length === 1 ? collection.modes[0]?.modeId : undefined;
    const modeId = state.request.modes.get(collectionId) ?? soleMode;
    expectKit(modeId, "KIT_MODE_REQUIRED", node.id, field);
    const originMode = node.resolvedVariableModes[collectionId] ?? soleMode;
    expectKit(originMode === modeId && collection.modes.some((entry) => entry.modeId === modeId),
      "KIT_MODE_MISMATCH", node.id, field);
    kitId(modeId, node.id, field);
    const reference = variableId + "/" + modeId;
    state.variableModes.add(reference);
    expectKit(state.variableModes.size <= figmaKitLimits.variables, "KIT_LIMIT_EXCEEDED", node.id, field);
    chain.push({ variableId, collectionId, modeId });
    modes.set(collectionId, modeId);
    const value = variable.valuesByMode[modeId];
    if (kitAlias(value)) {
      variableId = value.id;
      continue;
    }
    const observed = consumerReference.resolveForConsumer(node);
    expectKit(observed.resolvedType === type, "KIT_REFERENCE_UNRESOLVED", node.id, field);
    const binding = { kind: "local-variable", nodeId: node.id, field, chain } as const;
    if (type === "FLOAT") {
      expectKit(typeof value === "number" && Number.isFinite(value), "KIT_REFERENCE_UNRESOLVED", node.id, field);
      expectKit(observed.value === value, "KIT_MODE_MISMATCH", node.id, field);
      return { ...binding, type, value };
    }
    expectKit(value && typeof value === "object" && "r" in value &&
      observed.value && typeof observed.value === "object" && "r" in observed.value,
    "KIT_REFERENCE_UNRESOLVED", node.id, field);
    const color = kitColor(value, node.id, field);
    const effective = kitColor(observed.value, node.id, field);
    expectKit(color.r === effective.r && color.g === effective.g && color.b === effective.b &&
      (color.a ?? 1) === (effective.a ?? 1), "KIT_MODE_MISMATCH", node.id, field);
    return { ...binding, type, value: color };
  }
}

async function kitReferences(node: SceneNode, state: KitWalk): Promise<JsonObject> {
  const styleIds = new Map<string, string>();
  const variableValues = new Map<string, JsonObject | number>();
  const variableIds = new Map<string, string>();
  const modes = new Map<string, string>();
  const styles = [
    ["fillStyleId", "PAINT", "fillStyleId" in node ? node.fillStyleId : ""],
    ["strokeStyleId", "PAINT", "strokeStyleId" in node ? node.strokeStyleId : ""],
    ["effectStyleId", "EFFECT", "effectStyleId" in node ? node.effectStyleId : ""],
    ["textStyleId", "TEXT", node.type === "TEXT" ? node.textStyleId : ""],
  ] as const;
  for (const [field, styleKind, styleId] of styles) {
    if (styleId === "") continue;
    expectKit(typeof styleId === "string", "KIT_REFERENCE_UNRESOLVED", node.id, field);
    kitId(styleId, node.id, field);
    expectKit(state.bindings.length < figmaKitLimits.bindings, "KIT_LIMIT_EXCEEDED", node.id, field);
    let lookup = state.styles.get(styleId);
    if (!lookup) {
      expectKit(state.styles.size < figmaKitLimits.styles, "KIT_LIMIT_EXCEEDED", node.id, field);
      lookup = kitRead(() => state.host.getStyleByIdAsync(styleId), "KIT_REFERENCE_UNRESOLVED", node.id, field);
      state.styles.set(styleId, lookup);
    }
    const style = await lookup;
    expectKit(style?.type === styleKind, "KIT_REFERENCE_UNRESOLVED", node.id, field);
    expectKit(!style.remote, "KIT_REMOTE_REFERENCE", node.id, field);
    styleIds.set(field, styleId);
    state.bindings.push({ kind: "local-style", nodeId: node.id, field, styleId, styleKind, styleFactsNode: node.id });
  }
  for (const { field, alias } of kitAliases(node)) {
    expectKit(state.bindings.length < figmaKitLimits.bindings, "KIT_LIMIT_EXCEEDED", node.id, field);
    const binding = await kitResolveVariable(node, field, alias, state, modes);
    variableIds.set(field, alias.id);
    variableValues.set(field, typeof binding.value === "number" ? binding.value : { ...binding.value });
    state.bindings.push(binding);
  }
  return {
    ...(styleIds.size === 0 ? {} : { styleIds: Object.fromEntries(styleIds) }),
    ...(modes.size === 0 ? {} : {
      variableIds: Object.fromEntries(variableIds), variableModes: Object.fromEntries(modes),
      variableValues: Object.fromEntries(variableValues),
    }),
  };
}

function kitFrameFacts(node: FrameNode | ComponentNode | InstanceNode): JsonObject {
  const { layoutMode, layoutWrap, layoutSizingHorizontal, layoutSizingVertical, primaryAxisAlignItems, counterAxisAlignItems } = node;
  expectKit(layoutMode !== "GRID", "KIT_REFERENCE_UNRESOLVED", node.id, "layoutMode");
  return {
    layoutMode, layoutWrap, layoutSizingHorizontal, layoutSizingVertical, primaryAxisAlignItems, counterAxisAlignItems,
    clipsContent: node.clipsContent, itemReverseZIndex: node.itemReverseZIndex,
    itemSpacing: kitNumber(node.itemSpacing, node.id, "itemSpacing"),
    paddingTop: kitNumber(node.paddingTop, node.id, "paddingTop", 0),
    paddingRight: kitNumber(node.paddingRight, node.id, "paddingRight", 0),
    paddingBottom: kitNumber(node.paddingBottom, node.id, "paddingBottom", 0),
    paddingLeft: kitNumber(node.paddingLeft, node.id, "paddingLeft", 0),
  };
}

function kitTextFacts(node: TextNode, state: KitWalk, facts: JsonObject): string {
  const text = node.characters;
  expectKit(validString(text, state.textBytes) && text.length > 0, "KIT_LIMIT_EXCEEDED", node.id, "characters");
  state.textBytes -= utf8Length(text);
  expectKit(state.textBytes >= 0, "KIT_LIMIT_EXCEEDED", node.id, "characters");
  const { fontName, fontSize, letterSpacing, lineHeight } = node;
  expectKit(typeof fontName !== "symbol" && typeof fontSize === "number" && typeof letterSpacing !== "symbol" &&
    typeof lineHeight !== "symbol" && !node.hasMissingFont && node.hyperlink === null,
  "KIT_REFERENCE_UNRESOLVED", node.id, "typography");
  const axes = Object.entries(fontName.variationSettings ?? {});
  expectKit(axes.length <= 8 && axes.every(([axis]) => /^[A-Za-z0-9]{4}$/u.test(axis)),
    "KIT_REFERENCE_UNRESOLVED", node.id, "fontVariationSettings");
  facts["styledSegments"] = [{
    fontName: {
      family: kitLabel(fontName.family, node.id, "fontFamily"), style: kitLabel(fontName.style, node.id, "fontStyle"),
      ...(axes.length ? { variationSettings: Object.fromEntries(axes.map(([axis, value]) => [
        axis, kitNumber(value, node.id, "fontVariationSettings"),
      ])) } : {}),
    },
    fontSize: kitNumber(fontSize, node.id, "fontSize", 1, 512),
    letterSpacing: { unit: letterSpacing.unit, value: kitNumber(letterSpacing.value, node.id, "letterSpacing") },
    lineHeight: lineHeight.unit === "AUTO" ? { unit: "AUTO" } :
      { unit: lineHeight.unit, value: kitNumber(lineHeight.value, node.id, "lineHeight", 0) },
    fills: kitPaints(node.fills, node.id, "fills"),
  }];
  facts["textAlignHorizontal"] = node.textAlignHorizontal;
  facts["textAlignVertical"] = node.textAlignVertical;
  facts["textAutoResize"] = node.textAutoResize;
  facts["textCase"] = typeof node.textCase === "symbol" ? null : node.textCase;
  facts["textDecoration"] = typeof node.textDecoration === "symbol" ? null : node.textDecoration;
  facts["leadingTrim"] = typeof node.leadingTrim === "symbol" ? null : node.leadingTrim;
  return text;
}

function kitShapeFacts(node: SceneNode, facts: JsonObject): void {
  if ("fills" in node && node.type !== "TEXT") facts["fills"] = kitPaints(node.fills, node.id, "fills");
  if ("strokes" in node) {
    facts["strokes"] = kitPaints(node.strokes, node.id, "strokes");
    if (facts["strokes"].length) {
      const { strokeWeight } = node;
      if (typeof strokeWeight === "number") {
        facts["strokeWeight"] = kitNumber(strokeWeight, node.id, "strokeWeight", 0);
      } else {
        expectKit(
          typeof strokeWeight === "symbol" && "strokeTopWeight" in node && "strokeRightWeight" in node &&
          "strokeBottomWeight" in node && "strokeLeftWeight" in node,
          "KIT_REFERENCE_UNRESOLVED", node.id, "strokeWeight",
        );
        for (const field of ["strokeTopWeight", "strokeRightWeight", "strokeBottomWeight", "strokeLeftWeight"] as const) {
          facts[field] = kitNumber(node[field], node.id, field, 0);
        }
      }
      facts["strokeAlign"] = node.strokeAlign;
    }
  }
  if ("cornerRadius" in node) {
    if (typeof node.cornerRadius === "number") facts["cornerRadius"] = kitNumber(node.cornerRadius, node.id, "cornerRadius", 0);
    else if ("topLeftRadius" in node) {
      for (const field of ["topLeftRadius", "topRightRadius", "bottomLeftRadius", "bottomRightRadius"] as const) {
        facts[field] = kitNumber(node[field], node.id, field, 0);
      }
    }
  }
}

async function scopeKitNode(node: SceneNode, depth: number, instanceDepth: number, state: KitWalk): Promise<KitScopedNode> {
  const { id: nodeId } = node;
  const nextInstanceDepth = instanceDepth + Number(node.type === "INSTANCE");
  expectKit(depth <= figmaKitLimits.depth && nextInstanceDepth <= figmaKitLimits.instanceDepth &&
    state.nodes.size < figmaKitLimits.nodes, "KIT_LIMIT_EXCEEDED", nodeId, "children");
  kitId(nodeId, nodeId, "id");
  expectKit(!state.nodes.has(nodeId), "KIT_REFERENCE_UNRESOLVED", nodeId, "id");
  state.nodes.add(nodeId);

  const effects = kitEffects(node);
  const referenceFacts = await kitReferences(node, state);
  const children: KitScopedNode[] = [];
  if ("children" in node && !state.request.assets.includes(nodeId)) {
    const candidates = node.children;
    expectKit(candidates.length <= state.childEntries, "KIT_LIMIT_EXCEEDED", nodeId, "children");
    state.childEntries -= candidates.length;
    for (const child of candidates) {
      if (child.visible) children.push(await scopeKitNode(child, depth + 1, nextInstanceDepth, state));
    }
  }
  return { node, effects, referenceFacts, children };
}

async function kitNode(scoped: KitScopedNode, depth: number, state: KitWalk, variant?: FigmaKitVariant): Promise<JsonObject> {
  const { node, effects, referenceFacts } = scoped;
  const { id: nodeId } = node;
  const facts: JsonObject = {
    name: kitLabel(node.name, nodeId, "name"), width: kitNumber(node.width, nodeId, "width", 0),
    height: kitNumber(node.height, nodeId, "height", 0), effects,
  };
  if ("opacity" in node) facts["opacity"] = kitNumber(node.opacity, nodeId, "opacity", 0, 1);
  expectKit(!("isMask" in node && node.isMask), "KIT_REFERENCE_UNRESOLVED", nodeId, "isMask");
  expectKit(!("rotation" in node && node.rotation !== 0) &&
    (!("blendMode" in node) || node.blendMode === "NORMAL" || node.blendMode === "PASS_THROUGH"),
  "KIT_REFERENCE_UNRESOLVED", nodeId, "transform");
  if (depth > 1) {
    facts["x"] = kitNumber(node.x, nodeId, "x");
    facts["y"] = kitNumber(node.y, nodeId, "y");
    if ("layoutPositioning" in node) {
      facts["layoutPositioning"] = node.layoutPositioning;
      facts["layoutAlign"] = node.layoutAlign;
      facts["layoutGrow"] = kitNumber(node.layoutGrow, nodeId, "layoutGrow", 0);
      facts["layoutSizingHorizontal"] = node.layoutSizingHorizontal;
      facts["layoutSizingVertical"] = node.layoutSizingVertical;
    }
  }
  Object.assign(facts, referenceFacts);
  if (state.request.assets.includes(nodeId)) {
    expectKit("exportAsync" in node && !("children" in node) && node.type !== "TEXT" &&
      node.width > 0 && node.width <= figmaKitLimits.assetSide && node.height > 0 && node.height <= figmaKitLimits.assetSide,
      "KIT_REFERENCE_UNRESOLVED", nodeId, "asset");
    state.images.push({ node });
    return { id: nodeId, sourceRef: nodeId, kind: "image", children: [], facts: { ...facts, sourceKind: node.type } };
  }
  expectKit(node.type === "FRAME" || node.type === "COMPONENT" || node.type === "INSTANCE" ||
    node.type === "TEXT" || node.type === "RECTANGLE" || node.type === "GROUP", "KIT_REFERENCE_UNRESOLVED", nodeId, "kind");
  kitShapeFacts(node, facts);
  if (node.type === "FRAME" || node.type === "COMPONENT" || node.type === "INSTANCE") {
    Object.assign(facts, kitFrameFacts(node));
  }
  const text = node.type === "TEXT" ? kitTextFacts(node, state, facts) : undefined;
  if (node.type === "INSTANCE") {
    const master = await kitRead(() => node.getMainComponentAsync(), "KIT_REFERENCE_UNRESOLVED", nodeId, "localComponentId");
    expectKit(master, "KIT_REFERENCE_UNRESOLVED", nodeId, "localComponentId");
    expectKit(!master.remote, "KIT_REMOTE_REFERENCE", nodeId, "localComponentId");
    const localComponentId = kitId(master.id, nodeId, "localComponentId");
    state.instances.push({ nodeId, localComponentId, styleFactsNode: nodeId });
    facts["localComponentId"] = localComponentId;
  }
  if (variant) {
    facts["variantSetId"] = variant.setId;
    facts["variantProperties"] = Object.fromEntries(variant.axes.map(({ name, value }) => [name, value]));
  }
  const children: JsonObject[] = [];
  for (const child of scoped.children) children.push(await kitNode(child, depth + 1, state));
  return { id: nodeId, sourceRef: nodeId, kind: node.type.toLowerCase(), children, facts, ...(text === undefined ? {} : { text }) };
}

export async function projectKit(host: KitHost, request: KitRequest): Promise<KitProjection> {
  const page = host.currentPage;
  const root = page.selection[0];
  requireValue(page.selection.length === 1 && kitRoot(root) && kitVisibleOnPage(root, page), "KIT_SELECTION");
  kitId(page.id, root.id, "pageId");
  kitId(root.id, root.id, "rootId");
  const selected = await kitRoots(host, root, request);
  const state: KitWalk = {
    host, request, bindings: [], instances: [], images: [], nodes: new Set(), styles: new Map(), variables: new Map(),
    collections: new Map(), variableModes: new Set(), textBytes: limits.text,
    // Hidden entries consume scan work and do not consume the visible-node budget.
    childEntries: 4 * figmaKitLimits.nodes,
  };
  // Resolve the scoped references before projecting shape facts.
  const scoped: KitScopedNode[] = [];
  for (const node of selected.nodes) scoped.push(await scopeKitNode(node, 1, 0, state));

  const roots: JsonObject[] = [];
  for (const [index, node] of scoped.entries()) {
    roots.push(await kitNode(node, 1, state, selected.variants[index]));
  }
  expectKit(state.images.length === request.assets.length, "KIT_REFERENCE_UNRESOLVED", root.id, "assets");
  const sidecar = {
    schemaVersion: "aik.kit-capture.v1",
    source: { kind: "figma", rootId: root.id, pageId: page.id, rootKind: kitRootKinds[root.type] },
    enabledVariants: selected.variants,
    instances: state.instances,
    bindings: state.bindings,
    ...(root.type === "COMPONENT_SET" ? { setGeometry: kitSetGeometry(root, selected.nodes) } : {}),
  } satisfies Omit<FigmaKitCaptureV1, "assets">;
  const document = canonical({ roots, sidecar });
  expectKit(utf8Length(document) <= limits.metadata, "KIT_LIMIT_EXCEEDED", root.id, "document");
  return { pageId: page.id, rootId: root.id, document, images: state.images };
}
