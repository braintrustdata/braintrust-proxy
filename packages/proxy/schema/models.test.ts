import { expect } from "vitest";
import { it, vi } from "vitest";
import raw_models from "./model_list.json";
import { getDirectModelEndpointTypes, getModelEndpointTypes } from "./index";
import {
  getAvailableModels,
  markModelsPastDeprecationDate,
  ModelEndpointType,
  ModelSchema,
  ModelPricingSchema,
  PricingTiers,
  normalizeModelNameForCost,
} from "./models";
import { z } from "zod";

// The catalog loader requires pricing fallback targets to have their own prices.
it("uses directly priced models as pricing fallback targets", () => {
  const models = z.record(ModelSchema).parse(raw_models);
  for (const [name, model] of Object.entries(models)) {
    if (model.pricing_fallback_model === undefined) {
      continue;
    }
    const source = models[model.pricing_fallback_model];
    expect(source?.pricing_fallback_model, name).toBeUndefined();
    expect(
      source?.input_cost_per_mil_tokens ?? source?.input_cost_per_token,
      name,
    ).toEqual(expect.any(Number));
    expect(
      source?.output_cost_per_mil_tokens ?? source?.output_cost_per_token,
      name,
    ).toEqual(expect.any(Number));
  }
});

it("model list lifecycle dates are valid and ordered", () => {
  const models = z.record(ModelSchema).parse(raw_models);
  const problems: string[] = [];
  for (const [name, model] of Object.entries(models)) {
    for (const field of ["deprecation_date", "retirement_date"] as const) {
      const value = model[field];
      if (
        value &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)))
      ) {
        problems.push(`${name}: ${field} "${value}" is not YYYY-MM-DD`);
      }
    }
    if (
      model.deprecation_date &&
      model.retirement_date &&
      model.deprecation_date > model.retirement_date
    ) {
      problems.push(
        `${name}: deprecation_date ${model.deprecation_date} is after retirement_date ${model.retirement_date}`,
      );
    }
  }
  expect(problems).toEqual([]);
});

// Retiring OpenAI is endpoint metadata, not a change to the legacy route list.
it("preserves the routes for a catalog model with retired OpenAI", async () => {
  const name = "test-model-with-retired-openai";
  vi.resetModules();
  vi.doMock("./model_list.json", () => ({
    default: {
      [name]: {
        format: "openai",
        flavor: "chat",
        available_providers: ["openai", "azure"],
        providers: {
          openai: {
            deprecation_date: "2026-01-01",
            retirement_date: "2026-06-01",
            retired: true,
          },
          azure: {},
        },
      },
    },
  }));

  try {
    const schema = await import("./index");
    schema.AvailableEndpointTypes[name] = ["openai", "azure"];

    expect(schema.getAvailableModels()[name]).toMatchObject({
      available_providers: ["openai", "azure"],
      providers: {
        openai: {
          deprecation_date: expect.any(String),
          retirement_date: expect.any(String),
          retired: true,
        },
      },
    });
    expect(schema.getDirectModelEndpointTypes(name)).toEqual([
      "openai",
      "azure",
    ]);
  } finally {
    vi.doUnmock("./model_list.json");
    vi.resetModules();
  }
});

it("parse model list", () => {
  const models = z.record(z.unknown()).parse(raw_models);
  for (const [key, value] of Object.entries(models)) {
    const result = ModelSchema.safeParse(value);
    if (!result.success) {
      console.log("failed to parse ", key, result.error);
    }
    expect(result.success).toBe(true);
  }
});

