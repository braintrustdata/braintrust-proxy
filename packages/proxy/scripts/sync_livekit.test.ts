import { describe, expect, it } from "vitest";
import type { StoredModelSpec } from "../schema/models";
import { parseLiveKitPricingPage, refreshLiveKitPrices } from "./sync_livekit";

function price(metric: string, micros: number, scale = micros) {
  return {
    metric,
    unit: {
      currency: "usd",
      measure: metric === "realtime_duration_seconds" ? "minute" : "tokens",
      per: metric === "realtime_duration_seconds" ? 1 : 1_000_000,
    },
    unit_price: {
      build: { amount_micros: micros },
      ship: { amount_micros: micros },
      scale: { amount_micros: scale },
    },
  };
}

function pricingPage(llmModels: unknown[], stsModels: unknown[]) {
  const element = JSON.stringify(["$", "$L10", null, { llmModels, stsModels }]);
  // The server component record can span multiple streamed chunks.
  const middle = Math.floor(element.length / 2);
  const pieces = [
    `5:${element.slice(0, middle)}`,
    `${element.slice(middle)}\n`,
  ];
  return pieces
    .map(
      (piece) =>
        `<script>self.__next_f.push(${JSON.stringify([1, piece])})</script>`,
    )
    .join("");
}

const textModel: StoredModelSpec = {
  format: "openai",
  flavor: "chat",
  available_providers: ["openai"],
  pricing: {
    openai: { standard: [{ input_cost_per_mil_tokens: 0.1 }] },
    livekit: {
      standard: [
        { input_cost_per_mil_tokens: 1, output_cost_per_mil_tokens: 2 },
      ],
    },
  },
};
const voiceModel: StoredModelSpec = {
  format: "openai",
  flavor: "realtime",
  available_providers: [],
  pricing: { livekit: { standard: [{ audio_duration_cost_per_second: 0 }] } },
};
const tokenRates = [
  price("input_tokens", 2_000_000),
  price("output_tokens", 3_000_000),
];

describe("LiveKit pricing sync", () => {
  it("refreshes exact existing IDs and retains unrelated prices and routing data", () => {
    const html = pricingPage(
      [
        { model_id: "openai/example", pricing_current: { rates: tokenRates } },
        {
          model_id: "openai/untracked",
          pricing_current: { rates: tokenRates },
        },
      ],
      [{ model_id: "voice/example", pricing_current: { rates: [] } }],
    );
    const { models, changed, skipped } = refreshLiveKitPrices(
      { "openai/example": textModel },
      parseLiveKitPricingPage(html),
    );
    expect(models).toEqual({
      "openai/example": {
        ...textModel,
        pricing: {
          ...textModel.pricing,
          livekit: {
            standard: [
              { input_cost_per_mil_tokens: 2, output_cost_per_mil_tokens: 3 },
            ],
          },
        },
      },
    });
    expect(changed).toEqual(["openai/example"]);
    expect(skipped).toEqual([]);
  });

  it("preserves prices when current upstreams or plans disagree", () => {
    const html = pricingPage(
      [
        { model_id: "openai/example", pricing_current: { rates: tokenRates } },
        {
          model_id: "openai/example",
          pricing_current: {
            rates: [price("input_tokens", 4_000_000), tokenRates[1]],
          },
        },
      ],
      [
        {
          model_id: "voice/example",
          pricing_current: {
            rates: [price("realtime_duration_seconds", 80_000, 64_000)],
          },
        },
      ],
    );
    const original = {
      "openai/example": textModel,
      "voice/example": voiceModel,
    };
    expect(
      refreshLiveKitPrices(original, parseLiveKitPricingPage(html)),
    ).toEqual({
      models: original,
      changed: [],
      skipped: ["openai/example", "voice/example"],
    });
  });

  it("writes a bounded promotion and its regular rate without an overlap", () => {
    const startsAt = "2026-12-14T00:00:00Z";
    const endsAt = "2027-01-13T08:00:00Z";
    const html = pricingPage(
      [{ model_id: "openai/example" }],
      [
        {
          model_id: "voice/example",
          pricing_current: {
            rates: [price("realtime_duration_seconds", 0)],
            promotion: {
              starts_at: startsAt,
              ends_at: endsAt,
              regular_rates: [price("realtime_duration_seconds", 20_000)],
            },
          },
        },
      ],
    );
    const source = parseLiveKitPricingPage(html);
    const { models } = refreshLiveKitPrices(
      { "voice/example": voiceModel },
      source,
    );
    expect(models["voice/example"].pricing?.livekit?.standard).toEqual([
      {
        audio_duration_cost_per_second: 0,
        valid_from: startsAt,
        valid_until: endsAt,
      },
      { audio_duration_cost_per_second: 0.02 / 60, valid_from: endsAt },
    ]);
    expect(refreshLiveKitPrices(models, source)).toEqual({
      models,
      changed: [],
      skipped: [],
    });
  });

  it("rejects a page that has lost its embedded pricing data", () => {
    expect(() => parseLiveKitPricingPage("<html></html>")).toThrow(
      "did not contain",
    );
  });
});
