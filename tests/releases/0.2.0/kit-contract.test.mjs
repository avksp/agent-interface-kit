import assert from "node:assert/strict";
import { test } from "node:test";
import { CompilerError, jsonBytes } from "@aik/compile-core";
import { createKitLock, readVersionedLock } from "../../../packages/compile-core/src/build.ts";
import { buildKitDocument } from "../../../packages/compile-core/src/document.ts";
import { isKitApproval, isKitCatalog, isKitOverlay } from "../../../packages/compile-core/src/json.ts";
import { layout, tokenName } from "../../../packages/target-html/src/styles.ts";
import { htmlTarget } from "../../../packages/target-html/src/index.ts";

/** @returns {import("@aik/compile-core").Snapshot} */
function snapshot() {
  return {
    schemaVersion: "aik.snapshot.v1", source: { adapter: "figma", version: "0.1.0" }, assets: [],
    roots: [
      { id: "1:1", sourceRef: "1:1", kind: "component", children: [
        { id: "1:2", sourceRef: "1:2", kind: "text", text: "Continue", children: [] },
      ] },
    ],
  };
}

/** @returns {import("@aik/compile-core").KitCatalog} */
function catalog() {
  return {
    schemaVersion: "aik.ui-kit.v1",
    tokens: [{ key: "radius.control", type: "dimension" }],
    components: [{
      key: "button.primary", role: "button", accessibleNameStrategy: "source-text",
      states: ["default", "disabled"], slots: [],
      props: [{ key: "busy", type: "boolean", required: true }],
      events: [{ id: "confirm", trigger: "activate" }, { id: "cancel", trigger: "dismiss" }],
    }],
  };
}

/** @returns {import("@aik/compile-core").KitOverlay} */
function overlay() {
  return {
    schemaVersion: "aik.kit-overlay.v1",
    bindings: [{ sourceNodeId: "1:1", key: "button.primary", state: "default", axes: [{ name: "State", value: "On" }],
      accessibleName: { kind: "source-text", nodeId: "1:2" } }],
    propBindings: [{ sourceNodeId: "1:1", propKey: "busy", value: false }],
    eventBindings: [
      { sourceNodeId: "1:1", eventId: "confirm", actionId: "example.continue" },
      { sourceNodeId: "1:1", eventId: "cancel", actionId: "example.close" },
    ],
    slotBindings: [],
    tokenBindings: [{ nodeId: "1:1", field: "cornerRadius", tokenKey: "radius.control",
      variableId: "VariableID:1:2", collectionId: "1:1", modeId: "1:2" }],
  };
}

/** @returns {import("@aik/compile-core").KitFacts} */
function sourceFacts() {
  return { rootId: "1:0", variants: [{ nodeId: "1:1", axes: [{ name: "State", value: "On" }] }],
    variables: [{ nodeId: "1:1", field: "cornerRadius", type: "FLOAT", value: 8,
      chain: [{ variableId: "VariableID:1:2", collectionId: "1:1", modeId: "1:2" }] }] };
}

/** @param {import("@aik/compile-core").KitOverlay} input */
function bind(input) {
  const source = snapshot();
  return buildKitDocument(source, source.roots, sourceFacts(), catalog(), input);
}

void test("kit contracts keep Figma axes, named semantics, tokens and event intent", () => {
  const input = overlay();
  assert.equal(isKitCatalog(catalog()), true);
  assert.equal(isKitOverlay(input), true);
  const { document, inventory } = bind(input);
  assert.equal(document.roots[0]?.children[0]?.text, "Continue");
  assert.equal(inventory.components[0]?.name, "Continue");
  assert.deepEqual(inventory.components[0]?.events.map(({ eventId, trigger, actionId }) => [eventId, trigger, actionId]), [
    ["cancel", "dismiss", "example.close"], ["confirm", "activate", "example.continue"],
  ]);
  assert.equal(inventory.tokens[0]?.type, "dimension");
  assert.equal(inventory.tokens[0]?.value, 8);
  assert.equal(inventory.tokens[0]?.mode.modeId, "1:2");
  assert.equal(inventory.tokenBindings[0]?.field, "cornerRadius");
});

