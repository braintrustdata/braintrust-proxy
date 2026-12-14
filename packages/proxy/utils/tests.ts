/* eslint-disable turbo/no-undeclared-env-vars */

import { TextDecoder } from "util";
import { Buffer } from "node:buffer";
import { it as vitestIt, type TestContext } from "vitest";
import { proxyV1, FetchFn } from "../src/proxy";
import { getModelEndpointTypes } from "@schema";
import { createParser, ParsedEvent, ParseEvent } from "eventsource-parser";

export class CaptureOnlyError extends Error {
  constructor() {
    super("Capture only - request not executed");
    this.name = "CaptureOnlyError";
  }
}

// Thrown by `callProxyV1` when an upstream model provider returns a rate-limit
// or transient-overload response (HTTP 429, Anthropic's 529 "overloaded", or a
// body that looks like a rate-limit error). Tests written with the `it` wrapper
// exported below retry once and then skip on this error instead of failing, so
// flaky provider rate limits don't turn into red CI.
export class ProviderRateLimitError extends Error {
  statusCode: number;
  responseText: string;
  constructor(statusCode: number, responseText: string) {
    super(
      `Model provider rate limit (status ${statusCode}): ${responseText.slice(0, 200)}`,
    );
    this.name = "ProviderRateLimitError";
    this.statusCode = statusCode;
    this.responseText = responseText;
  }
}

// Rate-limit / transient-overload statuses. These mirror the proxy's own
// RATE_LIMITING_ERROR_CODES (429 rate limit, 503 overloaded); 529 is included
// because some providers (e.g. Anthropic) return it directly for overload.
const RATE_LIMIT_STATUS_CODES = new Set([429, 503, 529]);
const RATE_LIMIT_TEXT_PATTERN =
  /rate[\s_-]?limit|rate_limit_exceeded|too many requests|quota exceeded|insufficient_quota|overloaded/i;

export function isProviderRateLimit(
  statusCode: number,
  responseText: string,
): boolean {
  if (RATE_LIMIT_STATUS_CODES.has(statusCode)) {
    return true;
  }
  // When the proxy exhausts its own retries it streams the upstream failure as
  // `AI provider returned <code> error: ...` with that status; catch the
  // rate-limit codes embedded in that wrapper text too.
  const wrapped = responseText.match(/AI provider returned (\d+) error/i);
  if (wrapped && RATE_LIMIT_STATUS_CODES.has(Number(wrapped[1]))) {
    return true;
  }
  return RATE_LIMIT_TEXT_PATTERN.test(responseText);
}

// Drop-in replacement for vitest's `it` for tests that make real model-provider
// calls. It retries the test body once on any failure, and if the failure is a
// provider rate limit (ProviderRateLimitError), skips the test instead of
// failing. Non-rate-limit failures still fail after the single retry.
type ProviderTestFn = (ctx: TestContext) => void | Promise<void>;

export const it: typeof vitestIt = Object.assign(
  function itWithProviderRetry(
    name: string,
    fn?: ProviderTestFn,
    timeout?: number,
  ) {
    return vitestIt(
      name,
      async (ctx) => {
        if (!fn) {
          return;
        }
        const maxAttempts = 2; // initial attempt + one retry
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          try {
            await fn(ctx);
            return;
          } catch (err) {
            if (attempt < maxAttempts) {
              continue; // retry once on any failure
            }
            if (err instanceof ProviderRateLimitError) {
              ctx.skip();
              return;
            }
            throw err;
          }
        }
      },
      timeout,
    );
  } as typeof vitestIt,
  vitestIt,
);

export interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

export function createCapturingFetch(options?: { captureOnly?: boolean }): {
  fetch: FetchFn;
  requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];

  const fetch: FetchFn = async (input, init) => {
    const url = input.toString();
    const method = init?.method || "GET";
    const headers: Record<string, string> = {};

    if (init?.headers) {
      if (Array.isArray(init.headers)) {
        init.headers.forEach(([key, value]) => {
          headers[key] = value;
        });
      } else {
        Object.assign(headers, init.headers);
      }
    }

    let body: unknown = null;
    if (init?.body) {
      try {
        body = JSON.parse(init.body as string);
      } catch {
        body = init.body;
      }
    }

    requests.push({ url, method, headers, body });

    if (options?.captureOnly) {
      throw new CaptureOnlyError();
    }

    return globalThis.fetch(input, init);
  };

  return { fetch, requests };
}

