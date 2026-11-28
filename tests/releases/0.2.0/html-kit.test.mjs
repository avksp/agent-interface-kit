import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { test } from "node:test";

const replica = new URL("../../fixtures/releases/0.2.0/", import.meta.url);
const allowedFiles = new Map([
  ["index.html", "6cf6c447becee760a601f3ed468ce99bb3c466ff9f32cfde7d4caf118fe869ac"],
  ["status.png", "1c3d3fa8e47f641676b5cb7e3ee7779eb892263d9e53f2ae82c0fa7ad452907f"],
]);

void test("the public kit replica contains only the reviewed local files", async () => {
  const files = await readdir(replica, { withFileTypes: true });
  assert.deepEqual(files.map((file) => file.name).toSorted(), [...allowedFiles.keys()]);
  for (const file of files) {
    assert.ok(file.isFile());
    const bytes = await readFile(new URL(file.name, replica));
    assert.equal(createHash("sha256").update(bytes).digest("hex"), allowedFiles.get(file.name));
  }
  const html = await readFile(new URL("index.html", replica), "utf8");
  assert.doesNotMatch(html, /<script\b|https?:\/\//iu);
  assert.match(html, /data-slot="body"/u);
  assert.match(html, /<button[^>]*\sdisabled>/u);
  assert.match(html, /<img[^>]*src="status\.png"[^>]*alt=""/u);
});
