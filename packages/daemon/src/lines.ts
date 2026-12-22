const LF = 0x0a;
const CR = 0x0d;

export class LineBuffer {
  #partial: Buffer = Buffer.alloc(0);

  get pendingBytes(): number {
    return this.#partial.length;
  }

  push(chunk: Buffer): string[] {
    const data = this.#partial.length > 0 ? Buffer.concat([this.#partial, chunk]) : chunk;
    const lines: string[] = [];
    let start = 0;
    for (let nl = data.indexOf(LF); nl !== -1; nl = data.indexOf(LF, start)) {
      const end = nl > start && data[nl - 1] === CR ? nl - 1 : nl;
      lines.push(data.toString("utf8", start, end));
      start = nl + 1;
    }
    this.#partial = Buffer.from(data.subarray(start));
    return lines;
  }

  reset(): void {
    this.#partial = Buffer.alloc(0);
  }
}
