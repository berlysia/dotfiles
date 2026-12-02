export const MCP_MAX_LINE_BYTES = 1_048_576;
export const MCP_MAX_JSON_DEPTH = 16;
export const MCP_MAX_PENDING_REQUESTS = 16;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_SERVER_INFO = {
  name: "agent-knowledge",
  version: "0.1.0",
} as const;

export type JsonRpcId = string | number | null;

export type JsonRpcRequestMessage = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

export type JsonRpcSuccessResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
};

export type JsonRpcErrorResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export type FramedLine =
  | { ok: true; line: string }
  | { ok: false; errorCode: -32600 | -32700; message: string };

export class JsonRpcProtocolError extends Error {
  readonly code: number;

  constructor(code: number, message: string) {
    super(message);
    this.name = "JsonRpcProtocolError";
    this.code = code;
  }
}

export class JsonRpcLineFramer {
  private chunks: Uint8Array[] = [];
  private bufferedBytes = 0;
  private skippingOversized = false;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });

  private decodeLineBytes(bytes: Uint8Array): FramedLine | null {
    const trimmedBytes =
      bytes.byteLength > 0 && bytes[bytes.byteLength - 1] === 0x0d
        ? bytes.subarray(0, bytes.byteLength - 1)
        : bytes;

    if (trimmedBytes.byteLength > MCP_MAX_LINE_BYTES) {
      return {
        ok: false,
        errorCode: -32600,
        message: "Request line exceeds 1 MiB limit",
      };
    }

    let text: string;
    try {
      text = this.decoder.decode(trimmedBytes);
    } catch {
      return {
        ok: false,
        errorCode: -32700,
        message: "Invalid UTF-8 byte sequence in JSON-RPC request",
      };
    }

    if (text.trim().length === 0) {
      return null;
    }
    return { ok: true, line: text };
  }

  private drainBufferedBytes(tail?: Uint8Array): Uint8Array {
    const total = this.bufferedBytes + (tail?.byteLength ?? 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of this.chunks) {
      out.set(part, offset);
      offset += part.byteLength;
    }
    if (tail !== undefined && tail.byteLength > 0) {
      out.set(tail, offset);
    }
    this.chunks = [];
    this.bufferedBytes = 0;
    return out;
  }

  push(chunk: Uint8Array): FramedLine[] {
    const results: FramedLine[] = [];
    let offset = 0;

    while (offset < chunk.byteLength) {
      if (this.skippingOversized) {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          offset = chunk.byteLength;
          break;
        }
        this.skippingOversized = false;
        offset = nlIdx + 1;
        continue;
      }

      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const slice = chunk.subarray(offset);
        const totalWithoutNl = this.bufferedBytes + slice.byteLength;
        const maxPossibleWithCr =
          slice.byteLength > 0 && slice[slice.byteLength - 1] === 0x0d
            ? MCP_MAX_LINE_BYTES + 1
            : MCP_MAX_LINE_BYTES;
        if (totalWithoutNl > maxPossibleWithCr) {
          this.chunks = [];
          this.bufferedBytes = 0;
          this.skippingOversized = true;
          results.push({
            ok: false,
            errorCode: -32600,
            message: "Request line exceeds 1 MiB limit",
          });
        } else if (slice.byteLength > 0) {
          // Copy slice because callers may reuse underlying chunk buffers
          const copy = new Uint8Array(slice.byteLength);
          copy.set(slice);
          this.chunks.push(copy);
          this.bufferedBytes += copy.byteLength;
        }
        break;
      }

      const segment = chunk.subarray(offset, nlIdx);
      const lineBytes = this.drainBufferedBytes(segment);
      offset = nlIdx + 1;

      const decoded = this.decodeLineBytes(lineBytes);
      if (decoded !== null) {
        results.push(decoded);
      }
    }

    return results;
  }

  flush(): FramedLine[] {
    if (this.skippingOversized) {
      this.skippingOversized = false;
      this.chunks = [];
      this.bufferedBytes = 0;
      return [];
    }
    if (this.bufferedBytes === 0) return [];
    const lineBytes = this.drainBufferedBytes();
    const decoded = this.decodeLineBytes(lineBytes);
    return decoded !== null ? [decoded] : [];
  }
}

export function assertMaxJsonDepth(
  value: unknown,
  maxDepth: number = MCP_MAX_JSON_DEPTH,
): void {
  if (value === null || typeof value !== "object") return;
  const stack: Array<{ node: object; depth: number }> = [
    { node: value, depth: 1 },
  ];

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    if (current.depth > maxDepth) {
      throw new JsonRpcProtocolError(
        -32600,
        `JSON nesting exceeds maximum depth of ${maxDepth}`,
      );
    }

    const children = Array.isArray(current.node)
      ? current.node
      : Object.values(current.node);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      if (child !== null && typeof child === "object") {
        const nextDepth = current.depth + 1;
        if (nextDepth > maxDepth) {
          throw new JsonRpcProtocolError(
            -32600,
            `JSON nesting exceeds maximum depth of ${maxDepth}`,
          );
        }
        stack.push({ node: child, depth: nextDepth });
      }
    }
  }
}

export function parseJsonRpcMessage(line: string): JsonRpcRequestMessage {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new JsonRpcProtocolError(-32700, "Parse error: invalid JSON");
  }

  assertMaxJsonDepth(parsed, MCP_MAX_JSON_DEPTH);

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new JsonRpcProtocolError(
      -32600,
      "Invalid Request: expected JSON object",
    );
  }

  const obj = parsed as Record<string, unknown>;
  if (
    obj.jsonrpc !== "2.0" ||
    typeof obj.method !== "string" ||
    obj.method === ""
  ) {
    throw new JsonRpcProtocolError(
      -32600,
      "Invalid Request: jsonrpc '2.0' and non-empty method are required",
    );
  }

  let id: JsonRpcId | undefined;
  if ("id" in obj) {
    const rawId = obj.id;
    if (
      rawId !== null &&
      typeof rawId !== "string" &&
      (typeof rawId !== "number" || !Number.isFinite(rawId))
    ) {
      throw new JsonRpcProtocolError(
        -32600,
        "Invalid Request: id must be string, finite number, or null",
      );
    }
    id = rawId;
  }

  let params: Record<string, unknown> | undefined;
  if ("params" in obj && obj.params !== undefined) {
    if (
      typeof obj.params !== "object" ||
      obj.params === null ||
      Array.isArray(obj.params)
    ) {
      throw new JsonRpcProtocolError(
        -32600,
        "Invalid Request: params must be an object",
      );
    }
    params = obj.params as Record<string, unknown>;
  }

  return {
    jsonrpc: "2.0",
    method: obj.method,
    ...(id !== undefined ? { id } : {}),
    ...(params !== undefined ? { params } : {}),
  };
}

export function makeJsonRpcError(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}
