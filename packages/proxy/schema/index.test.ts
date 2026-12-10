import { MessageCreateParamsBase } from "@anthropic-ai/sdk/resources/messages";
import { GenerateContentParameters } from "../types/google";
import { ChatCompletionCreateParams } from "openai/resources";
import { describe, expect, expectTypeOf, it } from "vitest";
import { APISecretSchema } from "./secrets";
import { getAvailableModels } from "./models";
import {
  getModelEndpointTypes,
  getDirectModelEndpointTypes,
  AvailableEndpointTypes,
  ModelFormat,
  AISecretTypes,
  EndpointProviderToBaseURL,
} from "./index";
import { translateParams } from "./translate";

it("keeps catalog provider metadata and direct endpoint mappings in sync", () => {
  for (const [name, model] of Object.entries(getAvailableModels())) {
    if (!model.providers) continue;
    const metadata = Object.values(model.providers);
    const allRetired =
      metadata.length > 0 && metadata.every((provider) => provider.retired);
    if (allRetired) expect(model.available_providers, name).toEqual([]);
    expect(getDirectModelEndpointTypes(name), name).toEqual(
      model.available_providers,
    );
  }
});

const examples: Record<
  string,
  {
    openai: ChatCompletionCreateParams;
  } & ( // NOTE: these are not strictly the API params.
    | { google: GenerateContentParameters }
    | { anthropic: MessageCreateParamsBase }
  )
