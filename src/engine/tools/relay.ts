import { request } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ToolResult } from "../../types.js";
import { errorMessage } from "../../util/errors.js";
import type { RpcToolInfo } from "./rpc-server.js";
import { VERSION } from "../../version.js";

const KEEPALIVE_MS = 10_000;

export interface RelayOptions {
  endpoint: string;
  token: string;
  name?: string;
}

/** JSON request to the tools RPC server with no client-side timeout (ask_human can wait for minutes). */
export function rpcRequest<T>(endpoint: string, token: string, method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const url = new URL(path, endpoint);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<T>((resolve, reject) => {
    const req = request(
      url,
      {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(payload ? { "content-type": "application/json", "content-length": Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) return reject(new Error(`tools rpc ${res.statusCode}: ${text.slice(0, 200)}`));
          try {
            resolve(JSON.parse(text) as T);
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function toMcpResult(result: ToolResult): CallToolResult {
  const content: CallToolResult["content"] = result.content.map((c) =>
    c.type === "image" && c.data ? { type: "image", data: c.data, mimeType: c.mimeType ?? "image/png" } : { type: "text", text: c.text ?? "" },
  );
  return { content: content.length > 0 ? content : [{ type: "text", text: "" }], isError: result.isError === true };
}

/**
 * Build the stdio MCP server that forwards tool listing and calls to the daemon's tools RPC.
 * Connect it to a `StdioServerTransport` (see the `tools-mcp` CLI command). While a call is in
 * flight it sends MCP progress notifications (when the client asked for them) so agent-side
 * tool timeouts do not fire during a long human-in-the-loop wait.
 */
export function createRelayServer(opts: RelayOptions): Server {
  const server = new Server({ name: opts.name ?? "penny", version: VERSION }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const { tools } = await rpcRequest<{ tools: RpcToolInfo[] }>(opts.endpoint, opts.token, "GET", "/tools");
    return { tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: { type: "object" as const, ...t.inputSchema } })) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const progressToken = req.params._meta?.progressToken;
    let ticks = 0;
    const timer =
      progressToken === undefined
        ? undefined
        : setInterval(() => {
            ticks += 1;
            void extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress: ticks, message: "waiting" } }).catch(() => undefined);
          }, KEEPALIVE_MS);
    try {
      const result = await rpcRequest<ToolResult>(opts.endpoint, opts.token, "POST", "/call", { name: req.params.name, arguments: req.params.arguments ?? {} });
      return toMcpResult(result);
    } catch (err) {
      return { content: [{ type: "text", text: `penny tools unavailable: ${errorMessage(err)}` }], isError: true };
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  return server;
}