it("preserves top-level prices when tier pricing is absent or null", () => {
  const base = {
    format: "openai",
    flavor: "chat",
    input_cost_per_token: 0.000002,
    output_cost_per_token: 0,
    input_cost_per_mil_tokens: 2,
    output_cost_per_mil_tokens: 0,
    input_cache_read_cost_per_mil_tokens: 0.2,
    input_cache_write_cost_per_mil_tokens: 2.5,
    input_cache_write_5m_cost_per_mil_tokens: null,
    input_cache_write_30m_cost_per_mil_tokens: 2.5,
    input_cache_write_1h_cost_per_mil_tokens: 4,
    input_cache_write_12h_cost_per_mil_tokens: null,
    input_audio_cost_per_mil_tokens: 4,
    output_audio_cost_per_mil_tokens: 8,
    input_audio_cache_read_cost_per_mil_tokens: 1,
    audio_duration_cost_per_second: 0.05 / 60,
    audio_standby_cost_per_second: 0.02 / 60,
  };
  expect(ModelSchema.parse(base)).toEqual(base);
  const model = { ...base, pricing: null };
  expect(ModelSchema.parse(model)).toEqual(model);
});

// Long-context standard prices must survive catalog loading alongside the flat default prices.
it("preserves OpenRouter Luna's conditional standard rates", () => {
  const model = getAvailableModels()["openai/gpt-5.6-luna"];
  expect(model.input_cost_per_mil_tokens).toBe(0.2);
  expect(model.pricing?.openrouter?.standard).toEqual([
    {
      input_cost_per_mil_tokens: 0.2,
      output_cost_per_mil_tokens: 1.2,
      input_cache_read_cost_per_mil_tokens: 0.02,
      input_cache_write_cost_per_mil_tokens: 0.25,
      input_cache_write_30m_cost_per_mil_tokens: 0.25,
      input_cache_write_12h_cost_per_mil_tokens: 0.5,
      max_input_tokens: 272000,
    },
    {
      input_cost_per_mil_tokens: 0.4,
      output_cost_per_mil_tokens: 1.8,
      input_cache_read_cost_per_mil_tokens: 0.04,
      input_cache_write_cost_per_mil_tokens: 0.5,
      min_input_tokens: 272001,
    },
  ]);
  for (const tier of PricingTiers) {
    for (const rate of model.pricing?.openrouter?.[tier] ?? []) {
      expect(rate.endpoints).toBeUndefined();
    }
  }
});

it("keeps distinct OpenRouter DeepSeek priority endpoint prices", () => {
  const pricing = getAvailableModels()["deepseek/deepseek-v4-pro-0813"].pricing;
  expect(pricing?.openrouter?.priority).toEqual([
    {
      input_cost_per_mil_tokens: 1.98,
      output_cost_per_mil_tokens: 5.94,
      input_cache_read_cost_per_mil_tokens: 0.066,
      endpoints: ["parasail/fast"],
    },
    {
      input_cost_per_mil_tokens: 1.95,
      output_cost_per_mil_tokens: 3.9,
      input_cache_read_cost_per_mil_tokens: 0.15,
      endpoints: ["deepinfra/fp8/priority"],
    },
  ]);
});

it.each(PricingTiers)("preserves %s rates and all cache TTL prices", (tier) => {
  const rate = {
    input_cost_per_mil_tokens: 1,
    output_cost_per_mil_tokens: 0,
    input_cache_read_cost_per_mil_tokens: 0.1,
    input_cache_write_cost_per_mil_tokens: 1.25,
    input_cache_write_5m_cost_per_mil_tokens: 1.25,
    input_cache_write_30m_cost_per_mil_tokens: null,
    input_cache_write_1h_cost_per_mil_tokens: 2,
    input_cache_write_12h_cost_per_mil_tokens: 2.5,
    input_audio_cost_per_mil_tokens: 2,
    output_audio_cost_per_mil_tokens: 5,
    input_audio_cache_read_cost_per_mil_tokens: 0.5,
    endpoints: ["provider.example"],
    supported_regions: ["global"],
    inference_geo: "us",
    deployment_type: "GlobalStandard",
    model_version: "2026-10-01",
    min_input_tokens: 1,
    max_input_tokens: 200000,
    valid_from: "2026-10-01",
    valid_until: "2026-12-31",
  };
  const model = {
    format: "openai",
    flavor: "chat",
    input_cost_per_token: 0.000002,
    input_cost_per_mil_tokens: 2,
    output_cost_per_mil_tokens: 10,
    pricing: { openai: { [tier]: [rate] } },
  };

  expect(ModelSchema.parse(model)).toEqual(model);
});

