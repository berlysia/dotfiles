import type { Readable } from "node:stream";
import type { CallerFacts } from "../core/caller.ts";
import { sanitizeUntrustedText } from "../core/output-frame.ts";
import { KnowledgeError, type VaultMutationResult } from "../core/types.ts";
import type {
  ForFilesKnowledgeResult,
  GetKnowledgeNoteResult,
  GetStaleReportResult,
  SearchKnowledgeResult,
} from "../storage/search.ts";
import {
  JsonRpcLineFramer,
  JsonRpcProtocolError,
  MCP_MAX_PENDING_REQUESTS,
  MCP_PROTOCOL_VERSION,
  MCP_SERVER_INFO,
  makeJsonRpcError,
  parseJsonRpcMessage,
  type FramedLine,
  type JsonRpcErrorResponse,
  type JsonRpcId,
  type JsonRpcRequestMessage,
  type JsonRpcSuccessResponse,
} from "./protocol.ts";
import {
  MCP_TOOL_DEFINITIONS,
  parseForFilesToolArgs,
  parseGetToolArgs,
  parseSearchToolArgs,
  parseStaleReportToolArgs,
  parseVerifyToolArgs,
  parseWriteToolArgs,
  type ValidatedForFilesArgs,
  type ValidatedGetArgs,
  type ValidatedSearchArgs,
  type ValidatedStaleReportArgs,
  type ValidatedVerifyArgs,
  type ValidatedWriteArgs,
} from "./tools.ts";

// Hardcoded MCP channel caller so global/ write protection can never be weakened externally.
const MCP_CALLER_FACTS: CallerFacts = {
  channel: "mcp",
  stdinIsTty: false,
  stdoutIsTty: false,
  envNames: [],
  processChain: { ok: false, reason: "mcp-channel" },
  platform: process.platform,
};

export type McpServerDeps = {
  search: (args: ValidatedSearchArgs) => Promise<SearchKnowledgeResult>;
  forFiles: (args: ValidatedForFilesArgs) => Promise<ForFilesKnowledgeResult>;
  get: (args: ValidatedGetArgs) => Promise<GetKnowledgeNoteResult>;
  write: (
    args: ValidatedWriteArgs,
    caller: CallerFacts,
  ) => Promise<VaultMutationResult>;
  verify: (
    args: ValidatedVerifyArgs,
    caller: CallerFacts,
  ) => Promise<VaultMutationResult>;
  staleReport: (
    args: ValidatedStaleReportArgs,
  ) => Promise<GetStaleReportResult>;
};

export type McpStreams = {
  stdin: Pick<Readable, "on" | "pause" | "resume">;
  stdout: { write(chunk: string): unknown };
  stderr?: { write(chunk: string): unknown };
  maxPending?: number;
};

type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

function sanitizeMutationResult(res: VaultMutationResult): VaultMutationResult {
  const cleanError =
    res.indexError !== undefined
      ? sanitizeUntrustedText(res.indexError, { allowNewlines: false })
      : undefined;
  return {
    committed: true,
    commitSha: sanitizeUntrustedText(res.commitSha, { allowNewlines: false }),
    id: sanitizeUntrustedText(res.id, { allowNewlines: false }),
    relPath: sanitizeUntrustedText(res.relPath, { allowNewlines: false }),
    ...(res.archivedRelPath !== undefined
      ? {
          archivedRelPath: sanitizeUntrustedText(res.archivedRelPath, {
            allowNewlines: false,
          }),
        }
      : {}),
    indexUpdated: res.indexUpdated,
    ...(cleanError !== undefined ? { indexError: cleanError } : {}),
  };
}

function toolBusinessError(error: KnowledgeError): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
  structuredContent: {
    error: { code: string; exitCode: number; message: string };
  };
} {
  const cleanMessage = sanitizeUntrustedText(error.message, {
    allowNewlines: false,
  });
  return {
    isError: true,
    content: [{ type: "text", text: `[${error.code}] ${cleanMessage}` }],
    structuredContent: {
      error: {
        code: sanitizeUntrustedText(error.code, { allowNewlines: false }),
        exitCode: error.exitCode,
        message: cleanMessage,
      },
    },
  };
}

