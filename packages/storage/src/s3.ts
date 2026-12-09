import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  HeadBucketCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { StorageNotReadyError, type BlobClient, type StorageCheck } from "./blob.js";

export type S3Config = {
  bucket: string;
  region?: string;
  endpoint?: string; // e.g. http://localhost:9000 for MinIO, or R2 endpoint
  accessKeyId?: string;
  secretAccessKey?: string;
  forcePathStyle?: boolean; // required for MinIO
  /** if set, objects are public at `${publicUrl}/${key}` (CDN) and not presigned. */
  publicUrl?: string;
  presignExpiresSeconds?: number;
};

/** BlobClient backed by S3 / R2 / MinIO. */
export class S3BlobClient implements BlobClient {
  private client: Pick<S3Client, "send">;
  /** `client` is for tests; production builds one from `cfg`. */
  constructor(private cfg: S3Config, client?: Pick<S3Client, "send">) {
    this.client = client ?? new S3Client({
      region: cfg.region ?? "auto",
      endpoint: cfg.endpoint,
      forcePathStyle: cfg.forcePathStyle ?? !!cfg.endpoint,
      credentials:
        cfg.accessKeyId && cfg.secretAccessKey
          ? { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey }
          : undefined,
    });
  }

  async put(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: bytes, ContentType: contentType }));
  }

  async get(key: string): Promise<Buffer | null> {
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
      if (!r.Body) return null;
      const arr = await (r.Body as { transformToByteArray: () => Promise<Uint8Array> }).transformToByteArray();
      return Buffer.from(arr);
    } catch (e) {
      if ((e as { name?: string }).name === "NoSuchKey" || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }

  async presign(key: string, opts?: { expiresSeconds?: number; downloadName?: string; contentType?: string }): Promise<string> {
    if (this.cfg.publicUrl) return `${this.cfg.publicUrl.replace(/\/$/, "")}/${key}`;
    const cmd = new GetObjectCommand({
      Bucket: this.cfg.bucket,
      Key: key,
      ResponseContentDisposition: opts?.downloadName ? `attachment; filename="${opts.downloadName}"` : undefined,
      ResponseContentType: opts?.contentType,
    });
    return getSignedUrl(this.client as S3Client, cmd, { expiresIn: opts?.expiresSeconds ?? this.cfg.presignExpiresSeconds ?? 3600 });
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }));
  }

  /** Issue #80: a job used to run the whole capture and only then fail on upload with
   *  `NoSuchBucket`, losing the generated site. HeadBucket at startup catches that first.
   *  Only a missing bucket is fatal: some scoped tokens (e.g. R2 object read/write) may not
   *  be allowed to call HeadBucket even though uploads work, so a 403 is a warning. */
  async checkReady(): Promise<StorageCheck> {
    const where = this.cfg.endpoint ? ` at ${this.cfg.endpoint}` : "";
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.cfg.bucket }));
      return { ok: true };
    } catch (e) {
      const err = e as { name?: string; $metadata?: { httpStatusCode?: number } };
      const status = err.$metadata?.httpStatusCode;
      if (err.name === "NoSuchBucket" || err.name === "NotFound" || status === 404) {
        throw new StorageNotReadyError(`storage bucket "${this.cfg.bucket}"${where} does not exist (NoSuchBucket); check S3_BUCKET and S3_ENDPOINT`);
      }
      if (status === 403 || err.name === "Forbidden" || err.name === "AccessDenied") {
        return { ok: false, warning: `could not verify storage bucket "${this.cfg.bucket}"${where}: HeadBucket was denied (403); uploads may still work with object-scoped credentials` };
      }
      throw e;
    }
  }

  async deletePrefix(prefix: string): Promise<void> {
    let token: string | undefined;
    do {
      const listed = await this.client.send(new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, ContinuationToken: token }));
      const keys = (listed.Contents ?? []).map((o) => ({ Key: o.Key! })).filter((o) => o.Key);
      if (keys.length) await this.client.send(new DeleteObjectsCommand({ Bucket: this.cfg.bucket, Delete: { Objects: keys } }));
      token = listed.IsTruncated ? listed.NextContinuationToken : undefined;
    } while (token);
  }
}

/** Build an S3 config from env (S3_BUCKET, S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID,
 *  S3_SECRET_ACCESS_KEY, S3_FORCE_PATH_STYLE, S3_PUBLIC_URL). Returns null if no bucket. */
export function s3ConfigFromEnv(): S3Config | null {
  const bucket = process.env.S3_BUCKET;
  if (!bucket) return null;
  return {
    bucket,
    region: process.env.S3_REGION,
    endpoint: process.env.S3_ENDPOINT,
    accessKeyId: process.env.S3_ACCESS_KEY_ID,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
    forcePathStyle: process.env.S3_FORCE_PATH_STYLE === "true",
    publicUrl: process.env.S3_PUBLIC_URL,
  };
}
