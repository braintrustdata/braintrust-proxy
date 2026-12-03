import { expect } from "vitest";
import { it, vi } from "vitest";
import raw_models from "./model_list.json";
import {
  getAvailableModels,
  markModelsPastDeprecationDate,
  ModelSchema,
  ModelPricingSchema,
  PricingTiers,
  normalizeModelNameForCost,
} from "./models";
import { z } from "zod";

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
    for (const [provider, tiers] of Object.entries(models[name].pricing!)) {
      expect(models[name].available_providers, name).toContain(provider);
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
