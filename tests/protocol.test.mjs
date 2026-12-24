import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { derive, fromBase64url, isSecret, newSecret, open, seal, toBase64url } from "../site/protocol.js";

const vectors = JSON.parse(fs.readFileSync(new URL("./vectors.json", import.meta.url), "utf8"));

test("matches the shared examples", async () => {
  const { room, key } = await derive(vectors.secret);
  assert.equal(room, vectors.room);
  for (const { role, message, sealed } of vectors.messages) {
    assert.deepEqual(await open(key, role, sealed), message);
    assert.equal(await seal(key, role, message, fromBase64url(JSON.parse(sealed).iv)), sealed);
  }
});
test("secrets are new each time and checked", async () => {
  assert.notEqual(newSecret(), newSecret());
  assert.ok(isSecret(newSecret()));
  for (const bad of ["", "short", null, "!".repeat(43)]) await assert.rejects(derive(bad));
});
test("refuses changed messages, wrong keys, roles and versions", async () => {
  const { key } = await derive(newSecret());
  const other = await derive(newSecret());
  const sealed = await seal(key, "phone", { a: 1 });
  assert.deepEqual(await open(key, "phone", sealed), { a: 1 });
  await assert.rejects(open(key, "laptop", sealed));
  await assert.rejects(open(other.key, "phone", sealed));
  const box = JSON.parse(sealed);
  await assert.rejects(open(key, "phone", JSON.stringify({ ...box, v: 2 })));
  const bytes = fromBase64url(box.data);
  bytes[0] ^= 1;
  await assert.rejects(open(key, "phone", JSON.stringify({ ...box, data: toBase64url(bytes) })));
  await assert.rejects(open(key, "phone", "junk"));
});
test("handles long messages", async () => {
  const { key } = await derive(newSecret());
  const text = "é".repeat(100000);
  assert.equal((await open(key, "laptop", await seal(key, "laptop", { text }))).text, text);
});
