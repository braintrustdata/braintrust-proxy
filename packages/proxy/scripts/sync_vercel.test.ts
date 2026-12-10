import { describe, expect, it } from "vitest";
import type { StoredModelSpec as ModelSpec } from "../schema/models";
import {
  type VercelEndpoint,
  type VercelModel,
  parseVercelRetirementDates,
  planVercelCatalog,
  vercelCanonicalId,
  vercelLinkTarget,
  vercelPerMillion,
  vercelPricing,
} from "./sync_vercel";

const vercelModel = (
  id: string,
  overrides: Partial<VercelModel> = {},
): VercelModel => ({
  id,
  name: id,
  type: "language",
  context_window: 200000,
  max_tokens: 64000,
  pricing: { input: "0.000003", output: "0.000015" },
  ...overrides,
});

const endpoint = (
  provider_name: string,
  pricing: VercelEndpoint["pricing"],
  overrides: Partial<VercelEndpoint> = {},
): VercelEndpoint => ({ provider_name, status: 0, pricing, ...overrides });

const chat = (
  available_providers: ModelSpec["available_providers"],
  overrides: Partial<ModelSpec> = {},
): ModelSpec => ({
  format: "openai",
  flavor: "chat",
  available_providers,
  ...overrides,
});

describe("Vercel AI Gateway IDs", () => {
  it("drops the creator prefix and dashes only Anthropic version dots", () => {
    expect(vercelCanonicalId("anthropic/claude-opus-5.5")).toBe(
      "claude-opus-5-5",
    );
    expect(vercelCanonicalId("openai/gpt-5.5")).toBe("gpt-5.5");
    expect(vercelCanonicalId("deepseek/deepseek-v3.2")).toBe("deepseek-v3.2");
    expect(vercelCanonicalId("meta/llama-3.1-70b")).toBe("llama-3.1-70b");
    expect(vercelCanonicalId("gpt-5.5")).toBeNull();
  });

  it("links only exact canonical IDs and never -fast/-batch variants", () => {
    const models = {
      "claude-opus-5-5": chat(["anthropic"]),
      "deepseek.v3.2": chat(["bedrock"]),
      "llama3-1-70b": chat(["lepton"]),
      "retired-model": chat([], { retired: true }),
      "mistral-small": chat(["mistral"], { deprecated: true }),
    };
    expect(vercelLinkTarget(models, "anthropic/claude-opus-5.5")).toBe(
      "claude-opus-5-5",
    );
    for (const id of [
      "anthropic/claude-opus-5.5-fast",
      "anthropic/claude-opus-5.5-batch",
      "deepseek/deepseek-v3.2",
      "meta/llama-3.1-70b",
      "vendor/retired-model",
      "mistral/mistral-small",
    ]) {
      expect(vercelLinkTarget(models, id), id).toBeNull();
    }
  });
});

