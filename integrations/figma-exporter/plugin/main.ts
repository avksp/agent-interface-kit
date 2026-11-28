import { FigmaKitError, figmaKitLimits } from "../../../packages/source-figma/src/index.ts";
import {
  canonical, captureRequest, ExportIssue, kitConfirm, kitRequest, pngDimensions, requireValue, validatePng,
} from "../src/contract.ts";
import type { Capture, CaptureRequest, Image, KitRequest } from "../src/contract.ts";
import { project, projectKit } from "./project.ts";
import type { KitProjection } from "./project.ts";

const pngSettings = { format: "PNG", constraint: { type: "SCALE", value: 1 } } as const;

async function capture(request: CaptureRequest, publish: (capture: Capture) => void): Promise<void> {
  let changed = false;
  const invalidate = (): void => { changed = true; };
  figma.on("selectionchange", invalidate);
  figma.on("currentpagechange", invalidate);
  try {
    const before = project(figma);
    const { document, image } = before;
    if (!image) {
      publish({ document });
      return;
    }
    requireValue(request.alt.length > 0, "ALT");
    const paint = canonical(image.paint);
    const check = (): RectangleNode => {
      requireValue(!changed, "CHANGED");
      let current: ReturnType<typeof project>;
      try {
        current = project(figma, "CHANGED");
      } catch {
        throw new ExportIssue("CHANGED");
      }
      requireValue(current.image && current.pageId === before.pageId &&
        current.document === document && current.image.node.id === image.node.id &&
        canonical(current.image.paint) === paint, "CHANGED");
      return current.image.node;
    };
    const png = await image.node.exportAsync(pngSettings);
    validatePng(png, image.width, image.height);
    const after = await check().exportAsync(pngSettings);
    validatePng(after, image.width, image.height);
    check();
    requireValue(after.byteLength === png.byteLength && png.every((byte, index) => byte === after[index]), "CHANGED");
    publish({ document, image: { nodeId: image.node.id, width: image.width, height: image.height, png: new Uint8Array(png) } });
  } finally {
    figma.off("selectionchange", invalidate);
    figma.off("currentpagechange", invalidate);
  }
}

let active = false;

async function respond(request: CaptureRequest): Promise<void> {
  active = true;
  try {
    await capture(request, (result) => {
      // This is the Figma Plugin API. It posts to the UI created by showUI.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      figma.ui.postMessage({ kind: "captured", requestId: request.requestId, ...result });
    });
  } catch (error: unknown) {
    const code = error instanceof ExportIssue ? error.code : "CAPTURE";
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    figma.ui.postMessage({ kind: "failed", requestId: request.requestId, code });
  } finally {
    active = false;
  }
}

type KitChangeWatch = { unchanged: () => boolean; release: () => void };
type KitCandidate = { request: KitRequest; before: KitProjection; images: readonly Image[]; watch: KitChangeWatch };
let candidate: KitCandidate | undefined;

function watchKitSelection(): KitChangeWatch {
  let changed = false;
  const page = figma.currentPage;
  const invalidate = (): void => { changed = true; };
  // The active page supports granular changes without loading the other pages.
  page.on("nodechange", invalidate);
  figma.on("selectionchange", invalidate);
  figma.on("currentpagechange", invalidate);
  return {
    unchanged: () => !changed,
    release: () => {
      page.off("nodechange", invalidate);
      figma.off("selectionchange", invalidate);
      figma.off("currentpagechange", invalidate);
    },
  };
}

function discardKitCandidate(): void {
  candidate?.watch.release();
  candidate = undefined;
}

async function exportKitImages(projection: KitProjection): Promise<readonly Image[]> {
  const images: Image[] = [];
  let bytes = 0;
  for (const { node } of projection.images) {
    const png = await node.exportAsync(pngSettings);
    const { width, height } = pngDimensions(png);
    bytes += png.byteLength;
    if (bytes > figmaKitLimits.totalAssetBytes) throw new FigmaKitError("KIT_LIMIT_EXCEEDED", node.id, "assets");
    images.push({ nodeId: node.id, width, height, png: new Uint8Array(png) });
  }
  return images;
}

function sameKit(before: KitProjection, current: KitProjection): void {
  requireValue(current.pageId === before.pageId && current.rootId === before.rootId &&
    current.document === before.document && current.images.length === before.images.length &&
    current.images.every((image, index) => image.node.id === before.images[index]?.node.id), "CHANGED");
}

async function confirmKit(saved: KitCandidate): Promise<void> {
  try {
    const current = await projectKit(figma, saved.request);
    sameKit(saved.before, current);
    const images = await exportKitImages(current);
    const sameBytes = images.every(({ png }, index) => {
      const original = saved.images[index]?.png;
      return original && png.byteLength === original.byteLength && png.every((byte, offset) => byte === original[offset]);
    });
    requireValue(sameBytes, "CHANGED");
    if (images.length) sameKit(saved.before, await projectKit(figma, saved.request));
  } catch {
    throw new ExportIssue("CHANGED");
  }
}

async function respondKit(request: KitRequest, confirmation?: KitCandidate): Promise<void> {
  active = true;
  let watch = confirmation?.watch;
  try {
    watch ??= watchKitSelection();
    if (confirmation) {
      requireValue(watch.unchanged(), "CHANGED");
      await confirmKit(confirmation);
      requireValue(watch.unchanged(), "CHANGED");
      // The Figma Plugin API posts to its own plugin UI.
      // oxlint-disable-next-line unicorn/require-post-message-target-origin
      figma.ui.postMessage({ kind: "kit-confirmed", requestId: request.requestId });
      return;
    }
    const before = await projectKit(figma, request);
    const images = await exportKitImages(before);
    requireValue(watch.unchanged(), "CHANGED");
    candidate = { request, before, images, watch };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    figma.ui.postMessage({ kind: "kit-captured", requestId: request.requestId, document: before.document, images });
  } catch (error: unknown) {
    candidate = undefined;
    const info = error instanceof FigmaKitError ? {
      code: error.diagnostic.code, sourceRef: error.diagnostic.sourceRef, field: error.diagnostic.feature,
    } : { code: error instanceof ExportIssue ? error.code : "CAPTURE" };
    // oxlint-disable-next-line unicorn/require-post-message-target-origin
    figma.ui.postMessage({ kind: "kit-failed", requestId: request.requestId, ...info });
  } finally {
    if (!candidate) watch?.release();
    active = false;
  }
}

// The Figma Plugin API supplies one handler for this channel.
// oxlint-disable-next-line unicorn/prefer-add-event-listener
figma.ui.onmessage = (value: unknown): void => {
  if (active) return;
  const request = captureRequest(value);
  if (request) {
    discardKitCandidate();
    void respond(request);
    return;
  }
  const kit = kitRequest(value);
  if (kit) {
    discardKitCandidate();
    void respondKit(kit);
    return;
  }
  const confirmation = kitConfirm(value);
  if (candidate && confirmation === candidate.request.requestId) {
    const saved = candidate;
    candidate = undefined;
    void respondKit(saved.request, saved);
  }
};
figma.showUI(__html__, { width: 360, height: 230 });