it("does not infer missing tier prices or support from batch rates", () => {
  const model = ModelSchema.parse({
    format: "openai",
    flavor: "chat",
    input_cost_per_mil_tokens: 2,
    pricing: { openai: { batch: [{ endpoints: ["provider.example"] }] } },
  });

  expect(
    model.pricing?.openai?.batch?.[0].input_cost_per_mil_tokens,
  ).toBeUndefined();
  expect(model.pricing?.openai?.flex).toBeUndefined();
  expect(model.pricing?.openai?.fast).toBeUndefined();
  expect(model.pricing?.openai?.ultrafast).toBeUndefined();
  expect(model.pricing?.vertex).toBeUndefined();
});

it.each(["openai", "openrouter"] as const)(
  "keeps the verified fast/priority aliases equal for %s",
  (provider) => {
    for (const [name, model] of Object.entries(getAvailableModels())) {
      const pricing = model.pricing?.[provider];
      if (pricing?.fast) {
        expect(pricing.priority, name).toEqual(pricing.fast);
      }
    }
  },
);

// Regional Fast prices retain the residency premium and context limits through alias resolution.
it.each<"fast" | "priority">(["fast", "priority"])(
  "exposes GPT-6.2 Sol regional %s prices",
  (tier) => {
    const rates = getAvailableModels()["gpt-6.2-sol"].pricing?.openai?.[tier];
    for (const endpoint of ["us.api.openai.com", "eu.api.openai.com"]) {
      expect(
        rates?.filter((rate) => rate.endpoints?.includes(endpoint)),
      ).toEqual([
        {
          input_cost_per_mil_tokens: 4.4,
          output_cost_per_mil_tokens: 22,
          input_cache_read_cost_per_mil_tokens: 0.22,
          input_cache_write_cost_per_mil_tokens: 5.5,
          input_cache_write_30m_cost_per_mil_tokens: 5.5,
          input_cache_write_12h_cost_per_mil_tokens: 11,
          endpoints: ["us.api.openai.com", "eu.api.openai.com"],
          max_input_tokens: 272000,
        },
        {
          input_cost_per_mil_tokens: 8.8,
          output_cost_per_mil_tokens: 33,
          input_cache_read_cost_per_mil_tokens: 0.44,
          input_cache_write_cost_per_mil_tokens: 11,
          input_cache_write_30m_cost_per_mil_tokens: 11,
          input_cache_write_12h_cost_per_mil_tokens: 22,
          endpoints: ["us.api.openai.com", "eu.api.openai.com"],
          min_input_tokens: 272001,
        },
      ]);
    }
  },
);

it("keeps Fireworks router prices separate from priority service-tier prices", () => {
  const models = getAvailableModels();
  const pricing =
    models["accounts/fireworks/models/glm-5p3"].pricing!.fireworks!;
  expect(pricing.fast).not.toEqual(pricing.priority);
});

it("retains provider-specific batch cache prices and context boundaries", () => {
  const models = getAvailableModels();
  const google = models["gemini-3.1-pro-preview"].pricing!.google!.batch!;
  const vertex = models["gemini-3.1-pro-preview"].pricing!.vertex!.batch!;
  expect(google[0].input_cache_read_cost_per_mil_tokens).toBe(0.2);
  expect(vertex[0].input_cache_read_cost_per_mil_tokens).toBeUndefined();
  expect(google[0].max_input_tokens).toBe(200000);
  expect(google[1].min_input_tokens).toBe(200001);
  const xai = models["grok-4.7"].pricing!.xAI!.batch!;
  expect(xai[0].max_input_tokens).toBe(199999);
  expect(xai[1].min_input_tokens).toBe(200000);
  const groq = models["openai/gpt-oss-120b"].pricing!.groq!.batch![0];
  expect(groq.input_cache_read_cost_per_mil_tokens).toBe(
    groq.input_cost_per_mil_tokens,
  );
});

