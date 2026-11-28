import { validatedRasterType } from "./raster.ts";
import { CompilerError, KIT_RGB_HEX, isKitFillColorField, validateKitButtonState } from "./contracts.ts";
import type {
  DesignNode, JsonObject, JsonValue, KitAxis, KitCatalog, KitComponent, KitFacts, KitInventory, KitMode, KitOverlay,
  KitToken, Overlay, OverlayRule, Snapshot, UiDocument, UiNode,
} from "./contracts.ts";
import { ASSET_LIMIT, DEPTH_LIMIT, NODE_LIMIT, TOTAL_ASSET_LIMIT, canonicalJson, checkDistinctPaths, compareText, hash, isUiDocument } from "./json.ts";

function indexNodes(roots: readonly DesignNode[]): Map<string, DesignNode> {
  const indexed = new Map<string, DesignNode>();
  function visit(node: DesignNode, depth: number): void {
    if (depth > DEPTH_LIMIT || indexed.size >= NODE_LIMIT) {
      throw new CompilerError("INPUT_LIMIT_EXCEEDED", node.sourceRef);
    }
    if (indexed.has(node.id)) throw new CompilerError("INVALID_SNAPSHOT", node.sourceRef);
    indexed.set(node.id, node);
    for (const child of node.children) visit(child, depth + 1);
  }
  for (const root of roots) visit(root, 1);
  return indexed;
}

export function validateSnapshot(snapshot: Snapshot): void {
  checkDistinctPaths(snapshot.assets.map(({ path }) => path), "INVALID_SNAPSHOT");
  const assets = new Set(snapshot.assets.map(({ path }) => path));
  for (const node of indexNodes(snapshot.roots).values()) {
    if (node.asset !== undefined && !assets.has(node.asset)) {
      throw new CompilerError("MISSING_DEPENDENCY", node.sourceRef);
    }
  }
}

function mapIntent(roots: readonly DesignNode[], overlay: Overlay): Map<string, JsonObject> {
  const nodes = indexNodes(roots);
  const groups = new Map<string, Map<string, OverlayRule[]>>();
  const ids = new Set<string>();
  for (const rule of overlay.rules.toSorted((a, b) => compareText(a.id, b.id))) {
    const node = nodes.get(rule.nodeId);
    if (!node || ids.has(rule.id)) throw new CompilerError("INVALID_OVERLAY", node?.sourceRef ?? rule.nodeId);
    ids.add(rule.id);
    const properties = groups.get(node.id) ?? new Map<string, OverlayRule[]>();
    groups.set(node.id, properties);
    const rules = properties.get(rule.property) ?? [];
    properties.set(rule.property, rules);
    rules.push(rule);
  }
  const resolved = new Map<string, JsonObject>();
  for (const [id, node] of nodes) {
    const intent: JsonObject = {};
    const properties = groups.get(id);
    if (properties) {
      for (const key of [...properties.keys()].toSorted(compareText)) {
        const rules = properties.get(key) ?? [];
        const top = rules.reduce<OverlayRule | undefined>(
          (best, rule) => !best || rule.precedence > best.precedence ? rule : best, undefined);
        if (!top) continue;
        const value = canonicalJson(top.value);
        if (rules.some((rule) => rule.precedence === top.precedence && canonicalJson(rule.value) !== value)) {
          throw new CompilerError("CONFLICTING_INTENT", node.sourceRef);
        }
        Object.defineProperty(intent, key, { value: top.value, enumerable: true });
      }
    }
    resolved.set(id, intent);
  }
  return resolved;
}

function orderedChildren(node: DesignNode, order: JsonValue | undefined): readonly DesignNode[] {
  if (order === undefined) return node.children;
  if (!Array.isArray(order) || order.length !== node.children.length) {
    throw new CompilerError("INVALID_OVERLAY", node.sourceRef);
  }
  const remaining = new Map(node.children.map((child) => [child.id, child]));
  return order.map((id) => {
    if (typeof id !== "string") throw new CompilerError("INVALID_OVERLAY", node.sourceRef);
    const next = remaining.get(id);
    if (!next) throw new CompilerError("INVALID_OVERLAY", node.sourceRef);
    remaining.delete(id);
    return next;
  });
}

export function buildDocument(snapshot: Snapshot, roots: readonly DesignNode[], overlay: Overlay): UiDocument {
  if (overlay.sourceClosureSha256 !== undefined && overlay.sourceClosureSha256 !== snapshot.source.closureSha256) {
    throw new CompilerError("INVALID_OVERLAY");
  }
  const intent = mapIntent(roots, overlay);
  function buildNode(node: DesignNode): UiNode {
    const rules = intent.get(node.id) ?? {};
    return {
      ...node,
      intent: rules,
      children: orderedChildren(node, rules["reading-order"]).map(buildNode),
    };
  }
  const document: UiDocument = {
    schemaVersion: "aik.ui-document.v1",
    roots: roots.map(buildNode),
    assets: snapshot.assets.toSorted((a, b) => compareText(a.path, b.path)),
  };
  if (!isUiDocument(document)) throw new CompilerError("INVALID_UI_DOCUMENT");
  return document;
}

