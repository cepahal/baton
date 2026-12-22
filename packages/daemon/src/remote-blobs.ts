import { BlobId, HANDOFF_PATCH_MAX, NOTE_FILE_MAX_BYTES } from "@baton/core";

const FETCH_MAX_BYTES = Math.max(NOTE_FILE_MAX_BYTES, HANDOFF_PATCH_MAX);

export function httpBase(server: string): string {
  const url = new URL(server);
  if (url.protocol === "ws:") url.protocol = "http:";
  if (url.protocol === "wss:") url.protocol = "https:";
  url.pathname = url.pathname.replace(/\/(ingest)?\/?$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function remoteBlobFetcher(
  server: string,
  token: string,
  fetchImpl: typeof fetch = fetch,
): (sha256: string) => Promise<Uint8Array | undefined> {
  const base = httpBase(server);
  return async (sha256) => {
    if (!BlobId.safeParse(sha256).success) return undefined;
    const res = await fetchImpl(`${base}/blobs/${sha256}?download=1`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) return undefined;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > FETCH_MAX_BYTES) return undefined;
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    return digest === sha256 ? bytes : undefined;
  };
}