void test("distinct source occurrences can reuse one catalog key and state with different axes", () => {
  const source = snapshot();
  const more = { id: "2:1", sourceRef: "2:1", kind: "component", children: [
    { id: "2:2", sourceRef: "2:2", kind: "text", text: "Continue later", children: [] },
  ] };
  const facts = sourceFacts();
  const axes = [{ name: "Size", value: "Large" }];
  const overlayInput = overlay();
  const first = overlayInput.bindings[0];
  assert.ok(first);
  /** @type {import("@aik/compile-core").KitOverlay} */
  const mapped = { ...overlayInput,
    bindings: [...overlayInput.bindings, { ...first, sourceNodeId: more.id, axes, accessibleName: { kind: "source-text", nodeId: "2:2" } }],
    propBindings: [...overlayInput.propBindings, ...overlayInput.propBindings.map((prop) => ({ ...prop, sourceNodeId: more.id }))],
    eventBindings: [...overlayInput.eventBindings, ...overlayInput.eventBindings.map((event) =>
      ({ ...event, sourceNodeId: more.id, actionId: "later." + event.eventId }))],
  };
  const result = buildKitDocument(source, [...source.roots, more],
    { ...facts, variants: [...facts.variants, { nodeId: more.id, axes }] }, catalog(), mapped);
  assert.deepEqual(result.inventory.components.map((item) => [item.key, item.state, item.name]), [
    ["button.primary", "default", "Continue"], ["button.primary", "default", "Continue later"],
  ]);
  assert.equal(result.inventory.components[1]?.events[1]?.actionId, "later.confirm");
  assert.throws(() => buildKitDocument(source, source.roots, facts, catalog(),
    { ...overlayInput, bindings: [...overlayInput.bindings, first] }), /KIT_DUPLICATE_KEY/u);
});

void test("CSS token names cannot alias and a specific corner can override the aggregate token", () => {
  const node = { id: "1:1", sourceRef: "1:1", kind: "component", children: [], intent: {},
    facts: { width: 100, height: 24, cornerRadius: 8, topLeftRadius: 3 } };
  const radius = /** @type {import("@aik/compile-core").KitToken} */ ({
    key: "radius.control", type: "dimension", value: 8, mode: { variableId: "a", collectionId: "b", modeId: "c" },
  });
  assert.notEqual(tokenName("radius.control"), tokenName("radius-control"));
  assert.notEqual(tokenName("size..gap"), tokenName("size--gap"));
  const css = layout(node, ".example", true, false, new Map([["cornerRadius", radius]])).join("");
  assert.match(css, /border-radius:var\(--aik-radius-control\);border-top-left-radius:3px/u);
  const width = { ...radius, type: /** @type {const} */ ("dimension"), key: "size.control", value: 120 };
  assert.match(layout(node, ".example", true, false).join(""), /width:min\(100px,100%\)/u);
  assert.match(layout(node, ".example", true, false, new Map()).join(""), /width:100px;max-width:100%/u);
  assert.match(layout(node, ".example", true, false, new Map([["width", width]])).join(""),
    /width:var\(--aik-size-control\);max-width:100%/u);
});

