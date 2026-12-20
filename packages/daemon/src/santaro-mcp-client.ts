import { spawn } from "node:child_process";
import type { AgentCommand } from "./agentlink.js";

type PendingRequest = { resolve(value: Record<string, unknown>): void; reject(error: Error): void };

/** Small stdio MCP client for the existing Santaro router; no shell command is passed remotely. */
export class SantaroMcpClient {
  readonly #child;
  readonly #pending = new Map<number, PendingRequest>();
  #nextId = 1;
  #buffer = "";
  #stderr = "";
  #closed = false;

  constructor(command: AgentCommand, env: NodeJS.ProcessEnv = process.env) {
    this.#child = spawn(command.command, command.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...env, ...command.env },
    });
    this.#child.stdout.setEncoding("utf8").on("data", (chunk: string) => this.#read(chunk));
    this.#child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-4000);
    });
    this.#child.once("error", (error) => this.#fail(error));
    this.#child.once("close", (code) =>
      this.#fail(new Error(this.#stderr || `Santaro exited with code ${code ?? "unknown"}.`)),
    );
  }

  async initialize(signal?: AbortSignal) {
    const response = await this.#request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "Baton remote worker", version: "1.0.1" },
      },
      signal,
    );
    if (response.error) throw new Error(readMcpError(response.error));
    this.#notify("notifications/initialized", {});
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    return this.#request("tools/call", { name, arguments: args }, signal);
  }

  close(kill = false) {
    if (this.#closed) return;
    this.#closed = true;
    for (const item of this.#pending.values())
      item.reject(new Error("Santaro request was cancelled."));
    this.#pending.clear();
    if (kill) this.#child.kill();
    else this.#child.stdin.end();
  }

  #request(method: string, params: Record<string, unknown>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const id = this.#nextId++;
    const message = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const abort = () => {
        this.#pending.delete(id);
        reject(new Error("Santaro request was cancelled."));
      };
      const cleanup = () => signal?.removeEventListener("abort", abort);
      this.#pending.set(id, {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.#child.stdin.write(`${message}\n`, (error) => {
        if (!error) return;
        this.#pending.delete(id);
        cleanup();
        reject(error);
      });
    });
  }

  #notify(method: string, params: Record<string, unknown>) {
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  #read(chunk: string) {
    this.#buffer = (this.#buffer + chunk).slice(-4_000_000);
    const lines = this.#buffer.split(/\r?\n/);
    this.#buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof message !== "object" || message === null || !("id" in message)) continue;
      const id = (message as { id?: unknown }).id;
      if (typeof id !== "number") continue;
      const pending = this.#pending.get(id);
      if (!pending) continue;
      this.#pending.delete(id);
      pending.resolve(message as Record<string, unknown>);
    }
  }

  #fail(error: Error) {
    for (const item of this.#pending.values()) item.reject(error);
    this.#pending.clear();
  }
}

export function mcpPayload(response: Record<string, unknown>): Record<string, unknown> {
  if (response.error) throw new Error(readMcpError(response.error));
  const result = response.result;
  if (typeof result !== "object" || result === null)
    throw new Error("Santaro returned an invalid MCP result.");
  const structured = (result as Record<string, unknown>).structuredContent;
  if (typeof structured === "object" && structured !== null)
    return structured as Record<string, unknown>;
  const content = (result as { content?: unknown }).content;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const text = (block as { text?: unknown }).text;
      if (typeof text !== "string") continue;
      try {
        const parsed: unknown = JSON.parse(text);
        if (typeof parsed === "object" && parsed !== null) return parsed as Record<string, unknown>;
      } catch {}
    }
  }
  return result as Record<string, unknown>;
}

function readMcpError(error: unknown) {
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  return typeof error === "string" ? error : "Santaro returned an MCP error.";
}