> = {
  simple: {
    openai: {
      model: "gpt-4o",
      max_tokens: 1500,
      temperature: 0.7,
      top_p: 0.9,
      frequency_penalty: 0.1,
      presence_penalty: 0.2,
      messages: [
        { role: "system", content: "You are a helpful assistant." },
        { role: "user", content: "Hello, how are you?" },
      ],
      stream: true,
    },
    google: {
      maxOutputTokens: 1500,
      max_tokens: 1500,
      messages: [
        {
          content: "You are a helpful assistant.",
          role: "system",
        },
        {
          content: "Hello, how are you?",
          role: "user",
        },
      ],
      model: "gpt-4o",
      stream: true,
      temperature: 0.7,
      top_p: 0.9,
    },
    anthropic: {
      max_tokens: 1500,
      messages: [
        {
          content: "You are a helpful assistant.",
          // @ts-expect-error -- TODO: shouldn't we have translated this to a non system role?
          role: "system",
        },
        {
          content: "Hello, how are you?",
          role: "user",
        },
      ],
      model: "gpt-4o",
      stream: true,
      temperature: 0.7,
      top_p: 0.9,
    },
  },
  reasoning_effort: {
    openai: {
      model: "gpt-4o",
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      max_tokens: 1000,
      reasoning_effort: "high",
      stream: false,
    },
    google: {
      model: "gpt-4o",
      // notice how this is still an intermediate param
      // google's api expects a content instead of messages, for example
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      thinkingConfig: {
        thinkingBudget: 800,
        includeThoughts: true,
      },
      maxOutputTokens: 1000,
      max_tokens: 1000,
      stream: false,
    },
    anthropic: {
      model: "gpt-4o",
      messages: [
        {
          // @ts-expect-error  -- we use the role to later manipulate the request
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 1,
      stream: false,
      max_tokens: 1536,
      thinking: {
        budget_tokens: 1024,
        type: "enabled",
      },
    },
  },
  "reasoning disable": {
    openai: {
      model: "gpt-4o",
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      reasoning_enabled: false,
      reasoning_budget: 1024,
      stream: false,
    },
    google: {
      model: "gpt-4o",
      // notice how this is still an intermediate param
      // google's api expects a content instead of messages, for example
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      thinkingConfig: {
        thinkingBudget: 0,
      },
      stream: false,
    },
    anthropic: {
      model: "gpt-4o",
      messages: [
        {
          // @ts-expect-error  -- we use the role to later manipulate the request
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      stream: false,
      max_tokens: 4096,
      thinking: {
        type: "disabled",
      },
    },
  },
  "reasoning budget": {
    openai: {
      model: "gpt-4o",
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      reasoning_enabled: true,
      reasoning_budget: 4096,
      stream: false,
    },
    google: {
      model: "gpt-4o",
      // notice how this is still an intermediate param
      // google's api expects a content instead of messages, for example
      messages: [
        {
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 0,
      thinkingConfig: {
        thinkingBudget: 4096,
        includeThoughts: true,
      },
      stream: false,
    },
    anthropic: {
      model: "gpt-4o",
      messages: [
        {
          // @ts-expect-error  -- we use the role to later manipulate the request
          role: "system",
          content: "You are a detailed reasoning assistant.",
        },
        {
          role: "user",
          content: "Explain how to solve 2x + 4 = 12 step by step.",
        },
      ],
      temperature: 1,
      stream: false,
      max_tokens: 6144,
      thinking: {
        budget_tokens: 4096,
        type: "enabled",
      },
    },
  },
};

Object.entries(examples).forEach(([example, { openai, ...providers }]) => {
  Object.entries(providers).forEach(([provider, expected]) => {
    it(`[${example}] translate openai to ${provider} params`, () => {
      const result = translateParams(
        provider as ModelFormat,
        openai as unknown as Record<string, unknown>,
      );
      try {
        expect(result).toEqual(expected);
      } catch (error) {
        console.warn(
          `Exact openai -> ${provider} translation failed. Found:`,
          JSON.stringify(result, null, 2),
        );
        expect.soft(result).toEqual(expected);
      }
    });
  });
});

describe("model-specific Anthropic params", () => {
  it("omits temperature for Claude Opus 4.7", () => {
    const result = translateParams("anthropic", {
      model: "claude-opus-4-7",
      messages: [{ role: "user", content: "Hello" }],
      temperature: 0.7,
      reasoning_enabled: true,
      max_tokens: 4096,
    });

    expect(result).not.toHaveProperty("temperature");
    expect(result).toMatchObject({
      model: "claude-opus-4-7",
      thinking: {
        type: "enabled",
      },
    });
  });
});

describe("getModelEndpointTypes", () => {
  it("includes endpoint types from equivalent models", () => {
    expect(getModelEndpointTypes("claude-sonnet-4-6")).toEqual(
      expect.arrayContaining(["anthropic", "bedrock", "vertex"]),
    );
  });
});

describe("getDirectModelEndpointTypes", () => {
  it("does not route Mantle-only Claude Mythos 5 through Bedrock Runtime", () => {
    expect(getDirectModelEndpointTypes("claude-mythos-5")).toEqual([
      "anthropic",
    ]);
    expect(
      getDirectModelEndpointTypes("global.anthropic.claude-mythos-5"),
    ).toEqual([]);
  });

  it("keeps direct Muse IDs on Meta and leaves the OpenRouter slug separate", () => {
    expect(getDirectModelEndpointTypes("muse-wonder-1.0")).toEqual(["meta"]);
    expect(getDirectModelEndpointTypes("meta/muse-wonder")).toEqual([
      "openrouter",
    ]);
  });

  it("preserves the configured order of direct endpoints", () => {
    const model = "test-model-with-direct-endpoints";
    AvailableEndpointTypes[model] = ["google", "openrouter"];
    try {
      expect(getDirectModelEndpointTypes(model)).toEqual([
        "google",
        "openrouter",
      ]);
    } finally {
      delete AvailableEndpointTypes[model];
    }
  });

  it("maps the Vertex publisher id only to vertex", () => {
    expect(
      getDirectModelEndpointTypes("publishers/google/models/gemini-3.8-flash"),
    ).toEqual(["vertex"]);
  });
});

describe("APISecretSchema compatibility", () => {
  it("accepts Meta credentials and resolves their native endpoint", () => {
    expect(APISecretSchema.parse({ type: "meta", secret: null })).toEqual({
      type: "meta",
      secret: null,
    });
    expect(AISecretTypes.META_API_KEY).toBe("meta");
    expect(EndpointProviderToBaseURL.meta).toBe("https://api.meta.ai/v1");
  });

  it("accepts Nace credentials and resolves their native endpoint", () => {
    expect(APISecretSchema.parse({ type: "nace", secret: null })).toEqual({
      type: "nace",
      secret: null,
    });
    expect(AISecretTypes.NACE_API_KEY).toBe("nace");
    expect(EndpointProviderToBaseURL.nace).toBe("https://console.nace.ai/v1");
  });

  it("accepts Vercel AI Gateway credentials and resolves their endpoint", () => {
    expect(
      APISecretSchema.parse({ type: "vercel_ai_gateway", secret: null }),
    ).toEqual({ type: "vercel_ai_gateway", secret: null });
    expect(AISecretTypes.VERCEL_AI_GATEWAY_API_KEY).toBe("vercel_ai_gateway");
    expect(EndpointProviderToBaseURL.vercel_ai_gateway).toBe(
      "https://ai-gateway.vercel.sh/v1",
    );
  });

  it("accepts Typesafe provider secrets", () => {
    expect(APISecretSchema.parse({ type: "typesafe", secret: null })).toEqual({
      type: "typesafe",
      secret: null,
    });
  });

  it("accepts null secrets from the control plane", () => {
    const parsed = APISecretSchema.parse({
      secret: null,
      type: "openai",
      metadata: {},
    });

    expect(parsed.secret).toBeNull();
  });

  it("accepts and preserves unknown metadata keys", () => {
    const parsed = APISecretSchema.parse({
      secret: "provider-secret",
      type: "openai",
      metadata: {
        api_base: "https://api.openai.com",
        endpoint_path: "/v1/chat/completions",
        auth_format: "api_key",
        future_field: "future-value",
      },
    });

    expect(parsed.type).toBe("openai");
    expect(parsed.metadata).toMatchObject({
      endpoint_path: "/v1/chat/completions",
      auth_format: "api_key",
      future_field: "future-value",
    });
  });

  it("accepts and preserves unknown top-level keys", () => {
    const parsed = APISecretSchema.parse({
      secret: "provider-secret",
      type: "openai",
      metadata: {},
      future_top_level: { enabled: true },
    });

    expect(parsed).toMatchObject({
      future_top_level: { enabled: true },
    });
  });

  it("accepts org ids as a top-level API secret field", () => {
    const parsed = APISecretSchema.parse({
      secret: "provider-secret",
      type: "openai",
      org_id: "org-id",
      org_name: "org-name",
      metadata: {},
    });

    expectTypeOf(parsed.org_id).toEqualTypeOf<string | null | undefined>();
    expect(parsed.org_id).toBe("org-id");
  });

  it("accepts Anthropic OAuth bearer metadata", () => {
    const parsed = APISecretSchema.parse({
      secret: "anthropic-access-token",
      type: "anthropic",
      metadata: {
        auth_type: "oauth_bearer",
        auth_source: "anthropic_workload_identity_federation",
        future_field: "future-value",
      },
    });

    expect(parsed.type).toBe("anthropic");
    expect(parsed.metadata).toMatchObject({
      auth_type: "oauth_bearer",
      auth_source: "anthropic_workload_identity_federation",
      future_field: "future-value",
    });
  });

  it("accepts resolved Vertex OAuth bearer metadata", () => {
    const parsed = APISecretSchema.parse({
      secret: "google-access-token",
      type: "vertex",
      metadata: {
        authType: "oauth_bearer",
        auth_source: "google_workload_identity_federation",
        connection_id: 123,
        project: "vertex-project",
        future_field: "future-value",
      },
    });

    expect(parsed.type).toBe("vertex");
    expect(parsed.metadata).toMatchObject({
      authType: "oauth_bearer",
      connection_id: 123,
      auth_source: "google_workload_identity_federation",
      future_field: "future-value",
      project: "vertex-project",
    });
  });

  it("accepts raw Vertex workload identity metadata", () => {
    const parsed = APISecretSchema.parse({
      secret: "__VERTEX_WIF__",
      type: "vertex",
      metadata: {
        authType: "workload_identity_federation",
        project: "vertex-project",
        workload_identity_provider: "//iam.googleapis.com/projects/123",
      },
    });

    expect(parsed.type).toBe("vertex");
    expect(parsed.metadata).toMatchObject({
      authType: "workload_identity_federation",
      project: "vertex-project",
      workload_identity_provider: "//iam.googleapis.com/projects/123",
    });
  });

  it("validates OIDC metadata only for raw Vertex workload identity metadata", () => {
    const result = APISecretSchema.safeParse({
      secret: "__VERTEX_WIF__",
      type: "vertex",
      metadata: {
        authType: "workload_identity_federation",
        project: "vertex-project",
        connection_id: 123,
      },
    });

    expect(result.success).toBe(false);
  });

  it("defaults Anthropic auth metadata to api_key", () => {
    const parsed = APISecretSchema.parse({
      secret: "anthropic-api-key",
      type: "anthropic",
      metadata: {},
    });

    expect(parsed.type).toBe("anthropic");
    expect(parsed.metadata?.auth_type).toBe("api_key");
  });

  it("still rejects schema violations", () => {
    const result = APISecretSchema.safeParse({
      type: "openai",
      metadata: {},
    });
    expect(result.success).toBe(false);
  });

  it("preserves passthrough behavior for legacy Ollama api_base values", () => {
    const cases: Array<{ name: string; api_base: unknown }> = [
      { name: "invalid url string", api_base: "not a url" },
      { name: "bare hostname", api_base: "localhost" },
      { name: "number", api_base: 12345 },
      { name: "boolean", api_base: true },
      { name: "object", api_base: { nested: 1 } },
    ];

    for (const { name, api_base } of cases) {
      const parsed = APISecretSchema.parse({
        secret: "ollama-secret",
        type: "ollama",
        metadata: { api_base },
      });
      if (parsed.type !== "ollama") {
        throw new Error(`Expected ollama secret for case '${name}'`);
      }
      expect(
        parsed.metadata?.api_base,
        `case '${name}' should coerce to undefined to preserve runtime fallback`,
      ).toBeUndefined();
    }
  });
});