it.each([
  { id: "gpt-5.5-2026-04-23", batch: [2.5, 15], fast: [12.5, 75] },
  { id: "gpt-5.5-pro-2026-04-23", batch: [15, 90] },
  { id: "gpt-5.4-2026-03-05", batch: [1.25, 7.5], fast: [5, 30] },
  { id: "gpt-5.4-mini-2026-03-17", batch: [0.375, 2.25], fast: [1.5, 9] },
  { id: "gpt-5.4-nano-2026-03-17", batch: [0.1, 0.625] },
  { id: "gpt-5.2-2025-12-11", batch: [0.875, 7], fast: [3.5, 28] },
  { id: "gpt-5.1-2025-11-13", batch: [0.625, 5], fast: [2.5, 20] },
  { id: "gpt-4.1-2025-04-14", batch: [1, 4], fast: [3.5, 14] },
  { id: "gpt-4.1-mini-2025-04-14", batch: [0.2, 0.8], fast: [0.7, 2.8] },
  { id: "gpt-4o-2024-08-06", batch: [1.25, 5], fast: [4.25, 17] },
  { id: "gpt-4o-mini-2024-07-18", batch: [0.075, 0.3], fast: [0.25, 1] },
])("prices OpenAI batch and fast tiers for $id", ({ id, batch, fast }) => {
  const pricing = getAvailableModels()[id].pricing?.openai;
  const rates = (tier: "batch" | "fast" | "priority") => {
    const rate = pricing?.[tier]?.[0];
    return (
      rate && [rate.input_cost_per_mil_tokens, rate.output_cost_per_mil_tokens]
    );
  };
  expect(rates("batch")).toEqual(batch);
  expect(rates("fast")).toEqual(fast);
  expect(rates("priority")).toEqual(fast);
});

it("uses OpenRouter batch endpoint prices independently of direct providers", () => {
  const models = getAvailableModels();
  const pricing = models["gpt-5.4"].pricing!;
  expect(pricing.openrouter!.batch![0]).toMatchObject({
    input_cache_read_cost_per_mil_tokens: 0.125,
    endpoints: ["openai"],
    max_input_tokens: 272000,
  });
  expect(pricing.openai!.batch![0].input_cache_read_cost_per_mil_tokens).toBe(
    0.13,
  );
  const haiku = models["anthropic/claude-haiku-5.5"].pricing!.openrouter!;
  expect(haiku.batch![1]).toMatchObject({
    min_input_tokens: 100001,
    input_cache_write_1h_cost_per_mil_tokens: 0.5,
  });
});

it.each([
  { openai: { flex: [] } },
  { openai: { flxe: [{}] } },
  { openai: { auto: [{}] } },
  { unknown_provider: { flex: [{}] } },
  { openai: { flex: null } },
])("rejects invalid provider/tier rates: %j", (pricing) => {
  expect(
    ModelSchema.safeParse({ format: "openai", flavor: "chat", pricing })
      .success,
  ).toBe(false);
});

it("preserves provider prices and their conditions throughout the catalog", () => {
  const models = getAvailableModels();
  for (const [name, model] of Object.entries(raw_models)) {
    if (!("pricing" in model)) continue;
    expect(models[name].pricing, name).toEqual(
      ModelPricingSchema.parse(model.pricing),
    );
    const retiredWithoutRoutes =
      "retired" in model &&
      model.retired === true &&
      models[name].available_providers?.length === 0;
    for (const [provider, tiers] of Object.entries(models[name].pricing!)) {
      const providerRetired =
        models[name].providers?.[provider as ModelEndpointType]?.retired ===
        true;
      const pricingOnly =
        provider === "livekit" ||
        (models[name].available_providers?.length === 0 &&
          getDirectModelEndpointTypes(name).length === 0);
      if (!retiredWithoutRoutes && !providerRetired && !pricingOnly) {
        expect(models[name].available_providers, name).toContain(provider);
      }
      for (const [tier, prices] of Object.entries(tiers)) {
        expect(prices.length, `${name}.${provider}.${tier}`).toBeGreaterThan(0);
        for (const price of prices) {
          for (const [key, value] of Object.entries(price)) {
            if (/_cost_per_(?:mil_tokens|second)$/.test(key)) {
              expect(
                value,
                `${name}.${provider}.${tier}.${key}`,
              ).toBeGreaterThanOrEqual(0);
            }
          }
          expect(price.min_input_tokens ?? 0, name).toBeLessThanOrEqual(
            price.max_input_tokens ?? Infinity,
          );
          if (price.supported_regions) {
            expect(price.supported_regions.length, name).toBeGreaterThan(0);
          }
          if (price.endpoints) {
            expect(price.endpoints.length, name).toBeGreaterThan(0);
          }
        }
      }
    }
  }
});

