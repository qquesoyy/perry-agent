import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { PerryEngine } from "../core/engine.js";
import {
  MCP_TOOL_DEFINITIONS,
  READ_ONLY_MCP_ACTIONS,
  WATCHER_MODE_MCP_ACTIONS,
  dispatchMcpTool,
} from "./tools.js";

const MCP_PROTOCOL_VERSION = "2024-11-05";
const SERVER_INFO = {
  name: "perry-agent",
  version: "0.1.0",
};

export interface StdioIo {
  input: Readable;
  output: Writable;
  error: Writable;
}

type JsonRpcId = string | number | null;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function jsonRpcResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    error: { code, message },
  });
}

export interface StdioMcpServerOptions {
  readOnly?: boolean;
  watcherMode?: boolean;
}

export class StdioMcpServer {
  private readonly engine: PerryEngine;
  private readonly io: StdioIo;
  private readonly readOnly: boolean;
  private readonly watcherMode: boolean;
  private started = false;
  private chain: Promise<void> = Promise.resolve();
  private closePromise: Promise<void> | null = null;

  constructor(engine: PerryEngine, io?: StdioIo, opts?: StdioMcpServerOptions) {
    this.engine = engine;
    this.io = io ?? {
      input: process.stdin,
      output: process.stdout,
      error: process.stderr,
    };
    this.readOnly = opts?.readOnly === true;
    this.watcherMode = opts?.watcherMode === true;
  }

  private logError(message: string): void {
    this.io.error.write(`[perry-mcp] ${message}\n`);
  }

  start(): void {
    if (this.started) return;
    this.started = true;

    const rl = createInterface({
      input: this.io.input,
      crlfDelay: Infinity,
    });

    rl.on("line", (line) => {
      this.chain = this.chain
        .then(async () => {
          const response = await this.handleMessage(line);
          if (response !== null) {
            this.io.output.write(`${response}\n`);
          }
        })
        .catch((err) => {
          this.logError(err instanceof Error ? err.message : String(err));
        });
    });

    rl.on("error", (err) => {
      this.logError(err instanceof Error ? err.message : String(err));
    });

    this.closePromise = new Promise<void>((resolve) => {
      rl.once("close", () => {
        void this.chain.finally(resolve);
      });
    });
  }

  async waitForClose(): Promise<void> {
    if (this.closePromise) {
      await this.closePromise;
    }
  }

  async handleMessage(rawLine: string): Promise<string | null> {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.logError("Failed to parse incoming JSON-RPC message");
      return jsonRpcError(null, -32700, "Parse error");
    }

    if (!isPlainObject(parsed)) {
      return jsonRpcError(null, -32600, "Invalid Request");
    }

    const hasId = Object.prototype.hasOwnProperty.call(parsed, "id") && parsed.id !== undefined;
    const id: JsonRpcId = hasId && isValidId(parsed.id) ? parsed.id : null;

    if (
      parsed.jsonrpc !== "2.0" ||
      typeof parsed.method !== "string" ||
      parsed.method.length === 0 ||
      (hasId && !isValidId(parsed.id))
    ) {
      return jsonRpcError(id, -32600, "Invalid Request");
    }

    // JSON-RPC notifications omit `id` and must receive no response.
    if (!hasId) {
      return null;
    }

    const method = parsed.method;
    const params = parsed.params;

    if (params !== undefined && !isPlainObject(params)) {
      return jsonRpcError(id, -32602, "Invalid params: expected object");
    }

    switch (method) {
      case "initialize":
        return jsonRpcResult(id, {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        });

      case "ping":
        return jsonRpcResult(id, {});

      case "tools/list": {
        const allowedTools = this.readOnly
          ? READ_ONLY_MCP_ACTIONS
          : this.watcherMode
            ? WATCHER_MODE_MCP_ACTIONS
            : null;
        const tools = allowedTools
          ? MCP_TOOL_DEFINITIONS.filter((tool) =>
              Object.hasOwn(allowedTools, tool.name)
            )
          : MCP_TOOL_DEFINITIONS;
        return jsonRpcResult(id, { tools });
      }

      case "tools/call": {
        const toolName = params?.name;
        if (typeof toolName !== "string" || toolName.trim().length === 0) {
          return jsonRpcError(id, -32602, "Invalid params: tool name must be a non-empty string");
        }
        const toolArgs = params?.arguments === undefined ? {} : params.arguments;
        try {
          const result = await dispatchMcpTool(
            this.engine,
            toolName,
            toolArgs as Record<string, unknown>,
            { readOnly: this.readOnly, watcherMode: this.watcherMode }
          );
          return jsonRpcResult(id, {
            content: [{ type: "text", text: JSON.stringify(result) }],
            isError: false,
          });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.logError(`Tool error (${toolName}): ${message}`);
          return jsonRpcResult(id, {
            content: [{ type: "text", text: message }],
            isError: true,
          });
        }
      }

      default:
        return jsonRpcError(id, -32601, `Method not found: ${method}`);
    }
  }
}
