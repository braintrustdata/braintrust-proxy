import { describe, expect, it } from "vitest";
import {
  AISecretTypes,
  APISecretSchema,
  EndpointProviderToBaseURL,
  getAvailableModels,
  getDirectModelEndpointTypes,
  ModelSchema,
} from "./index";

// https://docs.relace.ai/docs/open-models/quickstart (2026-11-30).
// Public prices are USD per million tokens. The documented 1M context is
// stored conservatively as 1,000,000; output limits are not documented.
const openModels = [
  ["deepseek-ai/DeepSeek-V4-Flash-0423", 0.0277, 1.28, 0.0277],
  ["deepseek-ai/DeepSeek-V4-Flash-0731", 0.07, 0.14, 0.014],
  ["deepseek-ai/DeepSeek-V4-Pro", 0.45, 3, 0.09],
  ["deepseek-ai/DeepSeek-V4-Pro-0813", 0.5, 2, 0.05],
  ["deepseek-ai/DeepSeek-V4.1-Flash", 0.2, 0.6, 0.008],
  ["deepseek-ai/DeepSeek-V4.1-Flash-1017", 0.2, 0.6, 0.008],
  ["z-ai/glm-5.2", 0.4, 4, 0.08],
  ["z-ai/glm-5.3", 0.75, 2.4, 0.075],
  ["z-ai/glm-5.3-flash", 0.075, 0.5, 0.0075],
  ["moonshotai/kimi-k3", 2, 14, 0.3],
] as const;

describe("Relace Open Models", () => {
  it("accepts the built-in provider and its default secret", () => {
    expect(AISecretTypes.RELACE_API_KEY).toBe("relace");
    expect(EndpointProviderToBaseURL.relace).toBe(
      "https://models.relace.ai/v1",
    );
    expect(
      APISecretSchema.parse({
        type: AISecretTypes.RELACE_API_KEY,
        name: "RELACE_API_KEY",
        secret: "test-relace-key",
      }).type,
    ).toBe("relace");
  });

  it("lists exactly the documented chat models", () => {
    const models = getAvailableModels();
    expect(
      Object.keys(models)
        .filter((id) => models[id].available_providers?.includes("relace"))
        .sort(),
    ).toEqual(
      [
        ...openModels.map(([id]) => id),
        "relace-apply-3",
        "relace-search",
      ].sort(),
    );
  });

  it.each(openModels)(
    "%s has an active chat route with documented standard prices",
    (id, input, output, cachedInput) => {
      const model = ModelSchema.parse(getAvailableModels()[id]);
      expect(model.format).toBe("openai");
      expect(model.flavor).toBe("chat");
      expect(model.retired).not.toBe(true);
      expect(model.supports_streaming).toBe(true);
      expect(model.streaming_only).not.toBe(true);
      expect(model.providers?.relace).toEqual({ max_input_tokens: 1_000_000 });
      expect(getDirectModelEndpointTypes(id)).toContain("relace");
      expect(model.pricing?.relace).toEqual({
        standard: [
          {
            input_cost_per_mil_tokens: input,
            output_cost_per_mil_tokens: output,
            input_cache_read_cost_per_mil_tokens: cachedInput,
            endpoints: ["models.relace.ai"],
          },
        ],
      });
    },
  );

  it("keeps existing provider routes and prices on shared models", () => {
    const models = getAvailableModels();
    expect(
      getDirectModelEndpointTypes("deepseek-ai/DeepSeek-V4.1-Flash"),
    ).toEqual(["baseten", "fireworks", "together", "relace"]);
    expect(getDirectModelEndpointTypes("z-ai/glm-5.3")).toEqual([
      "relace",
      "openrouter",
    ]);
    expect(models["z-ai/glm-5.3"].input_cost_per_mil_tokens).toBe(0.0699);
    expect(models["z-ai/glm-5.3"].pricing?.openrouter?.fast).toBeDefined();
    expect(
      models["deepseek-ai/DeepSeek-V4.1-Flash"].pricing?.together?.standard,
    ).toHaveLength(2);
    expect(
      models["deepseek-ai/DeepSeek-V4-Pro"].providers?.together
        ?.retirement_date,
    ).toBe("2026-08-27");
  });

  it.each(["relace-apply-3", "relace-search"])(
    "routes %s to Relace and keeps its relace/ ID on OpenRouter",
    (id) => {
      const models = getAvailableModels();
      expect(getDirectModelEndpointTypes(id)).toEqual(["relace"]);
      expect(models[id].available_providers).toEqual(["relace"]);
      expect(getDirectModelEndpointTypes(`relace/${id}`)).toEqual([
        "openrouter",
      ]);
      expect(models[`relace/${id}`].available_providers).toEqual([
        "openrouter",
      ]);
      expect(models[`relace/${id}`].pricing?.relace).toBeUndefined();
    },
  );
});