it("preserves OpenAI cache-write TTL prices without changing legacy prices", () => {
  const models = getAvailableModels();
  const sol = models["gpt-6.1-sol"];
  expect(sol).toMatchObject({
    input_cost_per_mil_tokens: 2,
    output_cost_per_mil_tokens: 10,
    input_cache_read_cost_per_mil_tokens: 0.1,
    input_cache_write_cost_per_mil_tokens: 2.5,
    input_cache_write_30m_cost_per_mil_tokens: 2.5,
    input_cache_write_12h_cost_per_mil_tokens: 5,
  });
  expect(sol.pricing?.openai?.flex).toEqual([
    expect.objectContaining({
      input_cache_write_cost_per_mil_tokens: 1.25,
      input_cache_write_30m_cost_per_mil_tokens: 1.25,
      input_cache_write_12h_cost_per_mil_tokens: 2.5,
      max_input_tokens: 272000,
    }),
    expect.objectContaining({
      input_cache_write_cost_per_mil_tokens: 2.5,
      input_cache_write_30m_cost_per_mil_tokens: 2.5,
      input_cache_write_12h_cost_per_mil_tokens: 5,
      min_input_tokens: 272001,
    }),
  ]);
  expect(models["gpt-5.5"]).toMatchObject({
    input_cost_per_mil_tokens: 5,
    output_cost_per_mil_tokens: 30,
    input_cache_read_cost_per_mil_tokens: 0.5,
  });
  for (const name of ["gpt-5.5", "gpt-5.5-pro", "gpt-5.4"]) {
    const model = models[name];
    expect(model.input_cache_write_cost_per_mil_tokens).toBeUndefined();
    expect(model.input_cache_write_30m_cost_per_mil_tokens).toBeUndefined();
    expect(model.input_cache_write_12h_cost_per_mil_tokens).toBeUndefined();
    for (const rate of model.pricing?.openai?.flex ?? []) {
      expect(rate.input_cache_write_30m_cost_per_mil_tokens).toBeUndefined();
      expect(rate.input_cache_write_12h_cost_per_mil_tokens).toBeUndefined();
    }
  }
});

it.each([
  "gpt-5.6-sol",
  "gpt-5.6",
  "daybreak-blue-latest",
  "gpt-daybreak-blue-latest",
])("uses the published GPT-5.6 Sol standard prices for %s", (name) => {
  expect(getAvailableModels()[name]).toMatchObject({
    input_cost_per_mil_tokens: 5,
    output_cost_per_mil_tokens: 30,
    input_cache_read_cost_per_mil_tokens: 0.5,
    input_cache_write_cost_per_mil_tokens: 6.25,
    input_cache_write_30m_cost_per_mil_tokens: 6.25,
    input_cache_write_12h_cost_per_mil_tokens: 12.5,
  });
});

