function cut(text: string, limit: number, keep: number): string {
  let count = 0;
  let end = 0;
  for (const ch of text) {
    if (count === limit) return `${text.slice(0, end)}…`;
    count++;
    if (count <= keep) end += ch.length;
  }
  return text;
}

export const cutChars = (text: string, max: number): string => cut(text, max, max - 1);

export const keepChars = (text: string, n: number): string => cut(text, n, n);

export function utf8Length(text: string): number {
  let n = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

export function truncateBytes(text: string, maxBytes: number): string {
  if (text.length * 3 <= maxBytes) return text;
  const total = utf8Length(text);
  if (total <= maxBytes) return text;

  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const n = utf8Length(ch);
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return `${text.slice(0, end)}… [truncated, ${total} bytes total]`;
}