describe("planVercelCatalog", () => {
  it("keys entries by Vercel ID and keeps existing top-level prices", () => {
    const catalog: Record<string, ModelSpec> = {
      "claude-opus-5-5": chat(["anthropic"], {
        format: "anthropic",
        input_cost_per_mil_tokens: 5,
        output_cost_per_mil_tokens: 25,
      }),
      "anthropic/claude-opus-5.5": chat(["openrouter"], {
        input_cost_per_mil_tokens: 5.5,
        output_cost_per_mil_tokens: 27.5,
        providers: { openrouter: {} },
      }),
      "deepseek.v3.2": chat(["bedrock"]),
      "llama3-1-70b": chat(["lepton"]),
    };
    const models = [
      vercelModel("anthropic/claude-opus-5.5", {
        pricing: { input: "0.000005", output: "0.000025" },
      }),
      vercelModel("anthropic/claude-opus-5.5-fast", {
        pricing: { input: "0.00001", output: "0.00005" },
      }),
      vercelModel("deepseek/deepseek-v3.2"),
      vercelModel("meta/llama-3.1-70b"),
      vercelModel("openai/gpt-image-3", {
        modalities: { input: ["text"], output: ["image"] },
      }),
    ];
    const flat = { prompt: "0.000005", completion: "0.000025" };
    const plan = planVercelCatalog(
      catalog,
      models,
      new Map([
        ["anthropic/claude-opus-5.5", [endpoint("anthropic", flat)]],
        ["anthropic/claude-opus-5.5-fast", null],
        ["deepseek/deepseek-v3.2", [endpoint("deepinfra", flat)]],
        ["meta/llama-3.1-70b", [endpoint("groq", flat)]],
      ]),
    );

    expect(plan.unions).toEqual(["anthropic/claude-opus-5.5"]);
    expect(plan.added).toEqual([
      "anthropic/claude-opus-5.5-fast",
      "deepseek/deepseek-v3.2",
      "meta/llama-3.1-70b",
    ]);
    expect(plan.skipped).toEqual([
      { id: "openai/gpt-image-3", reason: "not a text-output language model" },
    ]);
    expect(plan.links).toEqual([
      { model: "claude-opus-5-5", fallback: "anthropic/claude-opus-5.5" },
    ]);
    expect(plan.models["anthropic/claude-opus-5.5"]).toMatchObject({
      input_cost_per_mil_tokens: 5.5,
      output_cost_per_mil_tokens: 27.5,
      available_providers: ["openrouter", "vercel_ai_gateway"],
      providers: {
        openrouter: {},
        vercel_ai_gateway: {
          max_input_tokens: 200000,
          max_output_tokens: 64000,
        },
      },
      pricing: {
        vercel_ai_gateway: {
          standard: [
            { input_cost_per_mil_tokens: 5, output_cost_per_mil_tokens: 25 },
          ],
        },
      },
    });
    expect(plan.models["claude-opus-5-5"]).toEqual({
      ...catalog["claude-opus-5-5"],
      fallback_models: ["anthropic/claude-opus-5.5"],
    });
    expect(plan.models["anthropic/claude-opus-5.5-fast"]).toEqual({
      format: "openai",
      flavor: "chat",
      input_cost_per_mil_tokens: 10,
      output_cost_per_mil_tokens: 50,
      displayName: "anthropic/claude-opus-5.5-fast",
      max_input_tokens: 200000,
      max_output_tokens: 64000,
      available_providers: ["vercel_ai_gateway"],
      providers: {
        vercel_ai_gateway: {
          max_input_tokens: 200000,
          max_output_tokens: 64000,
        },
      },
    });
    expect(plan.models["deepseek.v3.2"]).toEqual(catalog["deepseek.v3.2"]);
    expect(plan.models["llama3-1-70b"]).toEqual(catalog["llama3-1-70b"]);
    expect(catalog["claude-opus-5-5"].fallback_models).toBeUndefined();
  });

  it("keeps Vercel's deprecated_at on the Vercel provider only", () => {
    const deprecated_at = Date.parse("2027-01-28T05:05:00Z");
    const catalog: Record<string, ModelSpec> = {
      "vendor/shared": chat(["openrouter"], { providers: { openrouter: {} } }),
    };
    const plan = planVercelCatalog(
      catalog,
      [
        vercelModel("vendor/shared", { deprecated_at }),
        vercelModel("vendor/new", { deprecated_at }),
      ],
      new Map(),
    );
    expect(plan.models["vendor/shared"].retirement_date).toBeUndefined();
    expect(plan.models["vendor/shared"].providers).toEqual({
      openrouter: {},
      vercel_ai_gateway: {
        retirement_date: "2027-01-28",
        max_input_tokens: 200000,
        max_output_tokens: 64000,
      },
    });
    expect(
      plan.models["vendor/new"].providers?.vercel_ai_gateway?.retirement_date,
    ).toBe("2027-01-28");
    expect(
      parseVercelRetirementDates([
        vercelModel("vendor/new", { deprecated_at }),
        vercelModel("vendor/live"),
      ]),
    ).toEqual(new Map([["vendor/new", "2027-01-28"]]));
  });

  it("skips IDs whose Vercel endpoints are all inactive, even existing keys", () => {
    const paused = [
      endpoint(
        "upstream",
        { prompt: "0.000003", completion: "0.000015" },
        {
          status: 1,
        },
      ),
    ];
    const catalog: Record<string, ModelSpec> = {
      "vendor/paused": chat(["openrouter"], { providers: { openrouter: {} } }),
    };
    const plan = planVercelCatalog(
      catalog,
      [vercelModel("vendor/paused"), vercelModel("vendor/new-paused")],
      new Map([
        ["vendor/paused", paused],
        ["vendor/new-paused", paused],
      ]),
    );
    expect(plan.unions).toEqual([]);
    expect(plan.added).toEqual([]);
    expect(plan.skipped).toEqual([
      { id: "vendor/paused", reason: "no active endpoints" },
      { id: "vendor/new-paused", reason: "no active endpoints" },
    ]);
    expect(plan.models).toEqual(catalog);
  });

  it("keeps model-level limits on listed providers when adding Vercel metadata", () => {
    const plan = planVercelCatalog(
      {
        "vendor/legacy": chat(["openrouter", "together"], {
          max_input_tokens: 131072,
          max_output_tokens: 32768,
        }),
      },
      [
        vercelModel("vendor/legacy", {
          deprecated_at: Date.parse("2027-01-28T05:05:00Z"),
        }),
      ],
      new Map(),
    );
    const listed = { max_input_tokens: 131072, max_output_tokens: 32768 };
    expect(plan.models["vendor/legacy"].providers).toEqual({
      openrouter: listed,
      together: listed,
      vercel_ai_gateway: {
        retirement_date: "2027-01-28",
        max_input_tokens: 200000,
        max_output_tokens: 64000,
      },
    });
  });

  it("keeps the index.ts route order when an entry gains a providers map", () => {
    const catalog = {
      "vendor/routed": chat(["openrouter", "together"]),
      "vendor/mapped": chat(["openrouter", "together"], {
        providers: { openrouter: {}, together: {} },
      }),
    };
    const plan = planVercelCatalog(
      catalog,
      [vercelModel("vendor/routed"), vercelModel("vendor/mapped")],
      new Map(),
      undefined,
      () => ["together", "openrouter"],
    );
    expect(plan.models["vendor/routed"].available_providers).toEqual([
      "together",
      "openrouter",
      "vercel_ai_gateway",
    ]);
    expect(plan.models["vendor/mapped"].available_providers).toEqual([
      "openrouter",
      "together",
      "vercel_ai_gateway",
    ]);
  });

  it("reopens a model other providers retired, but not one Vercel retired", () => {
    const openrouterRetired = { retired: true, retirement_date: "2026-11-19" };
    const catalog = {
      "vendor/reopened": chat([], {
        retired: true,
        retirement_date: "2026-11-19",
        input_cost_per_mil_tokens: 1,
        output_cost_per_mil_tokens: 2,
        providers: { openrouter: openrouterRetired },
      }),
      "vendor/gone": chat([], {
        retired: true,
        providers: { vercel_ai_gateway: { retired: true } },
      }),
    };
    const plan = planVercelCatalog(
      catalog,
      [vercelModel("vendor/reopened"), vercelModel("vendor/gone")],
      new Map(),
    );
    const reopened = plan.models["vendor/reopened"];
    expect(reopened.retired).toBeUndefined();
    expect(reopened.available_providers).toEqual(["vercel_ai_gateway"]);
    expect(reopened.providers?.openrouter).toEqual(openrouterRetired);
    expect(reopened.providers?.vercel_ai_gateway).toBeDefined();
    // Spans priced at the old provider's rates keep them.
    expect(reopened.input_cost_per_mil_tokens).toBe(1);
    expect(reopened.output_cost_per_mil_tokens).toBe(2);
    expect(reopened.pricing?.vercel_ai_gateway?.standard).toEqual([
      { input_cost_per_mil_tokens: 3, output_cost_per_mil_tokens: 15 },
    ]);
    expect(plan.unions).toEqual(["vendor/reopened"]);
    expect(plan.skipped).toEqual([
      { id: "vendor/gone", reason: "retired on Vercel AI Gateway" },
    ]);
  });

  it("names linked IDs after their canonical model and trims Vercel names", () => {
    const plan = planVercelCatalog(
      { "gpt-9-pro": chat(["openai"], { displayName: "GPT-9 Pro" }) },
      [
        vercelModel("openai/gpt-9-pro", { name: "GPT 9 " }),
        vercelModel("vendor/solo", { name: " Solo " }),
      ],
      new Map(),
    );
    expect(plan.models["openai/gpt-9-pro"].displayName).toBe("GPT-9 Pro");
    expect(plan.models["vendor/solo"].displayName).toBe("Solo");
  });
});

