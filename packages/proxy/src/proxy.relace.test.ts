import { describe, expect, it, vi } from "vitest";
import { APISecretSchema } from "../schema";
import { CACHE_HEADER, CREDS_CACHE_HEADER, proxyV1 } from "./proxy";

async function runRelaceChat(
  body: Record<string, unknown>,
  upstream: Response,
) {
  const customFetch = vi.fn<typeof fetch>().mockResolvedValue(upstream);
  const chunks: Uint8Array[] = [];
  let close: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    close = resolve;
  });
  await proxyV1({
    method: "POST",
    url: "/auto",
    proxyHeaders: {
      authorization: "Bearer test-braintrust-token",
      [CACHE_HEADER]: "never",
      [CREDS_CACHE_HEADER]: "never",
    },
    body: JSON.stringify(body),
    setHeader: () => {},
    setStatusCode: () => {},
    res: new WritableStream<Uint8Array>({
      write(chunk) {
        chunks.push(chunk);
      },
      close,
    }),
    getApiSecrets: async () => [
      APISecretSchema.parse({
        type: "relace",
        name: "RELACE_API_KEY",
        secret: "test-relace-key",
      }),
    ],
    cacheGet: async () => null,
    cachePut: async () => {},
    digest: async (message: string) => message,
    customFetch,
  });
  await closed;
  expect(customFetch).toHaveBeenCalledOnce();
  const [url, init] = customFetch.mock.calls[0];
  expect(url.toString()).toBe("https://models.relace.ai/v1/chat/completions");
  expect(new Headers(init?.headers).get("authorization")).toBe(
    "Bearer test-relace-key",
  );
  return {
    body: JSON.parse(String(init?.body)),
    output: chunks.map((chunk) => new TextDecoder().decode(chunk)).join(""),
  };
}

describe("Relace chat routing", () => {
  it.each([
    "deepseek-ai/DeepSeek-V4-Flash-0423",
    "deepseek-ai/DeepSeek-V4-Pro",
    "z-ai/glm-5.3",
    "moonshotai/kimi-k3",
  ])(
    "routes an ordinary JSON judge to %s with its exact upstream ID",
    async (model) => {
      const request = {
        model,
        messages: [
          { role: "system", content: "Judge the answer. Return a JSON score." },
          { role: "user", content: "Question: 1 + 1? Answer: 2" },
        ],
        response_format: { type: "json_object" },
        temperature: 0,
        max_tokens: 128,
        stream: false,
      };
      const response = {
        id: "chatcmpl-relace-test",
        object: "chat.completion",
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: '{"score":1}' },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
      };
      const result = await runRelaceChat(request, Response.json(response));
      expect(result.body).toMatchObject(request);
      // The normal chat path uses standard pricing without a provider tier override.
      expect(result.body.service_tier).toBeUndefined();
      expect(JSON.parse(result.output)).toMatchObject(response);
    },
  );

  it("preserves tools, structured outputs, cache affinity and native streaming", async () => {
    const request = {
      model: "deepseek-ai/DeepSeek-V4.1-Flash-1017",
      messages: [{ role: "user", content: "Score this answer." }],
      tools: [
        {
          type: "function",
          function: {
            name: "score",
            parameters: {
              type: "object",
              properties: { value: { type: "number" } },
            },
          },
        },
      ],
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "score",
          strict: true,
          schema: {
            type: "object",
            properties: { score: { type: "number" } },
            required: ["score"],
            additionalProperties: false,
          },
        },
      },
      prompt_cache_key: "judge-session",
      stream: true,
      stream_options: { include_usage: true },
    };
    const sse = [
      `data: ${JSON.stringify({ id: "chatcmpl-relace-test", choices: [{ index: 0, delta: { role: "assistant", content: '{"score":1}' }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ id: "chatcmpl-relace-test", choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 10 } } })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");
    const result = await runRelaceChat(
      request,
      new Response(sse, {
        headers: { "content-type": "text/event-stream" },
      }),
    );
    expect(result.body).toMatchObject(request);
    expect(result.output).toBe(sse);
  });
});