function byKey<T>(list: readonly T[], keyOf: (entry: T) => string, sourceRef: string, code = "KIT_DUPLICATE_KEY"): Map<string, T> {
  const indexed = new Map<string, T>();
  for (const entry of list) {
    const key = keyOf(entry);
    if (indexed.has(key)) throw new CompilerError(code, sourceRef);
    indexed.set(key, entry);
  }
  return indexed;
}

function axisValues(axes: readonly KitAxis[], sourceRef: string): string {
  return canonicalJson([...byKey(axes, ({ name }) => name, sourceRef)].toSorted(([a], [b]) => compareText(a, b)));
}

function describeCatalog(catalog: KitCatalog, sourceRef: string): Map<string, KitCatalog["components"][number]> {
  const definitions = byKey(catalog.components, ({ key }) => key, sourceRef);
  for (const definition of definitions.values()) {
    const props = byKey(definition.props, ({ key }) => key, sourceRef);
    const disabled = props.get("disabled");
    if (definition.role === "button" && disabled && disabled.type !== "boolean") {
      throw new CompilerError("KIT_INVALID_PROP", sourceRef);
    }
    if (definition.role === "text" && definition.accessibleNameStrategy !== "source-text") {
      throw new CompilerError("KIT_INVALID_SEMANTICS", sourceRef);
    }
    byKey(definition.events, ({ id }) => id, sourceRef);
    byKey(definition.states, (state) => state, sourceRef);
    byKey(definition.slots, (slot) => slot, sourceRef);
  }
  return definitions;
}

function containsNode(root: DesignNode, id: string): boolean {
  return root.id === id || root.children.some((child) => containsNode(child, id));
}

function componentName(
  node: DesignNode, binding: KitOverlay["bindings"][number], strategy: KitCatalog["components"][number]["accessibleNameStrategy"],
  nodes: ReadonlyMap<string, DesignNode>,
): string {
  const input = binding.accessibleName;
  if (input.kind !== strategy) throw new CompilerError("KIT_NAME_REQUIRED", node.sourceRef);
  const label = input.kind === "declared-label" ? input.value
    : containsNode(node, input.nodeId) ? nodes.get(input.nodeId)?.text : undefined;
  if (!label?.trim()) throw new CompilerError("KIT_NAME_REQUIRED", node.sourceRef);
  return label.trim();
}

