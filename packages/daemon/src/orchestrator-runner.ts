import { extname } from "node:path";
import type { AgentChoiceData } from "@baton/core";
import { mcpServerConfig, tomlArray, tomlInlineTable, tomlString } from "./agent-catalog.js";
import type { AgentCommand } from "./agentlink.js";
import type { Run } from "./conversation-store.js";

export type RunnerFiles = {
  result: string;
  config: string;
  prompt: string;
};

export type LaunchPlan = {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  input: string;
  files: Array<{ path: string; contents: string }>;
  resultFile?: string;
};

const SANTARO_TOOLS = [
  "route_task",
  "wait_for_tasks",
  "get_task_status",
  "cancel_task",
  "get_usage_report",
  "run_local",
  "list_claims",
  "integrate_task",
];

const READ_ONLY_TOOLS = ["Read", "Glob", "Grep"];

const INHERITED_DELEGATION_STATE = [
  "SANTARO_CHAIN",
  "SANTARO_RECEIPT",
  "SANTARO_DEPTH",
  "SANTARO_WORKER_TASK",
  "SANTARO_PARENT_BACKEND",
  "SANTARO_RELAY_CHILD",
  "SANTARO_ORCHESTRATOR_ID",
];

export function isCmdShim(command: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === "win32" && [".cmd", ".bat"].includes(extname(command).toLowerCase());
}

export function buildLaunchPlan(options: {
  run: Run;
  choice: AgentChoiceData;
  router: AgentCommand | undefined;
  instructions: string;
  message: string;
  command: string;
  files: RunnerFiles;
  extraServers?: Record<string, AgentCommand>;
  extraAllowedTools?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  versionWarning?: string;
}): LaunchPlan {
  const { run, choice, router, message, command, files } = options;
  const instructions = options.versionWarning
    ? `${options.versionWarning}\n\n${options.instructions}`
    : options.instructions;
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of INHERITED_DELEGATION_STATE) delete env[key];
  Object.assign(env, options.env, { MCP_TOOL_TIMEOUT: "660000" });
  const prompt = `${instructions}\n\nUser request:\n${message}`;
  const shim = isCmdShim(command, options.platform);
  const direct = run.orchestratorOnly;
  if (!direct && !router) throw new Error("Santaro is required for delegation.");
  const routing = direct || !router ? {} : { santaro: router };
  const extraServers = options.extraServers ?? {};
  const extraAllowedTools = options.extraAllowedTools ?? [];

  if (choice.backend === "claude-code") {
    const mcp = {
      mcpServers: {
        ...routing,
        ...extraServers,
      },
    };
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--settings",
      JSON.stringify({ showThinkingSummaries: true }),
      "--model",
      choice.model ?? "sonnet",
      "--effort",
      run.effort,
      run.resumed ? "--resume" : "--session-id",
      run.cliSession ?? run.id,
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify(mcp),
      ...(direct
        ? ["--permission-mode", "acceptEdits", "--disallowedTools", "Agent,Task"]
        : ["--tools", READ_ONLY_TOOLS.join(",")]),
    ];
    const allowed = [
      ...(direct
        ? []
        : [...SANTARO_TOOLS.map((name) => `mcp__santaro__${name}`), ...READ_ONLY_TOOLS]),
      ...extraAllowedTools,
    ];
    if (allowed.length) args.push("--allowedTools", allowed.join(","));
    if (!shim) args.push("--append-system-prompt", instructions);
    return { command, args, env, input: shim ? prompt : message, files: [] };
  }

  if (choice.backend === "codex") {
    for (const key of [
      "CODEX_WINDOWS_REGISTERED_CORE",
      "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY",
      "CODEX_THREAD_ID",
      "CODEX_SESSION_ID",
      "CODEX_MCP_PARENT_PID",
      "CODEX_MCP_PARENT_BINDING",
    ])
      delete env[key];
    const args = [
      "exec",
      "--json",
      "--sandbox",
      (options.platform ?? process.platform) === "win32" ? "danger-full-access" : "workspace-write",
      "--config",
      'approval_policy="never"',
      "--skip-git-repo-check",
      "--config",
      'model_reasoning_summary="detailed"',
      "--config",
      "features.unified_exec=false",
      "--config",
      "features.multi_agent=false",
      "--cd",
      run.cwd,
      "--output-last-message",
      files.result,
    ];
    if (choice.model) args.push("--model", choice.model);
    if (run.effort !== "default") {
      args.push("--config", `model_reasoning_effort=${tomlString(run.effort)}`);
    }
    args.push(
      ...(direct
        ? ["--config", 'mcp_servers.santaro={command="santaro-disabled",enabled=false}']
        : []),
      ...Object.entries({ ...routing, ...extraServers }).flatMap(([name, server]) => [
        "--config",
        `mcp_servers.${name}.command=${tomlString(server.command)}`,
        "--config",
        `mcp_servers.${name}.args=${tomlArray(server.args)}`,
        "--config",
        `mcp_servers.${name}.env=${tomlInlineTable(server.env)}`,
        "--config",
        `mcp_servers.${name}.enabled=true`,
        "--config",
        `mcp_servers.${name}.default_tools_approval_mode="approve"`,
        ...(name === "santaro"
          ? ["--config", `mcp_servers.${name}.enabled_tools=${tomlArray(SANTARO_TOOLS)}`]
          : []),
      ]),
    );
    if (run.externalSessionId) args.push("resume", run.externalSessionId, "-");
    else args.push("-");
    return { command, args, env, input: prompt, files: [], resultFile: files.result };
  }

  if (choice.backend === "amp") {
    const args = [
      "--mcp-config",
      JSON.stringify({
        ...routing,
        ...Object.fromEntries(
          Object.entries(extraServers).map(([name, server]) => [
            name,
            { command: server.command, args: server.args, env: server.env },
          ]),
        ),
      }),
    ];
    if (run.effort === "fast") args.push("--fast");
    args.push("-x");
    return { command, args, env, input: prompt, files: [] };
  }

  if (choice.backend === "opencode") {
    const config = JSON.stringify({
      mcp: {
        servers: {
          ...(direct || !router ? {} : { santaro: mcpServerConfig(router).santaro }),
          ...Object.fromEntries(
            Object.entries(extraServers).map(([name, server]) => [
              name,
              {
                type: "local",
                command: server.command,
                args: server.args,
                environment: server.env,
              },
            ]),
          ),
        },
      },
    });
    const args = ["run", "--format", "json", "--dir", run.cwd, "--title", run.title];
    if (choice.model) args.push("--model", choice.model);
    if (run.effort !== "default") args.push("--variant", run.effort);
    if (run.externalSessionId) args.push("--session", run.externalSessionId);
    args.push("--file", files.prompt, "Use the attached file as the complete task.");
    env.OPENCODE_CONFIG = files.config;
    return {
      command,
      args,
      env,
      input: "",
      files: [
        { path: files.config, contents: config },
        { path: files.prompt, contents: prompt },
      ],
    };
  }

  if (choice.backend === "antigravity") {
    const args = ["-p", "--output-format", "text"];
    if (choice.model) args.push("--model", choice.model);
    if (run.effort !== "default") args.push("--effort", run.effort);
    if (run.externalSessionId) args.push("--conversation", run.externalSessionId);
    return {
      command,
      args,
      env,
      input: direct
        ? prompt
        : `${prompt}\n\nUse the Santaro MCP server configured for this Antigravity CLI.`,
      files: [],
    };
  }

  const args = [
    "-p",
    "--output-format",
    "text",
    "--workspace",
    run.cwd,
    "--trust",
    ...(direct ? [] : ["--approve-mcps"]),
    "--force",
  ];
  if (choice.model) args.push("--model", choice.model);
  if (shim) {
    args.push(
      direct
        ? "Read " + files.prompt + " and follow it as the complete task."
        : `Use the Santaro MCP server configured for this Cursor workspace. Read ${files.prompt} and follow it as the complete task.`,
    );
    return { command, args, env, input: "", files: [{ path: files.prompt, contents: prompt }] };
  }
  args.push(
    direct
      ? prompt
      : `Use the Santaro MCP server configured for this Cursor workspace.\n\n${prompt}`,
  );
  return { command, args, env, input: "", files: [] };
}

