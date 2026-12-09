import { StorageNotReadyError } from "./blob.js";
import type { ArtifactStore } from "./types.js";

/** Issue #80: refuse to start when artifact storage is unusable (e.g. the bucket doesn't
 *  exist). Otherwise every job captures and generates for minutes, then fails on upload.
 *  A check that only produced a warning is logged and startup continues. */
export async function assertStorageReady(
  store: ArtifactStore,
  service: string,
  exit: (code: number) => never = process.exit,
): Promise<void> {
  try {
    const r = store.checkReady ? await store.checkReady() : { ok: true as const };
    if (!r.ok) console.warn(JSON.stringify({ event: "storage_check_warning", service, warning: r.warning }));
  } catch (e) {
    if (!(e instanceof StorageNotReadyError)) throw e;
    console.error(JSON.stringify({ event: "storage_not_ready", service, error: e.message }));
    exit(1);
  }
}
