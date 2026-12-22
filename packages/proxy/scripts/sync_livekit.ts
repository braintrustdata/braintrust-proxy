import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { PricingRate, StoredModelSpec } from "../schema/models";

export const LIVEKIT_PRICING_URL = "https://livekit.com/pricing/inference";

const planPrice = z.object({ amount_micros: z.number().int().nonnegative() });
const rateSchema = z.object({
  metric: z.string(),
  unit: z.object({
    currency: z.string(),
    measure: z.string(),
    per: z.number().positive(),
  }),
  unit_price: z.object({ build: planPrice, ship: planPrice, scale: planPrice }),
});
const pricingSchema = z.object({
  rates: z.array(rateSchema),
  promotion: z
    .object({
      starts_at: z.string().datetime(),
      ends_at: z.string().datetime(),
      regular_rates: z.array(rateSchema),
    })
    .nullish(),
});
const modelSchema = z.object({
  model_id: z.string().min(1),
  is_sunset: z.boolean().optional(),
  available_from: z.string().datetime().nullish(),
  pricing_current: pricingSchema.nullish(),
});
const pageSchema = z.object({
  llmModels: z.array(modelSchema).nonempty(),
  stsModels: z.array(modelSchema).nonempty(),
});

type Rate = z.infer<typeof rateSchema>;
type Models = Record<string, StoredModelSpec>;

export function parseLiveKitPricingPage(html: string) {
  // Read the structured model data shipped with the public pricing page. Its
  // visible table groups upstreams by display name and rounds some prices.
  const stream = Array.from(
    html.matchAll(/<script[^>]*>self\.__next_f\.push\((\[.*?\])\)<\/script>/gs),
    ([, json]) => JSON.parse(json) as unknown[],
  )
    .flatMap(([type, data]) =>
      type === 1 && typeof data === "string" ? [data] : [],
    )
    .join("");
  const row = stream
    .split("\n")
    .find(
      (line) =>
        /^[\da-f]+:\["\$"/.test(line) &&
        line.includes('"llmModels":') &&
        line.includes('"stsModels":'),
    );
  if (!row) {
    throw new Error("LiveKit pricing page did not contain its model catalog");
  }
  const component: unknown[] = JSON.parse(row.slice(row.indexOf(":") + 1));
  return pageSchema.parse(component[3]);
}

function getRate(
  rates: Rate[],
  metric: string,
  measure: string,
  per: number,
): number | undefined {
  const matching = rates.filter((rate) => rate.metric === metric);
  if (matching.length !== 1) return;
  const [{ unit, unit_price: prices }] = matching;
  const micros = prices.build.amount_micros;
  if (
    unit.currency === "usd" &&
    unit.measure === measure &&
    unit.per === per &&
    prices.ship.amount_micros === micros &&
    prices.scale.amount_micros === micros
  ) {
    return micros / 1_000_000;
  }
}

function catalogRate(
  rates: Rate[],
  duration: boolean,
): PricingRate | undefined {
  if (duration) {
    if (rates.some(({ metric }) => metric === "realtime_text_input_messages"))
      return;
    const perMinute = getRate(rates, "realtime_duration_seconds", "minute", 1);
    return perMinute === undefined
      ? undefined
      : { audio_duration_cost_per_second: perMinute / 60 };
  }

  const input = getRate(rates, "input_tokens", "tokens", 1_000_000);
  const output = getRate(rates, "output_tokens", "tokens", 1_000_000);
  const cached = getRate(rates, "cached_input_tokens", "tokens", 1_000_000);
  if (
    input === undefined ||
    output === undefined ||
    (cached === undefined &&
      rates.some(({ metric }) => metric === "cached_input_tokens"))
  )
    return;
  return {
    input_cost_per_mil_tokens: input,
    output_cost_per_mil_tokens: output,
    ...(cached === undefined
      ? {}
      : { input_cache_read_cost_per_mil_tokens: cached }),
  };
}

function standardRates(
  pricing: z.infer<typeof pricingSchema>,
  duration: boolean,
) {
  const current = catalogRate(pricing.rates, duration);
  if (!current) return;
  if (!pricing.promotion) return [current];
  const { starts_at, ends_at, regular_rates } = pricing.promotion;
  const regular = catalogRate(regular_rates, duration);
  if (!regular || Date.parse(starts_at) >= Date.parse(ends_at)) return;
  return [
    { ...current, valid_from: starts_at, valid_until: ends_at },
    { ...regular, valid_from: ends_at },
  ];
}

const legacyLiveKitNames: Readonly<Record<string, string>> = {
  "gpt-live-1": "openai/gpt-live-1",
  "gpt-live-1.1": "openai/gpt-live-1.1",
};

const automatedRateFields = new Set([
  "input_cost_per_mil_tokens",
  "output_cost_per_mil_tokens",
  "input_cache_read_cost_per_mil_tokens",
  "audio_duration_cost_per_second",
]);

export function refreshLiveKitPrices(
  models: Models,
  source: ReturnType<typeof parseLiveKitPricingPage>,
  now = Date.now(),
) {
  const byId = new Map<string, z.infer<typeof modelSchema>[]>();
  for (const model of [...source.llmModels, ...source.stsModels]) {
    if (
      model.is_sunset ||
      (model.available_from && Date.parse(model.available_from) > now)
    )
      continue;
    const upstreams = byId.get(model.model_id) ?? [];
    upstreams.push(model);
    byId.set(model.model_id, upstreams);
  }
  const updated = { ...models };
  const changed: string[] = [];
  const skipped: string[] = [];
  for (const [id, model] of Object.entries(models)) {
    const pricing = model.pricing?.livekit;
    const previous = pricing?.standard;
    if (!pricing || previous === undefined) continue;
    const duration = model.flavor === "live" || model.flavor === "realtime";
    const upstreams = byId.get(legacyLiveKitNames[id] ?? id) ?? [];
    const candidates = upstreams.map(
      ({ pricing_current: current }) =>
        current && standardRates(current, duration),
    );
    const next = candidates[0];
    if (
      (model.flavor !== "chat" && !duration) ||
      !next ||
      !candidates.every((candidate) => isDeepStrictEqual(candidate, next))
    ) {
      skipped.push(id);
      continue;
    }
    if (isDeepStrictEqual(previous, next)) continue;
    if (
      !Array.isArray(previous) ||
      previous.length !== 1 ||
      !Object.keys(previous[0]).every((field) => automatedRateFields.has(field))
    ) {
      skipped.push(id);
      continue;
    }
    updated[id] = {
      ...model,
      pricing: { ...model.pricing, livekit: { ...pricing, standard: next } },
    };
    changed.push(id);
  }
  return { models: updated, changed, skipped };
}

export async function fetchLiveKitPricing() {
  const response = await fetch(LIVEKIT_PRICING_URL, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(`LiveKit pricing page returned HTTP ${response.status}`);
  }
  return parseLiveKitPricingPage(await response.text());
}
