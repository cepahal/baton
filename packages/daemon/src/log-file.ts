import { open, readFile, stat } from "node:fs/promises";
import * as zlib from "node:zlib";

const CHUNK_BYTES = 256 * 1024;

export const livePath = (path: string): string => path.replace(/\.zst$/i, "");
export const compressedPath = (path: string): string => `${livePath(path)}.zst`;
export const isCompressed = (path: string): boolean => /\.zst$/i.test(path);

export type LogFile = {
  readonly path: string;
  readonly size: number;
  readonly ino: string | undefined;
  read(start: number, end: number, onChunk: (chunk: Buffer) => void): Promise<number>;
};

export async function fileIdentity(
  path: string,
): Promise<{ size: number; ino: string | undefined }> {
  const s = await stat(path, { bigint: true });
  return { size: Number(s.size), ino: s.ino === 0n ? undefined : s.ino.toString() };
}

export async function openLog(path: string): Promise<LogFile> {
  if (isCompressed(path)) {
    const text = await zstdDecompress(await readFile(path));
    return {
      path,
      size: text.length,
      ino: undefined,
      read: async (start, end, onChunk) => {
        const stop = Math.min(end, text.length);
        for (let pos = start; pos < stop; pos += CHUNK_BYTES) {
          onChunk(text.subarray(pos, Math.min(pos + CHUNK_BYTES, stop)));
        }
        return Math.max(start, stop);
      },
    };
  }
  const { size, ino } = await fileIdentity(path);
  return { path, size, ino, read: (start, end, onChunk) => readRange(path, start, end, onChunk) };
}

export class ZstdUnavailableError extends Error {
  readonly code = "ERR_BATON_NO_ZSTD";
  constructor() {
    super("this Node.js has no zstd support (needs 22.15+), so .zst session logs are skipped");
  }
}

export const zstdAvailable = (): boolean =>
  typeof Reflect.get(zlib, "zstdDecompress") === "function";

function zstdDecompress(input: Buffer): Promise<Buffer> {
  const fn: unknown = Reflect.get(zlib, "zstdDecompress");
  if (typeof fn !== "function") return Promise.reject(new ZstdUnavailableError());
  return new Promise((resolve, reject) => {
    fn.call(zlib, input, (err: unknown, out: unknown) => {
      if (err) reject(err);
      else if (Buffer.isBuffer(out)) resolve(out);
      else reject(new Error("zstdDecompress returned no buffer"));
    });
  });
}

async function readRange(
  path: string,
  start: number,
  end: number,
  onChunk: (chunk: Buffer) => void,
): Promise<number> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(end - start, 1)));
    let pos = start;
    while (pos < end) {
      const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, end - pos), pos);
      if (bytesRead === 0) break;
      onChunk(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return pos;
  } finally {
    await handle.close();
  }
}