it("does not infer OpenAI TTL prices for unverified provider variants", () => {
  const models = getAvailableModels();
  for (const model of [
    models["openai.gpt-6.1-sol"],
    models["databricks-gpt-6-1-terra"],
    models["openai/gpt-6.1-sol-pro"],
    models["gpt-6-astra-law"],
  ]) {
    expect(model.input_cache_write_30m_cost_per_mil_tokens).toBeUndefined();
    expect(model.input_cache_write_12h_cost_per_mil_tokens).toBeUndefined();
  }
  const sol = models["gpt-6.1-sol"];
  for (const provider of ["azure", "openrouter"] as const) {
    const rates = sol.pricing?.[provider]?.flex;
    expect(rates).toBeDefined();
    for (const rate of rates ?? []) {
      expect(rate.input_cache_write_30m_cost_per_mil_tokens).toBeUndefined();
      expect(rate.input_cache_write_12h_cost_per_mil_tokens).toBeUndefined();
    }
  }
});

it.each(["jev-1.13.0", "jev-latest", "jev-preview"] as const)(
  "exposes Typesafe evaluation pricing for %s",
  (model) => {
    expect(raw_models[model]).toMatchObject({
      format: "typesafe",
      flavor: "decisions",
      available_providers: ["typesafe"],
      input_cost_per_mil_tokens: 0.042,
      output_cost_per_mil_tokens: 0,
    });
    expect(getModelEndpointTypes(model)).toEqual(["typesafe"]);
  },
);

it("keeps equivalent model references within the catalog", () => {
  const models = z.record(ModelSchema).parse(raw_models);
  for (const [key, value] of Object.entries(models)) {
    for (const equivalentModel of value.fallback_models ?? []) {
      expect(
        models[equivalentModel],
        `${key} -> ${equivalentModel}`,
      ).toBeDefined();
    }
  }
});

it("prices Muse Realtime Voice for each billing provider without adding voice routes", () => {
  const models = getAvailableModels();
  const directId = "muse-realtime-voice-1.0";
  const namespacedId = "meta/muse-realtime-voice-1.0";
  expect(models[directId].pricing?.meta?.standard).toEqual([
    { audio_duration_cost_per_second: 0.02 / 60 },
  ]);
  expect(models[namespacedId].pricing?.livekit?.standard).toEqual([
    { audio_duration_cost_per_second: 0.02 / 60 },
  ]);
  expect(models[namespacedId].pricing?.vercel_ai_gateway?.standard).toEqual([
    { audio_duration_cost_per_second: 0.0003334 },
  ]);
  expect(getModelEndpointTypes(directId)).toEqual([]);
  expect(getModelEndpointTypes(namespacedId)).toEqual([]);
});

it("prices Gemini Live models for direct Google calls without adding voice routes", () => {
  const models = getAvailableModels();
  expect(models["gemini-live-1"].pricing?.google?.standard).toEqual([
    {
      input_cost_per_mil_tokens: 0.75,
      output_cost_per_mil_tokens: 4.5,
      input_cache_read_cost_per_mil_tokens: 0.0375,
      input_audio_cost_per_mil_tokens: 3,
      output_audio_cost_per_mil_tokens: 12,
      input_audio_cache_read_cost_per_mil_tokens: 0.15,
    },
  ]);
  // Google bills Duplex for session time and thinking tokens, so one rate has both.
  expect(models["gemini-live-duplex-1"].pricing?.google?.standard).toEqual([
    {
      input_cost_per_mil_tokens: 1.5,
      output_cost_per_mil_tokens: 7.5,
      input_cache_read_cost_per_mil_tokens: 0.075,
      audio_duration_cost_per_second: 0.09 / 60,
      audio_standby_cost_per_second: 0.02 / 60,
    },
  ]);
  expect(getModelEndpointTypes("gemini-live-1")).toEqual([]);
  expect(getModelEndpointTypes("gemini-live-duplex-1")).toEqual([]);
});

it("routes Vertex only through publishers/ IDs that have a bare twin", () => {
  const models = getAvailableModels();
  const twins = Object.keys(models).filter(
    (name) => name.startsWith("publishers/") && !models[name].retired,
  );
  for (const twin of twins) {
    const name = twin.split("/models/")[1];
    if (!models[name] || models[name].retired) continue;
    expect(getDirectModelEndpointTypes(name), name).not.toContain("vertex");
  }
});

