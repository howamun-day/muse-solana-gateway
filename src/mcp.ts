// Minimal stateless MCP server (Streamable HTTP transport, JSON responses
// only). Tools map 1:1 to the operations in operations.ts.

import { badRequest, toErrorResponse } from "./errors";
import { type OpContext, operations, operationsByName, validateArgs } from "./operations";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const LATEST_VERSION = SUPPORTED_VERSIONS[0]!;

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export const MCP_INSTRUCTIONS =
  "Solana memecoin trading gateway for one small, dedicated hot wallet. " +
  "You decide what to trade; the gateway provides market data and executes swaps via Jupiter within operator limits. " +
  "Start with get_policy and get_wallet. Always quote_swap before execute_swap and include a reason. " +
  "Funds cannot be withdrawn through this gateway — only swapped.";

/** Handle one JSON-RPC message. Returns null for notifications (HTTP 202). */
export async function handleMcpMessage(ctx: OpContext, msg: unknown, serverVersion: string): Promise<object | null> {
  // A JSON-RPC response or error sent by the client: acknowledge, nothing to do.
  if (isResponse(msg)) return null;
  if (!isRequest(msg)) return rpcError(null, -32600, "Invalid Request");
  const id = msg.id ?? null;
  const isNotification = msg.id === undefined;
  // Notifications never get a response and never execute tools.
  if (isNotification) return null;

  switch (msg.method) {
    case "initialize": {
      const requested = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return rpcResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : LATEST_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "muse-solana-gateway", version: serverVersion },
        instructions: MCP_INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, {
        tools: operations.map((op) => ({
          name: op.name,
          title: op.title,
          description: op.description,
          inputSchema: op.input,
          annotations: {
            readOnlyHint: !op.destructive,
            destructiveHint: !!op.destructive,
            openWorldHint: true,
          },
        })),
      });
    case "tools/call": {
      const name = msg.params?.name;
      const op = typeof name === "string" ? operationsByName.get(name) : undefined;
      if (!op) return rpcError(id, -32602, `Unknown tool: ${String(name)}`);
      const rawArgs = msg.params?.arguments ?? {};
      try {
        if (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs)) {
          throw badRequest("arguments must be an object");
        }
        const args = validateArgs(op.input, rawArgs as Record<string, unknown>, false);
        const result = await op.run(ctx, args);
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: result,
        });
      } catch (err) {
        // Tool failures are reported in-band so the model can read and react.
        const { body } = toErrorResponse(err);
        return rpcResult(id, { content: [{ type: "text", text: JSON.stringify(body) }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

function isResponse(m: unknown): boolean {
  if (typeof m !== "object" || m === null) return false;
  const o = m as Record<string, unknown>;
  return o.jsonrpc === "2.0" && o.method === undefined && ("result" in o || "error" in o);
}

function isRequest(m: unknown): m is JsonRpcRequest {
  return typeof m === "object" && m !== null && (m as JsonRpcRequest).jsonrpc === "2.0" && typeof (m as JsonRpcRequest).method === "string";
}

function rpcResult(id: JsonRpcRequest["id"], result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id: JsonRpcRequest["id"], code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
