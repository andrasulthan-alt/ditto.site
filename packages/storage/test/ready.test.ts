import test from "node:test";
import assert from "node:assert/strict";
import {
  S3BlobClient,
  ObjectArtifactStore,
  InMemoryBlobClient,
  StorageNotReadyError,
  assertStorageReady,
} from "../src/index.js";

// Issue #80: a missing bucket must stop the service at startup, not fail every job after capture.

type Sent = { constructor: { name: string }; input: { Bucket?: string } };
const s3With = (fail?: { name: string; status: number }) => {
  const sent: Sent[] = [];
  const client = new S3BlobClient(
    { bucket: "clones", endpoint: "https://r2.example.test" },
    {
      send: async (cmd: unknown) => {
        sent.push(cmd as Sent);
        if (fail) throw Object.assign(new Error(fail.name), { name: fail.name, $metadata: { httpStatusCode: fail.status } });
        return {};
      },
    } as never,
  );
  return { client, sent };
};

test("S3 checkReady: existing bucket passes and is checked with HeadBucket", async () => {
  const { client, sent } = s3With();
  assert.deepEqual(await client.checkReady(), { ok: true });
  assert.equal(sent[0]!.constructor.name, "HeadBucketCommand");
  assert.equal(sent[0]!.input.Bucket, "clones");
});

test("S3 checkReady: a missing bucket throws StorageNotReadyError naming the bucket", async () => {
  for (const fail of [{ name: "NotFound", status: 404 }, { name: "NoSuchBucket", status: 404 }]) {
    const { client } = s3With(fail);
    await assert.rejects(client.checkReady(), (e: unknown) => {
      assert.ok(e instanceof StorageNotReadyError);
      assert.match((e as Error).message, /"clones" at https:\/\/r2\.example\.test does not exist/);
      return true;
    });
  }
});

test("S3 checkReady: a denied HeadBucket (403) is only a warning", async () => {
  const { client } = s3With({ name: "Forbidden", status: 403 });
  const r = await client.checkReady();
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.warning, /HeadBucket was denied/);
});

test("S3 checkReady: other errors (e.g. network) propagate unchanged", async () => {
  const { client } = s3With({ name: "TimeoutError", status: 0 });
  await assert.rejects(client.checkReady(), (e: unknown) => !(e instanceof StorageNotReadyError) && (e as Error).name === "TimeoutError");
});

test("ObjectArtifactStore delegates checkReady to its blob client", async () => {
  assert.deepEqual(await new ObjectArtifactStore(new InMemoryBlobClient()).checkReady(), { ok: true });
  const { client } = s3With({ name: "NotFound", status: 404 });
  await assert.rejects(new ObjectArtifactStore(client).checkReady(), StorageNotReadyError);
});

test("assertStorageReady exits 1 only when storage is unusable", async () => {
  const exits: number[] = [];
  const exit = ((code: number) => { exits.push(code); }) as (code: number) => never;
  const quiet = { error: console.error, warn: console.warn };
  console.error = () => {}; console.warn = () => {};
  try {
    await assertStorageReady(new ObjectArtifactStore(s3With({ name: "NotFound", status: 404 }).client), "worker", exit);
    assert.deepEqual(exits, [1], "missing bucket stops startup");
    await assertStorageReady(new ObjectArtifactStore(s3With({ name: "Forbidden", status: 403 }).client), "worker", exit);
    await assertStorageReady(new ObjectArtifactStore(s3With().client), "worker", exit);
    await assertStorageReady(new ObjectArtifactStore(new InMemoryBlobClient()), "worker", exit);
    assert.deepEqual(exits, [1], "a warning or a healthy store does not stop startup");
  } finally {
    console.error = quiet.error; console.warn = quiet.warn;
  }
});

// S3BlobClient object operations, against a stub client that records commands.
const recording = (reply: (cmd: Sent & { input: Record<string, unknown> }) => unknown = () => ({})) => {
  const sent: Array<Sent & { input: Record<string, unknown> }> = [];
  const client = new S3BlobClient(
    { bucket: "clones", endpoint: "https://r2.example.test", publicUrl: "https://cdn.example.test/" },
    { send: async (cmd: unknown) => { const c = cmd as Sent & { input: Record<string, unknown> }; sent.push(c); return reply(c); } } as never,
  );
  return { client, sent };
};

test("S3BlobClient put/get/delete send the right commands", async () => {
  const { client, sent } = recording((c) =>
    c.constructor.name === "GetObjectCommand" ? { Body: { transformToByteArray: async () => new Uint8Array([1, 2, 3]) } } : {});
  await client.put("clones/j/a.png", Buffer.from([9]), "image/png");
  assert.deepEqual(await client.get("clones/j/a.png"), Buffer.from([1, 2, 3]));
  await client.delete("clones/j/a.png");
  assert.deepEqual(sent.map((c) => c.constructor.name), ["PutObjectCommand", "GetObjectCommand", "DeleteObjectCommand"]);
  assert.equal(sent[0]!.input.ContentType, "image/png");
  assert.ok(sent.every((c) => c.input.Bucket === "clones"));
});

test("S3BlobClient get returns null for a missing key or empty body", async () => {
  const missing = recording(() => { throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" }); });
  assert.equal(await missing.client.get("x"), null);
  const empty = recording(() => ({}));
  assert.equal(await empty.client.get("x"), null);
  const broken = recording(() => { throw Object.assign(new Error("boom"), { name: "InternalError", $metadata: { httpStatusCode: 500 } }); });
  await assert.rejects(broken.client.get("x"), /boom/);
});

test("S3BlobClient presign uses the public URL when configured", async () => {
  const { client } = recording();
  assert.equal(await client.presign("clones/j/a.png"), "https://cdn.example.test/clones/j/a.png");
});

test("S3BlobClient deletePrefix pages through the listing", async () => {
  let page = 0;
  const { client, sent } = recording((c) => {
    if (c.constructor.name !== "ListObjectsV2Command") return {};
    page++;
    return page === 1
      ? { Contents: [{ Key: "clones/j/a" }, { Key: "clones/j/b" }], IsTruncated: true, NextContinuationToken: "t2" }
      : { Contents: [{ Key: "clones/j/c" }], IsTruncated: false };
  });
  await client.deletePrefix("clones/j/");
  const deletes = sent.filter((c) => c.constructor.name === "DeleteObjectsCommand").map((c) => (c.input.Delete as { Objects: { Key: string }[] }).Objects.map((o) => o.Key));
  assert.deepEqual(deletes, [["clones/j/a", "clones/j/b"], ["clones/j/c"]]);
  assert.equal(sent.filter((c) => c.constructor.name === "ListObjectsV2Command")[1]!.input.ContinuationToken, "t2");
});