void test("kit foreground changes require the captured single opaque text paint and retain its facts", () => {
  const source = snapshot();
  const root = source.roots[0];
  const label = root?.children[0];
  const renderer = htmlTarget.kit;
  assert.ok(root && label && renderer);
  const segment = { fontName: { family: "sans-serif" }, fontSize: 16, fills: [{
    type: "SOLID", color: { r: 1, g: 1, b: 1 },
  }] };
  const text = { ...label, facts: { styledSegments: [segment] } };
  const roots = [{ ...root, children: [text] }];
  const input = overlay();
  const approved = { sourceNodeId: label.id, capturedRgbHex: "#FFFFFF", approvedRgbHex: "#595959" };
  const result = buildKitDocument(source, roots, sourceFacts(), catalog(), { ...input, textForegroundOverrides: [approved] });
  const normalized = result.document.roots[0]?.children[0];
  assert.deepEqual(normalized?.facts, text.facts);
  assert.equal(normalized?.intent["kit-text-foreground"], "#595959");
  const files = renderer.render(result.document, result.inventory, new Map()).files;
  const css = new TextDecoder().decode(files.find(({ path }) => path === "styles.css")?.bytes);
  assert.match(css, /color:rgb\(255 255 255 \/ 1\);[^}]*color:#595959/u);
  assert.equal(isKitOverlay({ ...input, textForegroundOverrides: [approved] }), true);
  assert.equal(isKitOverlay({ ...input, textForegroundOverrides: [{ ...approved, approvedRgbHex: "#000;}" }] }), false);
  assert.equal(isKitOverlay({ ...input, textForegroundOverrides: [{ ...approved, approvedRgbHex: "#595959\n" }] }), false);

  for (const [entries, code] of /** @type {const} */ ([
    [[approved, { ...approved, approvedRgbHex: "#333333" }], "KIT_INVALID_OVERLAY"],
    [[{ ...approved, sourceNodeId: "unknown" }], "KIT_INVALID_OVERLAY"],
    [[{ ...approved, sourceNodeId: root.id }], "KIT_UNSUPPORTED_FOREGROUND"],
    [[{ ...approved, capturedRgbHex: "#000000" }], "KIT_FOREGROUND_MISMATCH"],
  ])) {
    assert.throws(() => buildKitDocument(source, roots, sourceFacts(), catalog(), { ...input, textForegroundOverrides: entries }),
      (error) => error instanceof CompilerError && error.diagnostic.code === code && error.diagnostic.sourceRef !== null);
  }
  const translucent = { ...text, facts: { styledSegments: [{ ...segment,
    fills: [{ ...segment.fills[0], opacity: 0.5 }] }] } };
  assert.throws(() => buildKitDocument(source, [{ ...root, children: [translucent] }], sourceFacts(), catalog(),
    { ...input, textForegroundOverrides: [approved] }), /KIT_UNSUPPORTED_FOREGROUND/u);
  const paint = segment.fills[0];
  assert.ok(paint);
  const malformedPaints = [
    { ...paint, visible: "true" }, { ...paint, opacity: null }, { ...paint, color: { ...paint.color, a: null } },
    { ...paint, visible: null }, { ...paint, blendMode: null },
  ];
  for (const fill of malformedPaints) {
    const malformed = { ...text, facts: { styledSegments: [{ ...segment, fills: [fill] }] } };
    assert.throws(() => buildKitDocument(source, [{ ...root, children: [malformed] }], sourceFacts(), catalog(),
      { ...input, textForegroundOverrides: [approved] }),
    (error) => error instanceof CompilerError && error.diagnostic.code === "KIT_UNSUPPORTED_FOREGROUND" &&
      error.diagnostic.sourceRef === label.sourceRef);
  }
  const colorToken = { key: "text.foreground", type: /** @type {const} */ ("color") };
  const facts = sourceFacts();
  assert.throws(() => buildKitDocument(source, roots, { ...facts, variables: [...facts.variables, {
    nodeId: text.id, field: "fills.0.color", type: "COLOR", value: { r: 1, g: 1, b: 1 },
    chain: [{ variableId: "VariableID:1:3", collectionId: "1:1", modeId: "1:2" }],
  }] }, { ...catalog(), tokens: [...catalog().tokens, colorToken] }, {
    ...input, textForegroundOverrides: [approved], tokenBindings: [...input.tokenBindings, {
      nodeId: text.id, field: "fills.0.color", tokenKey: colorToken.key, variableId: "VariableID:1:3", collectionId: "1:1", modeId: "1:2",
    }],
  }), /KIT_TOKEN_CONFLICT/u);
});

