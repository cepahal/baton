import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Logger } from "pino";
import { z } from "zod";

export type VersionedSpec<T> = {
  what: string;
  version: number;
  migrations: readonly ((data: unknown) => unknown)[];
  parse(data: unknown): { value: T; dropped: number } | undefined;
};

export class NewerFileError extends Error {
  constructor(
    readonly file: string,
    readonly found: number,
    readonly supported: number,
  ) {
    super(
      `${file} was written by a newer version of Baton (file version ${found}, this build reads up to ${supported}). Update Baton, or restore an older backup.`,
    );
    this.name = "NewerFileError";
  }
}

const Envelope = z.object({ version: z.number().int().nonnegative(), data: z.unknown() });

const stamp = (now: Date) => now.toISOString().replace(/[:.]/g, "-");

export async function loadVersioned<T>(
  file: string,
  spec: VersionedSpec<T>,
  logger?: Logger,
  now: () => Date = () => new Date(),
): Promise<T | undefined> {
  if (spec.migrations.length !== spec.version) {
    throw new Error(
      `${spec.what}: need ${spec.version} migrations, have ${spec.migrations.length}`,
    );
  }
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    await setAside(file, "corrupt", now, logger, spec.what, "is not valid JSON");
    return undefined;
  }
  const envelope = Envelope.safeParse(json);
  let version = envelope.success ? envelope.data.version : 0;
  let data = envelope.success ? envelope.data.data : json;
  if (version > spec.version) throw new NewerFileError(file, version, spec.version);
  if (version < spec.version) {
    await copyFile(file, `${file}.v${version}.bak`);
    logger?.info(
      { file, from: version, to: spec.version },
      `upgrading the ${spec.what} file (the old copy is kept as .v${version}.bak)`,
    );
    try {
      while (version < spec.version) {
        const step = spec.migrations[version];
        if (step === undefined) throw new Error(`no migration from version ${version}`);
        data = step(data);
        version++;
      }
    } catch (err) {
      logger?.warn({ err, file }, `could not upgrade the ${spec.what} file`);
      await setAside(file, "corrupt", now, logger, spec.what, "could not be upgraded");
      return undefined;
    }
  }
  const parsed = spec.parse(data);
  if (!parsed) {
    await setAside(file, "corrupt", now, logger, spec.what, "has the wrong shape");
    return undefined;
  }
  if (parsed.dropped > 0) {
    const copy = `${file}.dropped-${stamp(now())}`;
    await copyFile(file, copy);
    logger?.warn(
      { file, dropped: parsed.dropped, copy },
      `skipped ${parsed.dropped} invalid record(s) in the ${spec.what} file; the original is kept`,
    );
  }
  return parsed.value;
}

async function setAside(
  file: string,
  tag: string,
  now: () => Date,
  logger: Logger | undefined,
  what: string,
  why: string,
): Promise<void> {
  const aside = `${file}.${tag}-${stamp(now())}`;
  await rename(file, aside);
  logger?.warn(
    { file, aside },
    `the ${what} file ${why}; it was moved aside and Baton starts empty`,
  );
}

export async function saveVersioned(file: string, version: number, data: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify({ version, data }));
  await rename(tmp, file);
}

export function parseRecords<S extends z.ZodType>(
  schema: S,
  max: number,
): (data: unknown) => { value: z.infer<S>[]; dropped: number } | undefined {
  return (data) => {
    if (!Array.isArray(data)) return undefined;
    const value: z.infer<S>[] = [];
    let dropped = 0;
    for (const item of data) {
      const r = schema.safeParse(item);
      if (r.success && value.length < max) value.push(r.data);
      else dropped++;
    }
    return { value, dropped };
  };
}