function buildKitComponents(
  roots: readonly DesignNode[], nodes: ReadonlyMap<string, DesignNode>, facts: KitFacts, catalog: KitCatalog, overlay: KitOverlay,
): KitComponent[] {
  const definitions = describeCatalog(catalog, facts.rootId);
  const bindings = byKey(overlay.bindings, ({ sourceNodeId }) => sourceNodeId, facts.rootId);
  const variants = byKey(facts.variants, ({ nodeId }) => nodeId, facts.rootId);
  for (const node of roots) {
    if (!bindings.has(node.id)) throw new CompilerError("KIT_MAPPING_REQUIRED", node.sourceRef);
  }
  for (const input of [...overlay.eventBindings, ...overlay.propBindings, ...overlay.slotBindings]) {
    if (!bindings.has(input.sourceNodeId)) throw new CompilerError("KIT_MAPPING_REQUIRED", input.sourceNodeId);
  }
  const usedSlotNodes = new Set<string>();
  const components: KitComponent[] = [];
  // The source index has tree order independent of the order in an overlay.
  for (const node of nodes.values()) {
    const mapping = bindings.get(node.id);
    if (!mapping) continue;
    const { key, state, axes } = mapping;
    const definition = definitions.get(key);
    if (!definition?.states.includes(state)) throw new CompilerError("KIT_INVALID_STATE", node.sourceRef);
    if (axisValues(axes, node.sourceRef) !== axisValues(variants.get(node.id)?.axes ?? [], node.sourceRef)) {
      throw new CompilerError("KIT_INVALID_VARIANT", node.sourceRef);
    }
    if (definition.role === "text" &&
        (mapping.accessibleName.kind !== "source-text" || mapping.accessibleName.nodeId !== node.id || !node.text?.trim())) {
      throw new CompilerError("KIT_INVALID_SEMANTICS", node.sourceRef);
    }
    const name = componentName(node, mapping, definition.accessibleNameStrategy, nodes);
    const props = byKey(overlay.propBindings.filter(({ sourceNodeId }) => sourceNodeId === node.id),
      ({ propKey }) => propKey, node.sourceRef);
    for (const [propKey, { value }] of props) {
      if (typeof value !== definition.props.find((item) => item.key === propKey)?.type ||
          (typeof value === "number" && !Number.isFinite(value))) throw new CompilerError("KIT_INVALID_PROP", node.sourceRef);
    }
    if (definition.props.some((prop) => prop.required && !props.has(prop.key))) {
      throw new CompilerError("KIT_PROP_REQUIRED", node.sourceRef);
    }
    if (definition.role === "button") {
      validateKitButtonState(state, props.get("disabled")?.value, node.sourceRef);
    }
    const events = byKey(overlay.eventBindings.filter(({ sourceNodeId }) => sourceNodeId === node.id),
      ({ eventId }) => eventId, node.sourceRef);
    if (events.size !== definition.events.length) throw new CompilerError("KIT_EVENT_REQUIRED", node.sourceRef);
    const actions = definition.events.map(({ id, trigger }) => {
      const binding = events.get(id);
      if (!binding) throw new CompilerError("KIT_EVENT_REQUIRED", node.sourceRef);
      return { ...binding, trigger };
    });
    const slots = byKey(overlay.slotBindings.filter(({ sourceNodeId }) => sourceNodeId === node.id),
      ({ slot }) => slot, node.sourceRef);
    if (slots.size !== definition.slots.length || definition.slots.some((slot) => !slots.has(slot))) {
      throw new CompilerError("KIT_SLOT_REQUIRED", node.sourceRef);
    }
    for (const { contentNodeId } of slots.values()) {
      if (contentNodeId === node.id || usedSlotNodes.has(contentNodeId) || !containsNode(node, contentNodeId)) {
        throw new CompilerError("KIT_INVALID_SLOT", node.sourceRef);
      }
      usedSlotNodes.add(contentNodeId);
    }
    components.push({
      nodeId: node.id, key, state, role: definition.role, name, axes: axes.toSorted((a, b) => compareText(a.name, b.name)),
      props: [...props.values()].toSorted((a, b) => compareText(a.propKey, b.propKey)),
      events: actions.toSorted((a, b) => compareText(a.eventId, b.eventId)),
      slots: [...slots.values()].toSorted((a, b) => compareText(a.slot, b.slot)),
    });
    bindings.delete(node.id);
  }
  if (bindings.size !== 0) throw new CompilerError("KIT_MAPPING_REQUIRED", bindings.keys().next().value ?? facts.rootId);
  return components;
}

function occurrenceKey({ nodeId, field }: { nodeId: string; field: string }): string {
  return nodeId + "/" + field;
}

function buildKitTokens(facts: KitFacts, catalog: KitCatalog, overlay: KitOverlay): KitToken[] {
  const supported = byKey(catalog.tokens, ({ key }) => key, facts.rootId);
  const observed = byKey(facts.variables, occurrenceKey, facts.rootId, "KIT_TOKEN_CONFLICT");
  const tokens = new Map<string, KitToken>();
  for (const [occurrence, binding] of byKey(overlay.tokenBindings, occurrenceKey, facts.rootId, "KIT_TOKEN_CONFLICT")) {
    const capture = observed.get(occurrence);
    const origin = capture?.chain[0];
    const definition = supported.get(binding.tokenKey);
    if (!capture || !origin || origin.variableId !== binding.variableId ||
        origin.collectionId !== binding.collectionId || !definition) {
      throw new CompilerError("KIT_TOKEN_UNRESOLVED", binding.nodeId);
    }
    if (origin.modeId !== binding.modeId) throw new CompilerError("KIT_MODE_MISMATCH", binding.nodeId);
    const mode: KitMode = { variableId: origin.variableId, collectionId: origin.collectionId, modeId: origin.modeId };
    const token: KitToken = capture.type === "FLOAT"
      ? { key: definition.key, type: "dimension", value: capture.value, mode }
      : { key: definition.key, type: "color", value: capture.value, mode };
    if (token.type !== definition.type) throw new CompilerError("KIT_TOKEN_TYPE_MISMATCH", binding.nodeId);
    const previous = tokens.get(token.key);
    if (previous && canonicalJson(previous) !== canonicalJson(token)) {
      throw new CompilerError("KIT_TOKEN_CONFLICT", binding.nodeId);
    }
    tokens.set(token.key, token);
  }
  return [...tokens.values()].toSorted((a, b) => compareText(a.key, b.key));
}

function paintRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function capturedTextForeground(node: DesignNode): string {
  const segments = node.facts?.["styledSegments"];
  const segment: unknown = Array.isArray(segments) && segments.length === 1 ? segments[0] : undefined;
  const opacity = node.facts?.["opacity"];
  if (node.kind !== "text" || node.text === undefined || node.asset !== undefined ||
      (opacity !== undefined && opacity !== 1) || !paintRecord(segment)) {
    throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
  }
  const fills = segment["fills"] === undefined ? node.facts?.["fills"] : segment["fills"];
  if (!Array.isArray(fills)) throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
  const records = fills.filter(paintRecord);
  if (records.length !== fills.length || records.some(({ visible }) => visible !== undefined && typeof visible !== "boolean")) {
    throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
  }
  const visible = records.filter((paint) => paint["visible"] !== false);
  const paint = visible.length === 1 ? visible[0] : undefined;
  if (!paint || paint["type"] !== "SOLID" || (paint["opacity"] !== undefined && paint["opacity"] !== 1) ||
      (paint["blendMode"] !== undefined && paint["blendMode"] !== "NORMAL")) {
    throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
  }
  const color = paint["color"];
  if (!paintRecord(color) || (color["a"] !== undefined && color["a"] !== 1)) {
    throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
  }
  return "#" + [color["r"], color["g"], color["b"]].map((value) => {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw new CompilerError("KIT_UNSUPPORTED_FOREGROUND", node.sourceRef);
    }
    return Math.round(value * 255).toString(16).padStart(2, "0");
  }).join("");
}

function kitForegroundRules(nodes: ReadonlyMap<string, DesignNode>, overlay: KitOverlay): OverlayRule[] {
  const entries = overlay.textForegroundOverrides ?? [];
  const tokenNodes = new Set(overlay.tokenBindings
    .filter(({ field }) => isKitFillColorField(field)).map(({ nodeId }) => nodeId));
  const seen = new Set<string>();
  return entries.map(({ sourceNodeId, capturedRgbHex, approvedRgbHex }) => {
    const node = nodes.get(sourceNodeId);
    if (!node || seen.has(sourceNodeId) || !KIT_RGB_HEX.test(capturedRgbHex) || !KIT_RGB_HEX.test(approvedRgbHex)) {
      throw new CompilerError("KIT_INVALID_OVERLAY", node?.sourceRef ?? sourceNodeId);
    }
    seen.add(sourceNodeId);
    if (tokenNodes.has(sourceNodeId)) throw new CompilerError("KIT_TOKEN_CONFLICT", node.sourceRef);
    if (capturedTextForeground(node) !== capturedRgbHex.toLowerCase()) {
      throw new CompilerError("KIT_FOREGROUND_MISMATCH", node.sourceRef);
    }
    return { id: "kit-foreground-" + sourceNodeId, nodeId: sourceNodeId,
      property: "kit-text-foreground", precedence: 0, value: approvedRgbHex.toLowerCase() };
  });
}

export function buildKitDocument(
  snapshot: Snapshot, roots: readonly DesignNode[], facts: KitFacts, catalog: KitCatalog, overlay: KitOverlay,
): { document: UiDocument; inventory: KitInventory } {
  const nodes = indexNodes(roots);
  const inventory: KitInventory = {
    schemaVersion: "aik.kit-inventory.v1",
    sourceRootId: facts.rootId,
    components: buildKitComponents(roots, nodes, facts, catalog, overlay),
    tokens: buildKitTokens(facts, catalog, overlay),
    tokenBindings: overlay.tokenBindings.toSorted((a, b) => compareText(occurrenceKey(a), occurrenceKey(b))),
  };
  const document = buildDocument(snapshot, roots, { schemaVersion: "aik.overlay.v1", rules: kitForegroundRules(nodes, overlay) });
  return { document, inventory };
}

export function validateAssets(snapshot: Snapshot, data: ReadonlyMap<string, Uint8Array>): void {
  const references = new Map<string, string>();
  for (const node of indexNodes(snapshot.roots).values()) {
    if (node.asset !== undefined && !references.has(node.asset)) references.set(node.asset, node.sourceRef);
  }
  let total = 0;
  for (const asset of snapshot.assets) {
    const sourceRef = references.get(asset.path) ?? null;
    const bytes = data.get(asset.path);
    if (!bytes) throw new CompilerError("MISSING_DEPENDENCY", sourceRef);
    total += bytes.byteLength;
    if (bytes.byteLength > ASSET_LIMIT || total > TOTAL_ASSET_LIMIT) {
      throw new CompilerError("INPUT_LIMIT_EXCEEDED", sourceRef);
    }
    if (hash(bytes) !== asset.sha256) throw new CompilerError("INPUT_DIGEST_MISMATCH", sourceRef);
    if (validatedRasterType(bytes) !== asset.mediaType) throw new CompilerError("ASSET_TYPE_MISMATCH", sourceRef);
  }
}
