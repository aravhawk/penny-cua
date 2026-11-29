import { createServer, request, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { HttpError, readBody, readJsonObject, sendJson } from "./http.js";

let server: Server | undefined;
afterEach(() => server?.close());

async function post(body: string, handler: (req: IncomingMessage) => Promise<unknown>): Promise<{ status: number; body: string }> {
  server = createServer((req, res) => {
    handler(req).then(
      (value) => sendJson(res, 200, value ?? {}),
      (err: unknown) => sendJson(res, err instanceof HttpError ? err.status : 500, { error: String(err) }),
    );
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = request({ port, host: "127.0.0.1", method: "POST", headers: { "content-length": Buffer.byteLength(body) } }, (res) => {
      let out = "";
      res.on("data", (d: Buffer) => (out += d.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: out }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("http helpers", () => {
  it("parses a JSON object body and treats an empty body as {}", async () => {
    expect((await post('{"a":1}', (req) => readJsonObject(req, 100))).body).toBe('{"a":1}');
    expect((await post("", (req) => readJsonObject(req, 100))).body).toBe("{}");
  });

  it("rejects bodies over the limit with 413", async () => {
    const res = await post("x".repeat(50), (req) => readBody(req, 10));
    expect(res.status).toBe(413);
  });

  it("rejects invalid JSON and non-object JSON with 400", async () => {
    expect((await post("{nope", (req) => readJsonObject(req, 100))).status).toBe(400);
    expect((await post("[1]", (req) => readJsonObject(req, 100))).status).toBe(400);
  });
});