async function callMcpTool(
  deps: McpServerDeps,
  toolName: string,
  rawArgs: unknown,
): Promise<unknown> {
  try {
    switch (toolName) {
      case "knowledge_search": {
        const args = parseSearchToolArgs(rawArgs);
        const res = await deps.search(args);
        return {
          content: [{ type: "text", text: res.framedText }],
          structuredContent: {
            nonce: res.nonce,
            untrustedDataFramed: true,
            total: res.total,
            items: res.items,
          },
        };
      }
      case "knowledge_for_files": {
        const args = parseForFilesToolArgs(rawArgs);
        const res = await deps.forFiles(args);
        return {
          content: [{ type: "text", text: res.framedText }],
          structuredContent: {
            nonce: res.nonce,
            untrustedDataFramed: true,
            total: res.total,
            items: res.items,
          },
        };
      }
      case "knowledge_get": {
        const args = parseGetToolArgs(rawArgs);
        const res = await deps.get(args);
        return {
          content: [{ type: "text", text: res.framedText }],
          structuredContent: {
            nonce: res.nonce,
            untrustedDataFramed: true,
            id: res.id,
            title: res.title,
            scope: res.scope,
            category: res.category,
            status: res.status,
            decayProfile: res.decayProfile,
            created: res.created,
            updated: res.updated,
            verifiedAt: res.verifiedAt,
            relPath: res.relPath,
            contentHash: res.contentHash,
            tags: res.tags,
            relatedTargets: res.relatedTargets,
            outgoingLinks: res.outgoingLinks,
            incomingLinks: res.incomingLinks,
            ...(res.retiredReason !== undefined
              ? { retiredReason: res.retiredReason }
              : {}),
            ...(res.supersededBy !== undefined
              ? { supersededBy: res.supersededBy }
              : {}),
            ...(res.supersededRedirect !== undefined
              ? { supersededRedirect: res.supersededRedirect }
              : {}),
            framedBody: res.framedBody,
          },
        };
      }
      case "knowledge_write": {
        const args = parseWriteToolArgs(rawArgs);
        const rawRes = await deps.write(args, MCP_CALLER_FACTS);
        const res = sanitizeMutationResult(rawRes);
        return {
          content: [
            {
              type: "text",
              text: `${res.id} -> ${res.relPath} (commit=${res.commitSha}, indexUpdated=${String(res.indexUpdated)})`,
            },
          ],
          structuredContent: res,
        };
      }
      case "knowledge_verify": {
        const args = parseVerifyToolArgs(rawArgs);
        const rawRes = await deps.verify(args, MCP_CALLER_FACTS);
        const res = sanitizeMutationResult(rawRes);
        return {
          content: [
            {
              type: "text",
              text: `verified ${res.id} (commit=${res.commitSha}, indexUpdated=${String(res.indexUpdated)})`,
            },
          ],
          structuredContent: res,
        };
      }
      case "knowledge_stale_report": {
        const args = parseStaleReportToolArgs(rawArgs);
        const res = await deps.staleReport(args);
        return {
          content: [{ type: "text", text: res.framedText }],
          structuredContent: {
            nonce: res.nonce,
            untrustedDataFramed: true,
            total: res.total,
            items: res.items,
          },
        };
      }
      default:
        throw new JsonRpcProtocolError(-32602, `Unknown tool: ${toolName}`);
    }
  } catch (error) {
    if (error instanceof JsonRpcProtocolError) {
      throw error;
    }
    if (error instanceof KnowledgeError) {
      return toolBusinessError(error);
    }
    throw new JsonRpcProtocolError(
      -32603,
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function createMcpDispatcher(deps: McpServerDeps): {
  dispatchMessage: (
    msg: JsonRpcRequestMessage,
  ) => Promise<JsonRpcResponse | null>;
  dispatchLine: (line: string) => Promise<JsonRpcResponse | null>;
} {
  const dispatchMessage = async (
    msg: JsonRpcRequestMessage,
  ): Promise<JsonRpcResponse | null> => {
    const isNotification = msg.id === undefined;
    if (msg.method === "notifications/initialized" || isNotification) {
      return null;
    }

    const id = msg.id as JsonRpcId;
    try {
      if (msg.method === "initialize") {
        const clientVersion =
          typeof msg.params?.protocolVersion === "string"
            ? msg.params.protocolVersion
            : MCP_PROTOCOL_VERSION;
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: clientVersion,
            capabilities: { tools: {} },
            serverInfo: MCP_SERVER_INFO,
          },
        };
      }
      if (msg.method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }
      if (msg.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOL_DEFINITIONS },
        };
      }
      if (msg.method === "tools/call") {
        const toolName = msg.params?.name;
        if (typeof toolName !== "string" || toolName.length === 0) {
          return makeJsonRpcError(
            id,
            -32602,
            "Invalid params: tools/call requires string 'name'",
          );
        }
        const toolResult = await callMcpTool(
          deps,
          toolName,
          msg.params?.arguments,
        );
        return { jsonrpc: "2.0", id, result: toolResult };
      }
      return makeJsonRpcError(id, -32601, `Method not found: ${msg.method}`);
    } catch (error) {
      if (error instanceof JsonRpcProtocolError) {
        return makeJsonRpcError(id, error.code, error.message);
      }
      return makeJsonRpcError(
        id,
        -32603,
        error instanceof Error ? error.message : String(error),
      );
    }
  };

  const dispatchLine = async (
    line: string,
  ): Promise<JsonRpcResponse | null> => {
    let msg: JsonRpcRequestMessage;
    try {
      msg = parseJsonRpcMessage(line);
    } catch (error) {
      if (error instanceof JsonRpcProtocolError) {
        return makeJsonRpcError(null, error.code, error.message);
      }
      return makeJsonRpcError(null, -32600, "Invalid JSON-RPC request");
    }
    return await dispatchMessage(msg);
  };

  return { dispatchMessage, dispatchLine };
}

