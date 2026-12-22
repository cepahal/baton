import { z } from "zod";

export const NOTE_ID_PATTERN = /^n[0-9a-z]{10}$/;
export const NoteId = z.string().regex(NOTE_ID_PATTERN);
export type NoteId = z.infer<typeof NoteId>;

export const NOTE_TEXT_MAX = 20_000;
export const NOTE_FILES_MAX = 12;
export const NOTE_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const NOTES_MAX = 500;

export const NoteColor = z.enum(["yellow", "pink", "orange", "blue"]);
export type NoteColor = z.infer<typeof NoteColor>;

export const BlobId = z.string().regex(/^[0-9a-f]{64}$/);
export type BlobId = z.infer<typeof BlobId>;

export const NoteFile = z.object({
  sha256: BlobId,
  name: z.string().min(1).max(200),
  mime: z.string().max(100),
  size: z.number().int().min(0).max(NOTE_FILE_MAX_BYTES),
});
export type NoteFile = z.infer<typeof NoteFile>;

const coord = z.number().finite().min(-1e6).max(1e6);

export const Note = z.object({
  id: NoteId,
  sessionId: z.string().min(1).max(1024).optional(),
  canvas: z.string().min(1).max(1024).optional(),
  x: coord,
  y: coord,
  color: NoteColor,
  text: z.string().max(NOTE_TEXT_MAX),
  files: z.array(NoteFile).max(NOTE_FILES_MAX),
  author: z.string().min(1).max(64).optional(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type Note = z.infer<typeof Note>;

export const NotesFile = z.array(Note).max(NOTES_MAX);

export const NoteCreate = z.object({
  sessionId: z.string().min(1).max(1024).optional(),
  canvas: z.string().min(1).max(1024).optional(),
  x: coord,
  y: coord,
  color: NoteColor,
  text: z.string().max(NOTE_TEXT_MAX).optional(),
  author: z.string().trim().min(1).max(64).optional(),
});
export type NoteCreate = z.infer<typeof NoteCreate>;

export const NotePatch = z
  .object({
    x: coord,
    y: coord,
    color: NoteColor,
    text: z.string().max(NOTE_TEXT_MAX),
    files: z.array(NoteFile).max(NOTE_FILES_MAX),
  })
  .partial()
  .strict();
export type NotePatch = z.infer<typeof NotePatch>;

export const NoteResponse = z.object({ note: Note });
export type NoteResponse = z.infer<typeof NoteResponse>;
export const NotesResponse = z.object({ notes: z.array(Note) });
export type NotesResponse = z.infer<typeof NotesResponse>;

export const BlobResponse = z.object({
  sha256: BlobId,
  size: z.number().int().min(0),
  image: z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]).optional(),
});
export type BlobResponse = z.infer<typeof BlobResponse>;

const INLINE_IMAGES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function isInlineImage(mime: string): boolean {
  return INLINE_IMAGES.has(mime.toLowerCase());
}

export function isPreviewableText(mime: string, name: string): boolean {
  const m = mime.toLowerCase();
  if (m === "text/html" || m === "image/svg+xml") return false;
  if (m.startsWith("text/") || m === "application/json") return true;
  return /\.(md|txt|json|ya?ml|csv|log|toml|ts|tsx|js|py|rs|go|java|sql|sh)$/i.test(name);
}

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  let out = [...base]
    .map((c) => ((c.codePointAt(0) ?? 0) < 32 ? "_" : c))
    .join("")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "")
    .slice(0, 120);
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(out)) out = `_${out}`;
  return out === "" ? "file" : out;
}