it("Uses available providers for Fireworks model endpoint types", () => {
  expect(getModelEndpointTypes("accounts/fireworks/models/minimax-m3")).toEqual(
    ["fireworks"],
  );
});

it.each([
  { name: "direct", lookup: getDirectModelEndpointTypes },
  { name: "fallback-aware", lookup: getModelEndpointTypes },
])("$name endpoint lookup includes all GPT-6.1 Sol providers", ({ lookup }) => {
  expect(lookup("gpt-6.1-sol")).toEqual(
    expect.arrayContaining(raw_models["gpt-6.1-sol"].available_providers),
  );
});

it("Marks models as deprecated once deprecation date has been reached", () => {
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      multimodal: true,
      input_cost_per_mil_tokens: 0.8,
      output_cost_per_mil_tokens: 4,
      input_cache_read_cost_per_mil_tokens: 0.08,
      input_cache_write_cost_per_mil_tokens: 1,
      parent: "claude-3-5-haiku-latest",
      max_input_tokens: 200000,
      max_output_tokens: 8192,
      deprecation_date: "2026-01-10",
    },
  });
  expect(result["testModel"].deprecated).toBe(true);
});

it("Does not deprecate models if deprecation date has not yet passed", () => {
  const now = new Date();
  const oneYearFromNow = new Date(
    now.setFullYear(now.getFullYear() + 1),
  ).toDateString();
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      multimodal: true,
      input_cost_per_mil_tokens: 0.8,
      output_cost_per_mil_tokens: 4,
      input_cache_read_cost_per_mil_tokens: 0.08,
      input_cache_write_cost_per_mil_tokens: 1,
      parent: "claude-3-5-haiku-latest",
      max_input_tokens: 200000,
      max_output_tokens: 8192,
      deprecation_date: oneYearFromNow,
    },
  });
  expect(result["testModel"].deprecated).toBe(undefined);
});

it("Marks models as retired once retirement date has been reached", () => {
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      retirement_date: "2026-01-10",
    },
  });
  expect(result["testModel"].retired).toBe(true);
  expect(result["testModel"].deprecated).toBe(true);
});

it("Marks retired models as deprecated", () => {
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      retired: true,
    },
  });
  expect(result["testModel"].deprecated).toBe(true);
});

it("Does not retire models if retirement date has not yet passed", () => {
  const now = new Date();
  const oneYearFromNow = new Date(
    now.setFullYear(now.getFullYear() + 1),
  ).toDateString();
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      retirement_date: oneYearFromNow,
    },
  });
  expect(result["testModel"].retired).toBe(undefined);
  expect(result["testModel"].deprecated).toBe(undefined);
});

it("Ignores malformed retirement dates", () => {
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      retirement_date: "not a date",
    },
  });
  expect(result["testModel"].retired).toBe(undefined);
});

it("normalizes Cursor CLI reasoning-effort slugs to the base model for cost", () => {
  const known = new Set(["claude-opus-4-8", "gpt-5.3-codex", "gemini-2.5-pro"]);
  const isKnown = (name: string) => known.has(name);

  expect(normalizeModelNameForCost("claude-opus-4-8", isKnown)).toBe(
    "claude-opus-4-8",
  );

  for (const slug of [
    "claude-opus-4-8-low",
    "claude-opus-4-8-medium",
    "claude-opus-4-8-high",
    "claude-opus-4-8-xhigh",
    "claude-opus-4-8-max",
    "claude-opus-4-8-thinking-high",
    "claude-opus-4-8-thinking-max",
  ]) {
    expect(normalizeModelNameForCost(slug, isKnown)).toBe("claude-opus-4-8");
  }
  expect(normalizeModelNameForCost("gpt-5.3-codex-low", isKnown)).toBe(
    "gpt-5.3-codex",
  );
  expect(
    normalizeModelNameForCost(" Claude-Opus-4-8-Thinking-High ", isKnown),
  ).toBe("claude-opus-4-8");

  expect(
    normalizeModelNameForCost("some-unknown-model-high", isKnown),
  ).toBeUndefined();
  expect(normalizeModelNameForCost("gpt-9-max", isKnown)).toBeUndefined();
  expect(normalizeModelNameForCost("gemini-2.5-pro-high", isKnown)).toBe(
    "gemini-2.5-pro",
  );
});