function tryExtractRequestId(frame: FramedLine): {
  hasId: boolean;
  id: JsonRpcId;
} {
  if (!frame.ok) return { hasId: true, id: null };
  try {
    const parsed = parseJsonRpcMessage(frame.line);
    if (parsed.id === undefined) return { hasId: false, id: null };
    return { hasId: true, id: parsed.id };
  } catch {
    return { hasId: true, id: null };
  }
}

export async function runStdioMcpServer(
  deps: McpServerDeps,
  streams: McpStreams = {
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
  },
): Promise<void> {
  const { dispatchLine } = createMcpDispatcher(deps);
  const framer = new JsonRpcLineFramer();
  const maxPending = streams.maxPending ?? MCP_MAX_PENDING_REQUESTS;
  const queue: FramedLine[] = [];
  let inFlight = false;
  let ended = false;

  const writeResponse = (resp: JsonRpcResponse) => {
    streams.stdout.write(`${JSON.stringify(resp)}\n`);
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const maybeFinish = () => {
      if (!settled && ended && !inFlight && queue.length === 0) {
        settled = true;
        resolve();
      }
    };

    const drainQueue = () => {
      if (inFlight) return;
      const next = queue.shift();
      if (!next) {
        if (!ended) {
          streams.stdin.resume();
        }
        maybeFinish();
        return;
      }

      inFlight = true;
      streams.stdin.pause();

      void (async () => {
        try {
          if (!next.ok) {
            writeResponse(makeJsonRpcError(null, next.errorCode, next.message));
          } else {
            const resp = await dispatchLine(next.line);
            if (resp !== null) {
              writeResponse(resp);
            }
          }
        } catch (error) {
          streams.stderr?.write(
            `agent-knowledge mcp error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          writeResponse(
            makeJsonRpcError(null, -32603, "Internal server error"),
          );
        } finally {
          inFlight = false;
          drainQueue();
        }
      })();
    };

    const enqueueFrames = (frames: readonly FramedLine[]) => {
      for (const frame of frames) {
        if (queue.length >= maxPending) {
          const { hasId, id } = tryExtractRequestId(frame);
          if (hasId) {
            writeResponse(
              makeJsonRpcError(
                id,
                -32001,
                "Server overloaded: pending request queue limit exceeded",
              ),
            );
          }
          continue;
        }
        queue.push(frame);
      }
      if (queue.length > 0 && !inFlight) {
        drainQueue();
      }
    };

    streams.stdin.on("data", (rawChunk: unknown) => {
      try {
        const bytes =
          rawChunk instanceof Uint8Array
            ? rawChunk
            : Buffer.from(String(rawChunk), "utf8");
        enqueueFrames(framer.push(bytes));
      } catch (error) {
        streams.stderr?.write(
          `agent-knowledge mcp stream error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
    });

    streams.stdin.on("end", () => {
      ended = true;
      enqueueFrames(framer.flush());
      maybeFinish();
    });

    streams.stdin.on("error", (err: unknown) => {
      if (!settled) {
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}
