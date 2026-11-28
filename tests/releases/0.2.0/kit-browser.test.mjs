import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";

const chromePath = process.env["AIK_KIT_CHROME"];
const replica = new URL("../../fixtures/releases/0.2.0/", import.meta.url);
const indexUrl = new URL("index.html", replica).href;
const imageUrl = new URL("status.png", replica).href;

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function record(value) {
  assert.ok(isRecord(value), "Expected a Chrome protocol object");
  return value;
}

/** @param {unknown} value */
function records(value) {
  assert.ok(Array.isArray(value), "Expected a Chrome protocol array");
  /** @type {unknown[]} */
  const items = value;
  return items.map(record);
}

void test("the static kit retains layout and native controls in Chrome", {
  skip: chromePath === undefined ? "Set AIK_KIT_CHROME to a Chrome executable" : false,
  timeout: 45_000,
}, async () => {
  assert.ok(chromePath);
  const profile = await mkdtemp(join(tmpdir(), "aik-kit-browser-"));
  const browser = spawn(chromePath, [
    "--headless=new", "--remote-debugging-pipe", "--no-first-run",
    "--disable-background-networking", "--disable-component-update",
    "--proxy-server=http://127.0.0.1:1", "--user-data-dir=" + profile, "about:blank",
  ], { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
  const stopped = new Promise((resolve) => browser.once("close", resolve));
  const inputPipe = browser.stdio[3];
  const output = browser.stdio[4];
  /** @type {Set<string>} */
  const requests = new Set();
  /** @type {Map<number, (message: Record<string, unknown>) => void>} */
  const pending = new Map();
  let sequence = 0;
  let buffer = "";
  /** @type {(() => void) | undefined} */
  let pageLoaded;
  browser.once("error", (error) => {
    for (const finish of pending.values()) finish({ error });
  });
  assert.ok(inputPipe instanceof Writable);
  assert.ok(output instanceof Readable);
  const input = inputPipe;
  output.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
    buffer += chunk;
    for (let end = buffer.indexOf("\0"); end >= 0; end = buffer.indexOf("\0")) {
      const message = record(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
      if (message["method"] === "Network.requestWillBeSent") {
        const { url } = record(record(message["params"])["request"]);
        assert.equal(typeof url, "string");
        if (typeof url === "string") requests.add(url);
      }
      if (message["method"] === "Page.loadEventFired") pageLoaded?.();
      if (typeof message["id"] === "number") pending.get(message["id"])?.(message);
    }
  });

  /** @param {string} method @param {object} [params] @param {string} [sessionId] */
  function send(method, params = {}, sessionId) {
    /** @type {Promise<Record<string, unknown>>} */
    const result = new Promise((resolve, reject) => {
      const id = ++sequence;
      const deadline = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Chrome did not respond to ${method}`));
      }, 5_000);
      pending.set(id, (message) => {
        clearTimeout(deadline);
        pending.delete(id);
        if (message["error"]) reject(new Error(`${method}: ${String(record(message["error"])["message"])}`));
        else resolve(record(message["result"]));
      });
      input.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
    });
    return result;
  }

  try {
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    assert.ok(typeof sessionId === "string");
    /** @param {string} method @param {object} [params] */
    const page = (method, params) => send(method, params, sessionId);
    await page("Page.enable");
    await page("Network.enable");
    await page("Network.setBlockedURLs", { urls: ["http://*", "https://*", "ws://*", "wss://*"] });

    /** @param {string} expression */
    async function evaluate(expression) {
      const response = await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      assert.equal(response["exceptionDetails"], undefined);
      return record(response["result"])["value"];
    }

    for (const width of [320, 768, 1280]) {
      await page("Emulation.setDeviceMetricsOverride", {
        width, height: 900, deviceScaleFactor: 1, mobile: false,
      });
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let deadline;
      const loaded = new Promise((resolve, reject) => {
        pageLoaded = () => resolve(undefined);
        deadline = setTimeout(() => reject(new Error("Replica did not load")), 5_000);
      });
      try {
        const [navigation] = await Promise.all([page("Page.navigate", { url: indexUrl }), loaded]);
        assert.equal(navigation["errorText"], undefined);
      } finally {
        clearTimeout(deadline);
        pageLoaded = undefined;
      }

      for (const textPercent of [100, 200]) {
        const observed = record(await evaluate(`(async () => {
          const root = document.documentElement;
          root.style.fontSize = "${textPercent}%";
          const image = document.querySelector('[data-slot="body"] img');
          await image.decode();
          return {
            width: root.clientWidth,
            scrollWidth: root.scrollWidth,
            scripts: document.scripts.length,
            imageWidth: image.naturalWidth,
            textSize: Number.parseFloat(getComputedStyle(document.body).fontSize),
          };
        })()`));
        assert.equal(observed["width"], width);
        assert.equal(observed["scrollWidth"], width);
        assert.equal(observed["scripts"], 0);
        assert.ok(typeof observed["imageWidth"] === "number" && observed["imageWidth"] > 0);
        assert.equal(observed["textSize"], textPercent === 200 ? 32 : 16);
      }

      const { nodes } = await page("Accessibility.getFullAXTree");
      const buttons = records(nodes).filter((node) => !node["ignored"] && record(node["role"])["value"] === "button");
      assert.deepEqual(buttons.map((node) => record(node["name"])["value"]), ["Add document", "Invite member"]);
      const disabled = records(buttons[1]?.["properties"]).find((property) => property["name"] === "disabled");
      assert.equal(record(disabled?.["value"])["value"], true);
      const focusedButton = 'document.activeElement.closest("button")?.textContent ?? null';
      assert.equal(await evaluate(focusedButton), null);
      for (const [position, modifiers] of [0, 0, 8].entries()) {
        const event = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, modifiers };
        await page("Input.dispatchKeyEvent", { ...event, type: "keyDown" });
        await page("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
        const focus = await evaluate(focusedButton);
        if (position === 0) assert.equal(focus, "Add document");
        else assert.ok(focus === null || focus === "Add document");
      }
    }
    assert.deepEqual(requests, new Set([indexUrl, imageUrl]));
  } finally {
    browser.kill();
    await stopped;
    await rm(profile, { recursive: true, force: true });
  }
});