export function finalReply(
  backend: AgentChoiceData["backend"],
  stdout: string,
  resultFile?: string,
) {
  if (backend === "claude-code") {
    const parsed = claudeResult(stdout);
    if (!parsed) return { reply: stdout.trim() };
    return parsed.is_error === true
      ? {
          reply: "",
          error: typeof parsed.result === "string" ? parsed.result : "The agent returned an error.",
        }
      : { reply: typeof parsed.result === "string" ? parsed.result : stdout.trim() };
  }
  if (backend === "codex") {
    if (resultFile?.trim()) return { reply: resultFile.trim() };
    let reply = "";
    for (const line of stdout.split(/\r?\n/)) {
      try {
        const event = JSON.parse(line) as Record<string, unknown>;
        const item = asObject(event.item);
        if (
          event.type === "item.completed" &&
          item?.type === "agent_message" &&
          typeof item.text === "string"
        ) {
          reply = item.text;
        }
      } catch {}
    }
    return { reply: reply.trim() || stdout.trim() };
  }
  if (backend !== "opencode") return { reply: stdout.trim() };

  let reply = "";
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const properties = asObject(event.properties) ?? event;
      const part = asObject(properties.part);
      const text =
        (typeof part?.text === "string" ? part.text : undefined) ??
        (typeof properties.text === "string" ? properties.text : undefined) ??
        (typeof properties.delta === "string" ? properties.delta : undefined);
      if (
        text &&
        (part?.type === "text" || event.type === "text" || event.type === "message.part.updated")
      ) {
        reply += text;
      }
    } catch {
      if (!reply && !line.startsWith("{")) reply = line;
    }
  }
  return { reply: reply.trim() || stdout.trim() };
}

function claudeResult(stdout: string) {
  for (const line of stdout.trim().split(/\r?\n/).reverse()) {
    try {
      const event = asObject(JSON.parse(line) as unknown);
      if (event && ("result" in event || event.is_error === true)) return event;
    } catch {}
  }
  return undefined;
}

export function externalSessionId(backend: AgentChoiceData["backend"], stdout: string) {
  for (const line of stdout.split(/\r?\n/)) {
    try {
      const event = JSON.parse(line) as Record<string, unknown>;
      const properties = asObject(event.properties) ?? event;
      if (backend === "codex" && event.type === "thread.started") {
        const id = properties.thread_id ?? properties.threadId;
        if (typeof id === "string") return id;
      }
      if (backend === "opencode") {
        const id = properties.sessionID ?? properties.sessionId ?? properties.session_id;
        if (typeof id === "string") return id;
      }
    } catch {}
  }
  return undefined;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