export function createResponseStream(): [
  WritableStream<Uint8Array>,
  Promise<Uint8Array[]>,
] {
  const chunks: Uint8Array[] = [];
  let resolveChunks: (chunks: Uint8Array[]) => void;
  let rejectChunks: (error: Error) => void;

  const chunksPromise = new Promise<Uint8Array[]>((resolve, reject) => {
    resolveChunks = resolve;
    rejectChunks = reject;
  });

  const writableStream = new WritableStream<Uint8Array>({
    write(chunk) {
      chunks.push(chunk);
    },
    close() {
      resolveChunks(chunks);
    },
    abort(reason) {
      rejectChunks(new Error(`Stream aborted: ${reason}`));
    },
  });

  return [writableStream, chunksPromise];
}

export function createHeaderHandlers() {
  const ref = {
    headers: {} as Record<string, string>,
    statusCode: -1,
    setHeader(name: string, value: string) {
      ref.headers[name] = value;
    },
    setStatusCode(code: number) {
      ref.statusCode = code;
    },
  };
  return ref;
}

export const getKnownApiSecrets: Parameters<
  typeof proxyV1
>[0]["getApiSecrets"] = async (
  useCache: boolean,
  authToken: string,
  model: string | null,
) => {
  const endpointTypes = model && getModelEndpointTypes(model);
  if (!endpointTypes?.length) throw new Error(`Unknown model: ${model}`);

  return [
    {
      type: "anthropic" as const,
      secret: process.env.ANTHROPIC_API_KEY || "",
      name: "anthropic",
    },
    {
      type: "google" as const,
      secret: process.env.GEMINI_API_KEY || "",
      name: "google",
    },
    {
      type: "openai" as const,
      secret: process.env.OPENAI_API_KEY || "",
      name: "openai",
    },
    {
      type: "vertex" as const,
      secret: process.env.VERTEX_AI_API_KEY || "",
      name: "vertex",
      metadata: {
        project: process.env.GCP_PROJECT_ID || "",
        authType: "access_token" as const,
        api_base: "",
        supportsStreaming: true,
        excludeDefaultModels: false,
      },
    },
    {
      type: "bedrock" as const,
      secret: process.env.AWS_SECRET_ACCESS_KEY || "",
      name: "bedrock" as const,
      metadata: {
        region: process.env.AWS_REGION || "",
        access_key: process.env.AWS_ACCESS_KEY_ID || "",
        session_token: process.env.AWS_SESSION_TOKEN || "",
        supportsStreaming: true,
        excludeDefaultModels: false,
      },
    },
    {
      type: "azure" as const,
      secret: process.env.AZURE_OPENAI_API_KEY || "",
      name: "azure",
      metadata: {
        api_base: process.env.AZURE_OPENAI_ENDPOINT || "",
        auth_type: "api_key" as const,
        deployment: "gpt-5",
        api_version: process.env.AZURE_OPENAI_API_VERSION || "",
        customModels: {
          "gpt-5": {
            flavor: "chat",
            format: "openai",
            reasoning: true,
            multimodal: false,
            description: "",
            displayName: "",
            reasoning_budget: true,
          },
        },
        supportsStreaming: true,
        no_named_deployment: false,
        excludeDefaultModels: true,
      },
    },
  ].filter((secret) => !!secret.secret && endpointTypes.includes(secret.type));
};