void test("a text component must name its own rendered text", () => {
  const source = snapshot();
  const input = overlay();
  const first = input.bindings[0];
  const component = catalog().components[0];
  assert.ok(first && component);
  assert.throws(() => buildKitDocument(source, source.roots, sourceFacts(), {
    ...catalog(), components: [{ ...component, role: "text", accessibleNameStrategy: "declared-label", events: [] }],
  }, {
    ...input, eventBindings: [],
    bindings: [{ ...first, accessibleName: { kind: "declared-label", value: "Invisible replacement" } }],
  }), /KIT_INVALID_SEMANTICS/u);
});

void test("all definitions are valid even when unused by the current capture", () => {
  const source = snapshot();
  const kit = catalog();
  const first = kit.components[0];
  assert.ok(first);
  assert.throws(() => buildKitDocument(source, source.roots, sourceFacts(), { ...kit,
    components: [...kit.components, { ...first, key: "button.unused",
      props: [{ key: "disabled", type: "string", required: false }] }],
  }, overlay()), /KIT_INVALID_PROP/u);
  assert.throws(() => buildKitDocument(source, source.roots, sourceFacts(), { ...kit,
    components: [...kit.components, { ...first, key: "text.unused", role: "text",
      accessibleNameStrategy: "declared-label", events: [] }],
  }, overlay()), /KIT_INVALID_SEMANTICS/u);
});

