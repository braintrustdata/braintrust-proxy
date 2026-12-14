import { once } from "node:events";
import { createServer } from "node:http";
import { expect, test } from "vitest";
import { callProxyV1 } from "./tests";

test.each([false, true])(
  "aborts a stalled upstream request (headers sent: %s)",
  async (sendHeaders) => {
    await using server = createServer();
    const disconnected = new Promise<void>((resolve) => {
      server.once("request", (_request, response) => {
        response.once("close", resolve);
        if (sendHeaders) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.flushHeaders();
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected a TCP server address");
    }

    try {
      await expect(
        callProxyV1({
          body: {
            model: "gemini-2.5-flash-lite",
            stream: true,
            messages: [{ role: "user", content: "Hello" }],
          },
          timeoutMs: 1000,
          getApiSecrets: async () => [
            { type: "google", name: "google", secret: "test-token" },
          ],
          fetch: (_url, init) =>
            fetch(`http://127.0.0.1:${address.port}`, init),
        }),
      ).rejects.toThrow(
        sendHeaders ? /HTTP 200.*response body/ : /upstream headers/,
      );
      await disconnected;
    } finally {
      server.closeAllConnections();
    }
  },
  4000,
);