describe("vercelPricing", () => {
  it("converts per-token strings to per-million numbers", () => {
    expect(vercelPerMillion("0.000004")).toBe(4);
    expect(vercelPerMillion("0.0000004")).toBe(0.4);
    expect(vercelPerMillion("0")).toBe(0);
    expect(vercelPerMillion("")).toBeUndefined();
    expect(vercelPerMillion("n/a")).toBeUndefined();
  });

  it("maps prompt-length, service, regional, and upstream prices to rows", () => {
    const model = vercelModel("openai/gpt-5.5", {
      pricing: {
        input: "0.000005",
        output: "0.00003",
        fast: { input: "0.00001", output: "0.00006" },
      },
    });
    const pricing = vercelPricing(model, [
      endpoint(
        "openai",
        {
          prompt: "0.000005",
          prompt_tiers: [
            { cost: "0.000005", min: 0, max: 272000 },
            { cost: "0.00001", min: 272000 },
          ],
          completion: "0.00003",
          completion_tiers: [
            { cost: "0.00003", min: 0, max: 272000 },
            { cost: "0.000045", min: 272000 },
          ],
          service_tiers: {
            flex: {
              prompt: "0.0000025",
              completion: "0.000015",
              long_context: {
                threshold: 272000,
                prompt: "0.000005",
                completion: "0.0000225",
              },
            },
          },
        },
        {
          tags: ["fast"],
          inference_regions: [
            {
              geo_region: "us",
              pricing: { prompt: "0.0000055", completion: "0.000033" },
            },
            {
              geo_region: "eu",
              pricing: { prompt: "0.0000055", completion: "0.000033" },
            },
          ],
        },
      ),
      endpoint("azure", { prompt: "0.000005", completion: "0.00003" }),
      endpoint(
        "retired-upstream",
        { prompt: "0.000001", completion: "0.000001" },
        { status: 1 },
      ),
    ]);

    expect(pricing).toEqual({
      standard: [
        {
          input_cost_per_mil_tokens: 5,
          output_cost_per_mil_tokens: 30,
          endpoints: ["azure"],
        },
        {
          input_cost_per_mil_tokens: 5,
          output_cost_per_mil_tokens: 30,
          endpoints: ["openai"],
          max_input_tokens: 271999,
        },
        {
          input_cost_per_mil_tokens: 10,
          output_cost_per_mil_tokens: 45,
          endpoints: ["openai"],
          min_input_tokens: 272000,
        },
        {
          input_cost_per_mil_tokens: 5.5,
          output_cost_per_mil_tokens: 33,
          endpoints: ["openai"],
          inference_geo: "us",
        },
      ],
      flex: [
        {
          input_cost_per_mil_tokens: 2.5,
          output_cost_per_mil_tokens: 15,
          endpoints: ["openai"],
          max_input_tokens: 271999,
        },
        {
          input_cost_per_mil_tokens: 5,
          output_cost_per_mil_tokens: 22.5,
          endpoints: ["openai"],
          min_input_tokens: 272000,
        },
      ],
      fast: [
        {
          input_cost_per_mil_tokens: 10,
          output_cost_per_mil_tokens: 60,
          endpoints: ["openai"],
        },
      ],
    });
  });

  it("omits endpoints only for rates every active upstream shares", () => {
    const shared = { prompt: "0.000003", completion: "0.000015" };
    const model = vercelModel("anthropic/claude-sonnet-5");
    expect(
      vercelPricing(model, [
        endpoint("bedrock", shared),
        endpoint("vertexAnthropic", shared),
      ]),
    ).toEqual({
      standard: [
        { input_cost_per_mil_tokens: 3, output_cost_per_mil_tokens: 15 },
      ],
    });
    expect(
      vercelPricing(model, [
        endpoint("bedrock", shared),
        endpoint("vertexAnthropic", shared),
        endpoint("claudeaws", { prompt: "0.0000033", completion: "0.0000165" }),
      ]).standard,
    ).toEqual([
      {
        input_cost_per_mil_tokens: 3,
        output_cost_per_mil_tokens: 15,
        endpoints: ["bedrock", "vertexAnthropic"],
      },
      {
        input_cost_per_mil_tokens: 3.3,
        output_cost_per_mil_tokens: 16.5,
        endpoints: ["claudeaws"],
      },
    ]);
  });
});
