import { CanvasKey, CanvasPoint, type CanvasPositions } from "@baton/core";
import type { Logger } from "pino";
import { loadVersioned, saveVersioned, type VersionedSpec } from "./versioned-file.js";

export const CANVAS_FILE: VersionedSpec<CanvasPositions> = {
  what: "canvas",
  version: 1,
  migrations: [(data) => data],
  parse: (data) => {
    if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
    const value: CanvasPositions = {};
    let dropped = 0;
    for (const [key, point] of Object.entries(data)) {
      const k = CanvasKey.safeParse(key);
      const p = CanvasPoint.safeParse(point);
      if (k.success && p.success) value[k.data] = p.data;
      else dropped++;
    }
    return { value, dropped };
  },
};

export const MAX_CANVAS_NODES = 5000;

export class CanvasStore {
  readonly #positions = new Map<string, { x: number; y: number }>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #saving: Promise<void> = Promise.resolve();

  constructor(readonly options: { file?: string; logger?: Logger; saveDelayMs?: number } = {}) {}

  async load(): Promise<void> {
    const file = this.options.file;
    if (file === undefined) return;
    const positions = await loadVersioned(file, CANVAS_FILE, this.options.logger);
    if (positions) this.set(positions);
  }

  all(): CanvasPositions {
    return Object.fromEntries(this.#positions);
  }

  has(key: string): boolean {
    return this.#positions.has(key);
  }

  get size(): number {
    return this.#positions.size;
  }

  set(moved: CanvasPositions): CanvasPositions {
    const changed: CanvasPositions = {};
    for (const [key, p] of Object.entries(moved)) {
      const prev = this.#positions.get(key);
      if (prev && prev.x === p.x && prev.y === p.y) continue;
      this.#positions.delete(key);
      this.#positions.set(key, { x: p.x, y: p.y });
      changed[key] = { x: p.x, y: p.y };
    }
    while (this.#positions.size > MAX_CANVAS_NODES) {
      const oldest = this.#positions.keys().next().value;
      if (oldest === undefined) break;
      this.#positions.delete(oldest);
    }
    if (Object.keys(changed).length > 0) this.#scheduleSave();
    return changed;
  }

  remove(keys: readonly string[]): string[] {
    const removed = keys.filter((k) => this.#positions.delete(k));
    if (removed.length > 0) this.#scheduleSave();
    return removed;
  }

  async flush(): Promise<void> {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#save();
    }
    await this.#saving;
  }

  #scheduleSave(): void {
    if (this.options.file === undefined || this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#save();
    }, this.options.saveDelayMs ?? 500);
    this.#timer.unref?.();
  }

  #save(): void {
    const file = this.options.file;
    if (file === undefined) return;
    const data = this.all();
    this.#saving = this.#saving.then(async () => {
      try {
        await saveVersioned(file, CANVAS_FILE.version, data);
      } catch (err) {
        this.options.logger?.warn({ err, file }, "could not save the canvas file");
      }
    });
  }
}
