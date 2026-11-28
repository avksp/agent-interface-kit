export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface Diagnostic {
  code: string;
  severity: "info" | "warning" | "error";
  sourceRef: string | null;
  feature?: string;
  fallback?: string;
}

export class CompilerError extends Error {
  readonly diagnostic: Diagnostic;

  constructor(code: string, sourceRef: string | null = null) {
    super(code);
    this.name = "CompilerError";
    this.diagnostic = { code, severity: "error", sourceRef };
  }
}

export interface FileRef {
  path: string;
  sha256: string;
}

export type AssetMediaType = "image/png" | "image/jpeg" | "image/webp";
export interface AssetRef extends FileRef {
  mediaType: AssetMediaType;
}

export interface DesignNode {
  id: string;
  kind: string;
  sourceRef: string;
  children: readonly DesignNode[];
  text?: string;
  asset?: string;
  facts?: JsonObject;
}

export interface Snapshot {
  schemaVersion: "aik.snapshot.v1";
  source: { adapter: string; version: string; closureSha256?: string };
  roots: readonly DesignNode[];
  assets: readonly AssetRef[];
}

export interface OverlayRule {
  id: string;
  nodeId: string;
  property: string;
  precedence: number;
  value: JsonValue;
}

export interface Overlay {
  schemaVersion: "aik.overlay.v1" | "aik.pilot-overlay.v1";
  sourceClosureSha256?: string;
  rules: readonly OverlayRule[];
}

export interface UiNode extends Omit<DesignNode, "children"> {
  intent: JsonObject;
  children: readonly UiNode[];
}

export interface UiDocument {
  schemaVersion: "aik.ui-document.v1";
  roots: readonly UiNode[];
  assets: readonly AssetRef[];
}

export interface BuildOptions {
  profile: string;
  naming: "plain" | "bem";
}

export interface Toolchain {
  node: string;
  sourceAdapter: string;
  snapshotSchema: string;
  core: string;
  target: string;
  artifactManifestSchema: string;
}

export interface BuildLock {
  schemaVersion: "aik.build-lock.v1";
  inputs: {
    snapshot: FileRef;
    overlay: FileRef;
    catalog: null;
    assets: readonly FileRef[];
  };
  toolchain: Toolchain;
  options: BuildOptions;
  buildId: string;
}

export interface KitLock extends Omit<BuildLock, "schemaVersion" | "inputs" | "toolchain" | "options"> {
  schemaVersion: "aik.build-lock.v2";
  profile: "kit-v1";
  naming: "bem";
  inputs: {
    snapshot: FileRef;
    sidecar: FileRef;
    overlay: FileRef;
    catalog: FileRef;
    approval: FileRef;
    assets: readonly FileRef[];
  };
  toolchain: Toolchain & {
    kitCaptureSchema: "aik.kit-capture.v1";
    kitCatalogSchema: "aik.ui-kit.v1";
    kitOverlaySchema: "aik.kit-overlay.v1";
    kitApprovalSchema: "aik.kit-approval.v1";
  };
}

export type KitRole = "button" | "dialog" | "region" | "text";
export type KitValue = boolean | number | string;
export const KIT_RGB_HEX = /^#[0-9a-f]{6}$/iu;

export function isKitFillColorField(field: string): boolean {
  return /^fills\.\d+\.color$/u.test(field);
}

export function validateKitButtonState(state: string, disabled: KitValue | undefined, sourceRef: string): void {
  if (disabled !== undefined && typeof disabled !== "boolean") throw new CompilerError("KIT_INVALID_PROP", sourceRef);
  if (state === "disabled" && disabled === false) throw new CompilerError("KIT_INVALID_STATE", sourceRef);
}
export interface KitAxis { readonly name: string; readonly value: string }
export interface KitMode { readonly variableId: string; readonly collectionId: string; readonly modeId: string }
export interface KitColor { readonly r: number; readonly g: number; readonly b: number; readonly a?: number }
export type KitVariable = { readonly nodeId: string; readonly field: string; readonly chain: readonly KitMode[] } &
  ({ readonly type: "FLOAT"; readonly value: number } | { readonly type: "COLOR"; readonly value: KitColor });

export interface KitFacts {
  readonly rootId: string;
  readonly variants: readonly { readonly nodeId: string; readonly axes: readonly KitAxis[] }[];
  readonly variables: readonly KitVariable[];
}

export interface KitCatalog {
  schemaVersion: "aik.ui-kit.v1";
  components: readonly {
    key: string;
    role: KitRole;
    accessibleNameStrategy: "source-text" | "declared-label";
    states: readonly string[];
    slots: readonly string[];
    props: readonly { key: string; type: "boolean" | "number" | "string"; required: boolean }[];
    events: readonly { id: string; trigger: "activate" | "dismiss" | "change" }[];
  }[];
  tokens: readonly { key: string; type: "color" | "dimension" }[];
}

export interface KitOverlay {
  schemaVersion: "aik.kit-overlay.v1";
  bindings: readonly {
    sourceNodeId: string;
    key: string;
    state: string;
    axes: readonly KitAxis[];
    accessibleName: { kind: "source-text"; nodeId: string } | { kind: "declared-label"; value: string };
  }[];
  eventBindings: readonly { sourceNodeId: string; eventId: string; actionId: string }[];
  propBindings: readonly { sourceNodeId: string; propKey: string; value: KitValue }[];
  slotBindings: readonly { sourceNodeId: string; slot: string; contentNodeId: string }[];
  tokenBindings: readonly (KitMode & { nodeId: string; field: string; tokenKey: string })[];
  textForegroundOverrides?: readonly { sourceNodeId: string; capturedRgbHex: string; approvedRgbHex: string }[];
}

export interface KitApproval {
  schemaVersion: "aik.kit-approval.v1";
  approvalId: string;
  catalogSchema: "aik.ui-kit.v1";
  snapshotSha256: string;
  sidecarSha256: string;
  overlaySha256: string;
  catalogSha256: string;
}

export interface KitComponent {
  nodeId: string;
  key: string;
  state: string;
  axes: readonly KitAxis[];
  role: KitRole;
  name: string;
  props: KitOverlay["propBindings"];
  events: readonly (KitOverlay["eventBindings"][number] & { trigger: KitCatalog["components"][number]["events"][number]["trigger"] })[];
  slots: KitOverlay["slotBindings"];
}

export type KitToken = { key: string; mode: KitMode } &
  ({ type: "dimension"; value: number } | { type: "color"; value: KitColor });

export interface KitInventory {
  schemaVersion: "aik.kit-inventory.v1";
  sourceRootId: string;
  components: readonly KitComponent[];
  tokens: readonly KitToken[];
  tokenBindings: KitOverlay["tokenBindings"];
}

export interface VirtualFile {
  path: string;
  mediaType: string;
  bytes: Uint8Array;
}

export interface ArtifactManifest {
  schemaVersion: "aik-artifact-manifest.v1";
  files: readonly (FileRef & { mediaType: string })[];
}

export interface SourceAdapter {
  id: string;
  version: string;
  normalize(snapshot: Snapshot): readonly DesignNode[];
}

export interface OutputTarget {
  id: string;
  version: string;
  profile: string;
  render(document: UiDocument, assets: ReadonlyMap<string, Uint8Array>,
    options: BuildOptions): {
      files: readonly VirtualFile[];
      diagnostics?: readonly Diagnostic[];
    };
  kit?: {
    version: string;
    render(document: UiDocument, kit: KitInventory, assets: ReadonlyMap<string, Uint8Array>): {
      files: readonly VirtualFile[];
      diagnostics?: readonly Diagnostic[];
    };
  };
}