it("prefers exact catalog entries over Cursor model normalization", () => {
  const known = new Set(["gpt-5.3-codex", "gpt-5.3-codex-low"]);
  expect(
    normalizeModelNameForCost("gpt-5.3-codex-low", (name) => known.has(name)),
  ).toBe("gpt-5.3-codex-low");
});

it("does not strip -fast, which can denote a distinct model", () => {
  const known = new Set(["grok-4"]);
  const isKnown = (name: string) => known.has(name);
  expect(normalizeModelNameForCost("grok-4-fast", isKnown)).toBeUndefined();
});

it("Ignores malformed deprecation dates", () => {
  const result = markModelsPastDeprecationDate({
    testModel: {
      format: "anthropic",
      flavor: "chat",
      multimodal: true,
      input_cost_per_mil_tokens: 0.8,
      output_cost_per_mil_tokens: 4,
      input_cache_read_cost_per_mil_tokens: 0.08,
      input_cache_write_cost_per_mil_tokens: 1,
      parent: "claude-3-5-haiku-latest",
      max_input_tokens: 200000,
      max_output_tokens: 8192,
      deprecation_date: "not a date",
    },
  });
  expect(result["testModel"].deprecated).toBe(undefined);
});

it("resolves voice model providers and preserves voice flavors", () => {
  for (const [model, flavor] of [
    ["gpt-realtime-2.1", "realtime"],
    ["gpt-live-1", "live"],
    ["gpt-live-1.1", "live"],
  ]) {
    const models = z.record(ModelSchema).parse(raw_models);
    expect(models[model].flavor).toEqual(flavor);
    expect(getModelEndpointTypes(model)).toEqual(["openai"]);
  }
});

// Distinguish dedicated audio endpoints from Chat Completions with audio.
it.each([
  ["tts-1", "speech"],
  ["gpt-4o-mini-tts", "speech"],
  ["whisper-1", "transcription"],
  ["gpt-4o-transcribe-diarize", "transcription"],
  ["accounts/fireworks/models/whisper-v3-turbo", "transcription"],
  ["grok-voice-transcribe-2.0", "transcription"],
  ["gpt-audio", "chat"],
  ["gpt-4o-mini-audio-preview", "chat"],
])("classifies %s as %s in the catalog", (model, flavor) => {
  expect(getAvailableModels()[model]?.flavor).toBe(flavor);
});

it("defines GPT-Live 1.1 like GPT-Live 1 without unverified metadata", () => {
  expect(raw_models["gpt-live-1.1"]).toEqual({
    ...raw_models["gpt-live-1"],
    displayName: "GPT-Live 1.1",
  });
  expect(Object.keys(raw_models["gpt-live-1.1"]).sort()).toEqual([
    "available_providers",
    "displayName",
    "flavor",
    "format",
    "pricing",
  ]);
});

// Nace's /v1/decisions uses the OpenAI wire format, not OpenAI credentials.
it.each([
  ["drex-max-v1.2", true, 262144],
  ["drex-max-v1.1", true, 262144],
  ["drex-max-finance", true, 262144],
  ["drex-v2.0", true, 262144],
] as const)(
  "routes %s only to Nace with decision capabilities and input-only pricing",
  (model, multimodal, maxInputTokens) => {
    expect(ModelSchema.parse(raw_models[model])).toMatchObject({
      format: "openai",
      flavor: "decisions",
      multimodal,
      max_input_tokens: maxInputTokens,
      supports_decisions: true,
      supports_streaming: false,
      input_cost_per_mil_tokens: 0.03,
      output_cost_per_mil_tokens: 0,
      available_providers: ["nace"],
    });
    expect(getDirectModelEndpointTypes(model)).toEqual(["nace"]);
    expect(getModelEndpointTypes(model)).toEqual(["nace"]);
  },
);