void test("kit targets isolate token and element styles by fragment and validate direct button state", () => {
  const { document, inventory } = bind(overlay());
  const renderer = htmlTarget.kit;
  assert.ok(renderer);
  const original = renderer.render(document, inventory, new Map());
  const changed = renderer.render(document, { ...inventory, tokens: inventory.tokens.map((token) =>
    token.type === "dimension" ? { ...token, value: 12 } : token) }, new Map());
  const decode = new TextDecoder();
  const htmlA = decode.decode(original.files.find(({ path }) => path === "index.html")?.bytes);
  const htmlB = decode.decode(changed.files.find(({ path }) => path === "index.html")?.bytes);
  const first = /aik-kit--fragment-[a-f0-9]{64}/u.exec(htmlA)?.[0];
  const second = /aik-kit--fragment-[a-f0-9]{64}/u.exec(htmlB)?.[0];
  assert.ok(first && second && first !== second);
  const member = first.replace("aik-kit--fragment-", "aik-kit__node--");
  assert.ok(htmlA.includes('<main><div class="aik-kit ' + first + '">'));
  assert.ok(htmlA.includes("page-1 " + member));
  const cssA = decode.decode(original.files.find(({ path }) => path === "styles.css")?.bytes);
  const cssB = decode.decode(changed.files.find(({ path }) => path === "styles.css")?.bytes);
  assert.ok(cssA.includes("." + first + "{--aik-radius-control:8px}"));
  assert.ok(cssB.includes("." + second + "{--aik-radius-control:12px}"));
  assert.ok(cssA.includes("." + first + " ." + member + ".page-1"));
  assert.ok(cssA.includes("." + first + " :where(." + member + ".aik-kit__button)"));
  assert.doesNotMatch(cssA + cssB, /:root|\n\.page-1\{/u);
  const invalid = inventory.components.map((component) => ({ ...component, state: "disabled",
    props: [{ sourceNodeId: component.nodeId, propKey: "disabled", value: false }] }));
  assert.throws(() => renderer.render(document, { ...inventory, components: invalid }, new Map()), /KIT_INVALID_STATE/u);
  for (const values of [[true, false], [false, true]]) {
    const duplicate = invalid.map((component) => ({ ...component,
      props: values.map((value) => ({ sourceNodeId: component.nodeId, propKey: "disabled", value })) }));
    assert.throws(() => renderer.render(document, { ...inventory, components: duplicate }, new Map()), /KIT_DUPLICATE_KEY/u);
  }
});

void test("kit input schemas reject unknown token types, shape drift and missing button activation", () => {
  const valid = catalog();
  assert.equal(isKitCatalog({ ...valid, tokens: [{ key: "radius.control", type: "url" }] }), false);
  const first = valid.components[0];
  assert.equal(isKitCatalog({ ...valid, components: [{ ...first, events: [] }] }), false);
  assert.equal(isKitOverlay({ ...overlay(), deleteFiles: true }), false);
  assert.equal(isKitApproval({ schemaVersion: "aik.kit-approval.v1", catalogSchema: "aik.ui-kit.v1" }), false);
});

void test("kit mapping refuses invalid states, incomplete semantics, foreign modes and duplicate occurrences", () => {
  const input = overlay();
  const state = input.bindings.map((item) => ({ ...item, state: "unmapped" }));
  const axes = input.bindings.map((item) => ({ ...item, axes: [{ name: "State", value: "Other" }] }));
  const name = input.bindings.map((item) => ({ ...item, accessibleName: /** @type {const} */ ({ kind: "source-text", nodeId: "1:3" }) }));
  const mode = input.tokenBindings.map((item) => ({ ...item, modeId: "2:1" }));
  /** @type {Array<[Partial<import("@aik/compile-core").KitOverlay>,string]>} */
  const cases = [
    [{ bindings: state }, "KIT_INVALID_STATE"], [{ bindings: axes }, "KIT_INVALID_VARIANT"],
    [{ bindings: name }, "KIT_NAME_REQUIRED"], [{ propBindings: [] }, "KIT_PROP_REQUIRED"],
    [{ eventBindings: [] }, "KIT_EVENT_REQUIRED"], [{ tokenBindings: mode }, "KIT_MODE_MISMATCH"],
    [{ tokenBindings: [...input.tokenBindings, ...input.tokenBindings] }, "KIT_TOKEN_CONFLICT"],
  ];
  for (const [patch, code] of cases) {
    assert.throws(() => bind({ ...input, ...patch }),
      (error) => error instanceof CompilerError && error.diagnostic.code === code && error.diagnostic.sourceRef !== null);
  }
});

void test("a v2 lock binds the exact kit contract and refuses path collisions", () => {
  const sha256 = "0".repeat(64);
  const inputs = {
    snapshot: { path: "snapshot.json", sha256 }, sidecar: { path: "kit-capture.json", sha256 },
    overlay: { path: "overlay.json", sha256 }, catalog: { path: "catalog.json", sha256 },
    approval: { path: "approval.json", sha256 }, assets: [],
  };
  const tools = /** @type {const} */ ({
    node: "v26.13.1", sourceAdapter: "figma@0.1.0", snapshotSchema: "aik.snapshot.v1", core: "0.2.0", target: "html@0.2.0",
    artifactManifestSchema: "aik-artifact-manifest.v1", kitCaptureSchema: "aik.kit-capture.v1",
    kitCatalogSchema: "aik.ui-kit.v1", kitOverlaySchema: "aik.kit-overlay.v1", kitApprovalSchema: "aik.kit-approval.v1",
  });
  const lock = createKitLock(inputs, tools);
  assert.equal(lock.schemaVersion, "aik.build-lock.v2");
  assert.deepEqual(readVersionedLock(jsonBytes(lock)), lock);
  assert.throws(() => readVersionedLock(jsonBytes({ ...lock, buildId: "1".repeat(64) })), /INVALID_LOCK/u);
  assert.throws(() => createKitLock({ ...inputs, approval: { path: "Catalog.json", sha256 } }, tools), /INVALID_LOCK/u);
});
