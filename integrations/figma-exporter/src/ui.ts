import { makeArchive, makeKitArchive } from "./archive.ts";
import { ExportIssue, kitRequest, kitResult, limits, messages, record, result, validString } from "./contract.ts";
import type { Capture, IssueCode, KitCapture } from "./contract.ts";

function required<T extends Element>(selector: string, tag: { new(): T }): T {
  const element = document.querySelector(selector);
  if (!(element instanceof tag)) throw new Error("Missing exporter control.");
  return element;
}

const alt = required("#alt", HTMLInputElement);
const capture = required("#capture", HTMLButtonElement);
const captureKit = required("#capture-kit", HTMLButtonElement);
const variants = required("#variants", HTMLInputElement);
const modes = required("#modes", HTMLInputElement);
const assets = required("#assets", HTMLInputElement);
const save = required("#save", HTMLAnchorElement);
const status = required("#status", HTMLElement);
let lastId = 0;
type Pending = {
  id: number; format: "site" | "kit"; alt: string; received: boolean; controller: AbortController; archive?: Uint8Array;
};
let pending: Pending | undefined;
let url: string | undefined;
let timer: number | undefined;

function finishRequest(): void {
  if (timer !== undefined) window.clearTimeout(timer);
  timer = undefined;
  pending?.controller.abort();
  pending = undefined;
  capture.disabled = false;
  captureKit.disabled = false;
}

function clearSave(): void {
  save.hidden = true;
  save.removeAttribute("href");
  if (url !== undefined) URL.revokeObjectURL(url);
  url = undefined;
}

function split(value: string): string[] {
  return value.trim().split(/\s+/u).filter(Boolean);
}

function submit(format: Pending["format"], event: Event): void {
  if (!event.isTrusted || pending) return;
  clearSave();
  if (lastId === 0x7fff_ffff || (format === "site" && !validString(alt.value, limits.alt))) {
    status.textContent = messages.LIMIT;
    return;
  }
  const id = lastId + 1;
  const altText = format === "site" ? alt.value.trim() : "";
  let message: object;
  if (format === "site") {
    message = { kind: "capture", requestId: id, alt: altText ? "present" : "" };
  } else {
    if (variants.value.length > 1032 || modes.value.length > 8256 || assets.value.length > 1032) {
      status.textContent = messages.KIT_LIMIT_EXCEEDED;
      return;
    }
    message = {
      kind: "capture-kit", requestId: id, variants: split(variants.value),
      modes: split(modes.value).map((entry) => entry.split("=")), assets: split(assets.value),
    };
    if (!kitRequest(message)) {
      status.textContent = "Check the variant IDs, variable modes, and decorative leaf IDs.";
      return;
    }
  }
  lastId = id;
  pending = { id, format, alt: altText, received: false, controller: new AbortController() };
  capture.disabled = true;
  captureKit.disabled = true;
  status.textContent = "Reading selection…";
  timer = window.setTimeout(() => {
    if (pending?.id !== id) return;
    finishRequest();
    clearSave();
    status.textContent = messages.TIMEOUT;
  }, 30_000);
  // The Figma iframe has no fixed host origin across Desktop and web.
  parent.postMessage({ pluginMessage: message }, "*");
}

capture.addEventListener("click", (event) => submit("site", event));
captureKit.addEventListener("click", (event) => submit("kit", event));

function offerArchive(archive: Uint8Array, format: Pending["format"]): void {
  // Copy into an owned ArrayBuffer for the DOM Blob interface.
  url = URL.createObjectURL(new Blob([new Uint8Array(archive)], { type: "application/zip" }));
  save.href = url;
  save.download = format === "kit" ? "aik-figma-kit.zip" : "aik-figma-capture.zip";
  save.hidden = false;
  status.textContent = "Capture ready.";
}

async function assemble(value: Capture | IssueCode, submitted: Pending): Promise<void> {
  try {
    if (typeof value === "string") throw new ExportIssue(value);
    const archive = await makeArchive(value, submitted.alt, submitted.controller.signal);
    if (pending !== submitted) return;
    offerArchive(archive, "site");
    if (value.image && alt.value.trim() === submitted.alt) alt.value = "";
  } catch (error: unknown) {
    if (pending !== submitted) return;
    clearSave();
    status.textContent = error instanceof ExportIssue ? error.message : messages.CAPTURE;
  } finally {
    if (pending === submitted) finishRequest();
  }
}

function kitFailure(message: string): void {
  finishRequest();
  clearSave();
  status.textContent = message;
}

async function assembleKit(value: KitCapture, submitted: Pending): Promise<void> {
  try {
    const archive = await makeKitArchive(value, submitted.controller.signal);
    if (pending !== submitted) return;
    submitted.archive = archive;
    status.textContent = "Checking the selection before save…";
    parent.postMessage({ pluginMessage: { kind: "confirm-kit", requestId: submitted.id } }, "*");
  } catch (error: unknown) {
    if (pending === submitted) kitFailure(error instanceof ExportIssue ? error.message : messages.CAPTURE);
  }
}

function receiveKit(message: unknown, submitted: Pending): void {
  if (!record(message) || message["requestId"] !== submitted.id) return;
  if (message["kind"] === "kit-confirmed" && submitted.archive) {
    offerArchive(submitted.archive, "kit");
    finishRequest();
    return;
  }
  if (submitted.received && message["kind"] !== "kit-failed") return;
  const value = kitResult(message, submitted.id);
  if (typeof value === "string") {
    kitFailure(value);
  } else if (value) {
    submitted.received = true;
    void assembleKit(value, submitted);
  }
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  // Desktop delivers plugin replies from Figma's top window through a nested UI frame.
  const host = window.top;
  if (!host || event.source !== host || event.origin !== "https://www.figma.com" ||
      !pending || event.data === null || typeof event.data !== "object" ||
      !("pluginMessage" in event.data)) return;
  if (pending.format === "kit") {
    receiveKit(event.data.pluginMessage, pending);
    return;
  }
  if (pending.received) return;
  const value = result(event.data.pluginMessage, pending.id);
  if (value === undefined) return;
  pending.received = true;
  void assemble(value, pending);
});

save.addEventListener("click", (event) => {
  if (!event.isTrusted || save.hidden || !url) event.preventDefault();
});
window.addEventListener("pagehide", () => {
  finishRequest();
  clearSave();
});