export async function callProxyV1<Input extends object, Output extends object>({
  body,
  proxyHeaders,
  customFetch,
  fetch,
  timeoutMs = 30_000,
  signal: callerSignal,
  ...request
}: Partial<Omit<Parameters<typeof proxyV1>[0], "body" | "proxyHeaders">> & {
  body: Input;
  proxyHeaders?: Record<string, string>;
  customFetch?: FetchFn;
  fetch?: FetchFn;
  timeoutMs?: number;
}): Promise<
  ReturnType<typeof createHeaderHandlers> & {
    chunks: Uint8Array[];
    responseText: string;
    events: () => ReturnType<typeof chucksToEvents<Output>>;
    json: () => Output;
  }
> {
  const [writableStream, chunksPromise] = createResponseStream();
  const ref = createHeaderHandlers();

  const controller = new AbortController();
  const signal = callerSignal
    ? AbortSignal.any([callerSignal, controller.signal])
    : controller.signal;
  const upstreamFetch = customFetch ?? fetch ?? globalThis.fetch;
  let progress = "before upstream fetch";
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(`Request timed out after ${timeoutMs}ms (${progress})`));
      controller.abort();
    }, timeoutMs);
  });

  try {
    const requestBody = typeof body === "string" ? body : JSON.stringify(body);

    const proxyPromise = proxyV1({
      method: "POST",
      url: "/chat/completions",
      proxyHeaders: {
        "content-type": "application/json",
        authorization: `Bearer dummy-token`,
        ...proxyHeaders,
      },
      setHeader: ref.setHeader,
      setStatusCode: ref.setStatusCode,
      res: writableStream,
      getApiSecrets: getKnownApiSecrets,
      cacheGet: async () => null,
      cachePut: async () => {},
      digest: async (message: string) =>
        Buffer.from(message).toString("base64"),
      customFetch: async (url, init) => {
        const startedAt = performance.now();
        progress = "waiting for upstream headers";
        const response = await upstreamFetch(url, init);
        const headersMs = Math.round(performance.now() - startedAt);
        progress = `upstream HTTP ${response.status} headers after ${headersMs}ms, waiting for response body`;
        return response;
      },
      ...request,
      body: requestBody,
      signal,
    });

    let chunks: Uint8Array[];
    try {
      [, chunks] = await Promise.race([
        Promise.all([proxyPromise, chunksPromise]),
        timeoutPromise,
      ]);
    } catch (e) {
      if (e instanceof CaptureOnlyError) {
        // Return early with empty response - caller just wanted to capture requests
        // @ts-expect-error
        ref.chunks = [];
        // @ts-expect-error
        ref.responseText = "";
        // @ts-expect-error
        ref.events = () => [];
        // @ts-expect-error
        ref.json = () => null;
        // @ts-expect-error
        return ref;
      }
      throw e;
    }

    const responseText = new TextDecoder().decode(Buffer.concat(chunks));

    // Surface upstream rate-limit / overload responses as a typed error so the
    // `it` wrapper above can retry-once-then-skip instead of failing CI.
    if (isProviderRateLimit(ref.statusCode, responseText)) {
      throw new ProviderRateLimitError(ref.statusCode, responseText);
    }

    // TODO: avoid object reference trick
    // @ts-expect-error
    ref.chunks = chunks;
    // @ts-expect-error
    ref.responseText = responseText;
    // @ts-expect-error
    ref.events = () => chucksToEvents<Output>(chunks);
    // @ts-expect-error
    ref.json = () => {
      try {
        return JSON.parse(responseText) as Output;
      } catch (e) {
        return null;
      }
    };

    // @ts-expect-error
    return ref;
  } finally {
    clearTimeout(timeoutId);
  }
}

const chucksToEvents = <ChunkData extends object>(chunks: Uint8Array[]) => {
  const textDecoder = new TextDecoder();
  const results: (Omit<ParsedEvent, "data"> & { data: ChunkData })[] = [];

  const parser = createParser((event) => {
    if (event.type === "event" && event.data !== "[DONE]") {
      results.push({
        ...event,
        data: JSON.parse(event.data) as ChunkData,
      });
    }
  });

  for (const chunk of chunks) {
    parser.feed(textDecoder.decode(chunk));
  }

  return results;
};
