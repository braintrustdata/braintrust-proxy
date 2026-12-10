import { z } from "zod";
import {
  PricingTiers,
  type ModelEndpointType,
  type PricingRate,
  type PricingTier,
  type StoredModelSpec as ModelSpec,
} from "../schema/models";
import { isSupportedTranslatedModelName } from "./model_name_translation";

// Vercel AI Gateway's public model directory. Prices are per-token decimal
// strings; tier bounds are [min, max). No API key is required.
export const VERCEL_PROVIDER = "vercel_ai_gateway" satisfies ModelEndpointType;
export const VERCEL_MODELS_URL = "https://ai-gateway.vercel.sh/v1/models";

const price = z.string().nullish().catch(undefined);
const priceTiers = z
  .array(
    z.object({
      cost: z.string(),
      min: z.number().nullish(),
      max: z.number().nullish(),
    }),
  )
  .nullish()
  .catch(undefined);
const priceFields = {
  input: price,
  prompt: price,
  output: price,
  completion: price,
  input_cache_read: price,
  input_cache_write: price,
  audio_input_token_cost: price,
  input_tiers: priceTiers,
  prompt_tiers: priceTiers,
  output_tiers: priceTiers,
  completion_tiers: priceTiers,
  input_cache_read_tiers: priceTiers,
  input_cache_write_tiers: priceTiers,
};
const priceBlockSchema = z.object({
  ...priceFields,
  long_context: z
    .object({ threshold: z.number(), ...priceFields })
    .nullish()
    .catch(undefined),
});
const serviceTiersSchema = z
  .record(priceBlockSchema)
  .nullish()
  .catch(undefined);

const vercelModelSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  type: z.string().nullish(),
  context_window: z.number().nullish().catch(undefined),
  max_tokens: z.number().nullish().catch(undefined),
  tags: z.array(z.string()).nullish().catch(undefined),
  modalities: z
    .object({
      input: z.array(z.string()).nullish(),
      output: z.array(z.string()).nullish(),
    })
    .nullish()
    .catch(undefined),
  deprecated_at: z.union([z.number(), z.string()]).nullish().catch(undefined),
  pricing: priceBlockSchema
    .extend({
      fast: priceBlockSchema.nullish().catch(undefined),
      service_tiers: serviceTiersSchema,
      regional: z
        .record(
          priceBlockSchema.extend({
            fast: priceBlockSchema.nullish().catch(undefined),
          }),
        )
        .nullish()
        .catch(undefined),
    })
    .nullish()
    .catch(undefined),
});
const vercelModelListSchema = z.object({ data: z.array(vercelModelSchema) });
export type VercelModel = z.infer<typeof vercelModelSchema>;

const vercelEndpointSchema = z.object({
  provider_name: z.string(),
  status: z.number().nullish().catch(undefined),
  tags: z.array(z.string()).nullish().catch(undefined),
  pricing: priceBlockSchema
    .extend({ service_tiers: serviceTiersSchema })
    .nullish()
    .catch(undefined),
  inference_regions: z
    .array(
      z.object({
        geo_region: z.string().nullish(),
        pricing: priceBlockSchema.nullish().catch(undefined),
      }),
    )
    .nullish()
    .catch(undefined),
});
const vercelEndpointsSchema = z.object({
  data: z.object({ endpoints: z.array(vercelEndpointSchema) }),
});
export type VercelEndpoint = z.infer<typeof vercelEndpointSchema>;

type PriceFields = z.infer<z.ZodObject<typeof priceFields>>;
type PriceBlock = z.infer<typeof priceBlockSchema>;
type PriceTier = NonNullable<PriceFields["input_tiers"]>[number];

export async function fetchVercelModels(): Promise<VercelModel[]> {
  const response = await fetch(VERCEL_MODELS_URL, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw new Error(
      `GET ${VERCEL_MODELS_URL} returned HTTP ${response.status}`,
    );
  }
  return vercelModelListSchema.parse(await response.json()).data;
}

// Returns null when Vercel has no endpoint listing for the ID (HTTP 404, as for
// `-batch` IDs); the model directory's prices still apply.
export async function fetchVercelEndpoints(
  id: string,
): Promise<VercelEndpoint[] | null> {
  const url = `${VERCEL_MODELS_URL}/${id.split("/").map(encodeURIComponent).join("/")}/endpoints`;
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`GET ${url} returned HTTP ${response.status}`);
  }
  return vercelEndpointsSchema.parse(await response.json()).data.endpoints;
}

export function isSupportedVercelModel(model: VercelModel): boolean {
  return (
    model.type === "language" &&
    (model.modalities?.output ?? ["text"]).every(
      (modality) => modality === "text",
    )
  );
}

// `-fast`/`-batch` IDs are separately priced service tiers of another ID.
export function isVercelVariantId(id: string): boolean {
  return /-(?:fast|batch)$/.test(id);
}

// Drop the creator prefix; Anthropic IDs also turn version dots into dashes
// (`anthropic/claude-opus-5.5` -> `claude-opus-5-5`). Nothing else is
// normalized, so `deepseek/deepseek-v3.2` never matches `deepseek.v3.2`.
export function vercelCanonicalId(id: string): string | null {
  const slash = id.indexOf("/");
  const creator = id.slice(0, slash);
  const name = id.slice(slash + 1);
  if (slash <= 0 || !name || name.includes("/")) {
    return null;
  }
  return creator === "anthropic" ? name.replace(/(\d)\.(?=\d)/g, "$1-") : name;
}

// The existing model a Vercel ID serves through `fallback_models`, if any.
export function vercelLinkTarget(
  models: Readonly<Record<string, ModelSpec>>,
  id: string,
): string | null {
  const canonical = vercelCanonicalId(id);
  if (!canonical || canonical === id || isVercelVariantId(id)) {
    return null;
  }
  // A deprecated catalog name can be an older model than the one Vercel's
  // alias serves now (mistral-small is 32k, mistral/mistral-small is Small 4).
  return Object.prototype.hasOwnProperty.call(models, canonical) &&
    !models[canonical].retired &&
    !models[canonical].deprecated
    ? canonical
    : null;
}

export function vercelRetirementDate(
  model: Pick<VercelModel, "deprecated_at">,
): string | undefined {
  const value = model.deprecated_at;
  if (value == null || value === "") {
    return undefined;
  }
  const date = new Date(
    typeof value === "number" && value < 1e12 ? value * 1000 : value,
  );
  return Number.isNaN(date.getTime())
    ? undefined
    : date.toISOString().slice(0, 10);
}

export function parseVercelRetirementDates(
  models: VercelModel[],
): Map<string, string> {
  return new Map(
    models.flatMap((model) => {
      const date = vercelRetirementDate(model);
      return date ? [[model.id, date]] : [];
    }),
  );
}

const PRICE_SOURCES = [
  [
    "input_cost_per_mil_tokens",
    (block: PriceFields) => [
      block.input ?? block.prompt,
      block.input_tiers ?? block.prompt_tiers,
    ],
  ],
  [
    "output_cost_per_mil_tokens",
    (block: PriceFields) => [
      block.output ?? block.completion,
      block.output_tiers ?? block.completion_tiers,
    ],
  ],
  [
    "input_cache_read_cost_per_mil_tokens",
    (block: PriceFields) => [
      block.input_cache_read,
      block.input_cache_read_tiers,
    ],
  ],
  [
    "input_cache_write_cost_per_mil_tokens",
    (block: PriceFields) => [
      block.input_cache_write,
      block.input_cache_write_tiers,
    ],
  ],
  [
    "input_audio_cost_per_mil_tokens",
    (block: PriceFields) => [block.audio_input_token_cost, undefined],
  ],
] as const satisfies ReadonlyArray<
  readonly [
    keyof PricingRate & keyof ModelSpec,
    (
      block: PriceFields,
    ) => readonly [string | null | undefined, PriceTier[] | null | undefined],
  ]
>;
type PriceField = (typeof PRICE_SOURCES)[number][0];
export const VERCEL_PRICE_FIELDS: readonly PriceField[] = PRICE_SOURCES.map(
  ([field]) => field,
);
type Prices = Partial<Record<PriceField, number>>;

export function vercelPerMillion(
  raw: string | null | undefined,
): number | undefined {
  if (raw == null || raw.trim() === "") {
    return undefined;
  }
  const cost = Number(raw);
  return Number.isFinite(cost) && cost >= 0
    ? Number((cost * 1_000_000).toFixed(8))
    : undefined;
}

export function vercelTopLevelPrices(model: VercelModel): Prices {
  const prices: Prices = {};
  for (const [field, source] of PRICE_SOURCES) {
    const value = model.pricing
      ? vercelPerMillion(source(model.pricing)[0])
      : undefined;
    if (value !== undefined) {
      prices[field] = value;
    }
  }
  return prices;
}

const samePrices = (
  a: Pick<PricingRate, PriceField>,
  b: Pick<PricingRate, PriceField>,
) => VERCEL_PRICE_FIELDS.every((field) => a[field] === b[field]);

// Split Vercel's [min, max) prompt-length tiers into rows with inclusive
// catalog bounds, merging adjacent rows that have the same prices.
function tieredRates(block: PriceFields): PricingRate[] {
  const sources = PRICE_SOURCES.map(([field, source]) => {
    const [flat, tiers] = source(block);
    return { field, flat: vercelPerMillion(flat), tiers: tiers ?? [] };
  });
  const starts = [
    ...new Set([
      0,
      ...sources.flatMap(({ tiers }) =>
        tiers.flatMap((tier) => [
          tier.min ?? 0,
          ...(tier.max ? [tier.max] : []),
        ]),
      ),
    ]),
  ].sort((a, b) => a - b);
  const rates: PricingRate[] = [];
  starts.forEach((start, index) => {
    const end = starts[index + 1];
    const rate: PricingRate = {};
    for (const { field, flat, tiers } of sources) {
      const value = tiers.length
        ? vercelPerMillion(
            tiers.find(
              (tier) =>
                (tier.min ?? 0) <= start &&
                (tier.max == null || start < tier.max),
            )?.cost,
          )
        : flat;
      if (value !== undefined) {
        rate[field] = value;
      }
    }
    const previous = rates[rates.length - 1];
    if (previous && samePrices(previous, rate)) {
      if (end === undefined) {
        delete previous.max_input_tokens;
      } else {
        previous.max_input_tokens = end - 1;
      }
      return;
    }
    if (start > 0) {
      rate.min_input_tokens = start;
    }
    if (end !== undefined) {
      rate.max_input_tokens = end - 1;
    }
    rates.push(rate);
  });
  return rates.filter((rate) =>
    VERCEL_PRICE_FIELDS.some((field) => rate[field] !== undefined),
  );
}

function blockRates(block: PriceBlock | null | undefined): PricingRate[] {
  if (!block) {
    return [];
  }
  const rates = tieredRates(block);
  const long = block.long_context;
  if (!long || long.threshold <= 0) {
    return rates;
  }
  return [
    ...rates.flatMap((rate) =>
      (rate.min_input_tokens ?? 0) >= long.threshold
        ? []
        : [
            {
              ...rate,
              max_input_tokens: Math.min(
                rate.max_input_tokens ?? Infinity,
                long.threshold - 1,
              ),
            },
          ],
    ),
    ...tieredRates(long).flatMap((rate) =>
      (rate.max_input_tokens ?? Infinity) < long.threshold
        ? []
        : [
            {
              ...rate,
              min_input_tokens: Math.max(
                rate.min_input_tokens ?? 0,
                long.threshold,
              ),
            },
          ],
    ),
  ];
}

const withConditions = (
  rates: PricingRate[],
  endpoint: string | undefined,
  inferenceGeo?: string,
): PricingRate[] =>
  rates.map((rate) => ({
    ...rate,
    ...(endpoint && { endpoints: [endpoint] }),
    ...(inferenceGeo && { inference_geo: inferenceGeo }),
  }));

const RATE_KEY_ORDER = [
  ...VERCEL_PRICE_FIELDS,
  "endpoints",
  "inference_geo",
  "min_input_tokens",
  "max_input_tokens",
] as const satisfies ReadonlyArray<keyof PricingRate>;

function orderRate(rate: PricingRate): PricingRate {
  return Object.fromEntries(
    RATE_KEY_ORDER.flatMap((key) =>
      rate[key] === undefined ? [] : [[key, rate[key]]],
    ),
  );
}

// Merge rows that differ only by upstream, and drop `endpoints` from rows that
// every active upstream shares.
function mergeEndpointRates(
  rates: PricingRate[],
  endpointNames: readonly string[],
): PricingRate[] {
  const merged = new Map<string, PricingRate>();
  for (const { endpoints, ...rate } of rates) {
    const key = JSON.stringify([orderRate(rate), endpoints === undefined]);
    const existing = merged.get(key);
    if (existing?.endpoints && endpoints) {
      existing.endpoints = [...new Set([...existing.endpoints, ...endpoints])];
    } else if (!existing) {
      merged.set(key, { ...rate, ...(endpoints && { endpoints }) });
    }
  }
  const compareText = (a = "", b = "") => (a < b ? -1 : a > b ? 1 : 0);
  const compareRates = (a: PricingRate, b: PricingRate) =>
    Number(!!a.endpoints) - Number(!!b.endpoints) ||
    compareText(a.endpoints?.join(","), b.endpoints?.join(",")) ||
    compareText(a.inference_geo ?? "", b.inference_geo ?? "") ||
    (a.min_input_tokens ?? 0) - (b.min_input_tokens ?? 0);
  return [...merged.values()]
    .map((rate) => {
      if (
        rate.endpoints &&
        endpointNames.every((name) => rate.endpoints?.includes(name))
      ) {
        const { endpoints: _endpoints, ...rest } = rate;
        return orderRate(rest);
      }
      return orderRate({ ...rate, endpoints: rate.endpoints?.sort() });
    })
    .sort(compareRates);
}

const isPricingTier = (tier: string): tier is PricingTier =>
  (PricingTiers as readonly string[]).includes(tier);

const activeEndpoints = (endpoints: VercelEndpoint[] | null) =>
  (endpoints ?? []).filter((endpoint) => (endpoint.status ?? 0) === 0);

// Rates for `pricing.vercel_ai_gateway`. Endpoint prices are attributed to
// Vercel's upstream `provider_name`; without an endpoint listing, the model
// directory's prices apply to the whole ID.
export function vercelPricing(
  model: VercelModel,
  endpoints: VercelEndpoint[] | null,
): Partial<Record<PricingTier, PricingRate[]>> {
  const pricing = model.pricing;
  const active = activeEndpoints(endpoints);
  const candidates: Partial<Record<PricingTier, PricingRate[]>> = {};
  const add = (tier: string, rates: PricingRate[]) => {
    if (!isPricingTier(tier)) {
      console.warn(`  [REVIEW] ${model.id}: unsupported Vercel tier ${tier}`);
      return;
    }
    if (rates.length > 0) {
      (candidates[tier] ??= []).push(...rates);
    }
  };
  if (active.length > 0) {
    for (const endpoint of active) {
      const name = endpoint.provider_name;
      add("standard", withConditions(blockRates(endpoint.pricing), name));
      for (const region of endpoint.inference_regions ?? []) {
        if (region.geo_region === "us") {
          add(
            "standard",
            withConditions(blockRates(region.pricing), name, "us"),
          );
        }
      }
      for (const [tier, block] of Object.entries(
        endpoint.pricing?.service_tiers ?? {},
      )) {
        add(tier, withConditions(blockRates(block), name));
      }
    }
  } else {
    add("standard", blockRates(pricing));
    add(
      "standard",
      withConditions(blockRates(pricing?.regional?.us), undefined, "us"),
    );
    for (const [tier, block] of Object.entries(pricing?.service_tiers ?? {})) {
      add(tier, blockRates(block));
    }
  }
  const fastEndpoints = active
    .filter((endpoint) => endpoint.tags?.includes("fast"))
    .map((endpoint) => endpoint.provider_name);
  for (const name of fastEndpoints.length > 0 ? fastEndpoints : [undefined]) {
    add("fast", withConditions(blockRates(pricing?.fast), name));
    add(
      "fast",
      withConditions(blockRates(pricing?.regional?.us?.fast), name, "us"),
    );
  }
  const endpointNames = [...new Set(active.map((e) => e.provider_name))];
  return Object.fromEntries(
    PricingTiers.flatMap((tier) => {
      const rates = candidates[tier];
      return rates ? [[tier, mergeEndpointRates(rates, endpointNames)]] : [];
    }),
  );
}

function vercelLimits(model: VercelModel) {
  return {
    ...(model.context_window &&
      model.context_window > 0 && { max_input_tokens: model.context_window }),
    ...(model.max_tokens &&
      model.max_tokens > 0 && { max_output_tokens: model.max_tokens }),
  };
}

function setVercelPricing(
  spec: ModelSpec,
  tiers: Partial<Record<PricingTier, PricingRate[]>>,
  topLevel?: Prices,
) {
  const rates = { ...tiers };
  const standard = rates.standard;
  if (
    topLevel &&
    standard?.length === 1 &&
    Object.keys(standard[0]).every((key) =>
      (VERCEL_PRICE_FIELDS as readonly string[]).includes(key),
    ) &&
    samePrices(standard[0], topLevel)
  ) {
    delete rates.standard;
  }
  const { [VERCEL_PROVIDER]: _previous, ...others } = spec.pricing ?? {};
  const pricing = Object.keys(rates).length
    ? { ...others, [VERCEL_PROVIDER]: rates }
    : others;
  if (Object.keys(pricing).length) {
    spec.pricing = pricing;
  } else {
    delete spec.pricing;
  }
}

// Without per-provider metadata, an entry's limits describe the providers it
// already lists; keep them there so adding Vercel's limits doesn't replace them.
function listedProviderLimits(
  spec: ModelSpec,
  providers: readonly ModelEndpointType[],
): NonNullable<ModelSpec["providers"]> {
  const limits = {
    ...(spec.max_input_tokens != null && {
      max_input_tokens: spec.max_input_tokens,
    }),
    ...(spec.max_output_tokens != null && {
      max_output_tokens: spec.max_output_tokens,
    }),
  };
  return Object.fromEntries(
    providers
      .filter((provider) => provider !== VERCEL_PROVIDER)
      .map((provider) => [provider, { ...limits }]),
  );
}

// Gaining a providers map makes the catalog's provider order replace the
// index.ts route order, so keep the order the entry already routes in.
function inRouteOrder(
  providers: readonly ModelEndpointType[],
  routed: readonly ModelEndpointType[],
): ModelEndpointType[] {
  return [
    ...routed.filter((provider) => providers.includes(provider)),
    ...providers.filter((provider) => !routed.includes(provider)),
  ];
}

// Linked IDs reuse the display name of the model they serve.
function newVercelModel(
  model: VercelModel,
  tiers: Partial<Record<PricingTier, PricingRate[]>>,
  linkedDisplayName?: string | null,
): ModelSpec {
  const prices = vercelTopLevelPrices(model);
  const limits = vercelLimits(model);
  const retirementDate = vercelRetirementDate(model);
  const displayName = linkedDisplayName || model.name?.trim();
  const spec: ModelSpec = {
    format: "openai",
    flavor: "chat",
    ...prices,
    ...(model.modalities?.input?.includes("image") && { multimodal: true }),
    ...(model.tags?.includes("reasoning") && { reasoning: true }),
    ...(displayName && { displayName }),
    ...limits,
    available_providers: [VERCEL_PROVIDER],
    providers: {
      [VERCEL_PROVIDER]: {
        ...(retirementDate && { retirement_date: retirementDate }),
        ...limits,
      },
    },
  };
  setVercelPricing(spec, tiers, prices);
  return spec;
}

export type VercelCatalogPlan = {
  models: Record<string, ModelSpec>;
  added: string[];
  unions: string[];
  updated: string[];
  links: { model: string; fallback: string }[];
  skipped: { id: string; reason: string }[];
};

// Key = Vercel's ID. Existing keys gain the provider and
// `pricing.vercel_ai_gateway`; their top-level prices change only when Vercel is
// their sole provider. New keys use Vercel's listed prices. Non-variant IDs
// link to their canonical model through `fallback_models`.
export function planVercelCatalog(
  catalog: Readonly<Record<string, ModelSpec>>,
  vercelModels: readonly VercelModel[],
  endpointsById: ReadonlyMap<string, VercelEndpoint[] | null>,
  isExcluded: (id: string) => boolean = () => false,
  routedProviders: (id: string) => readonly ModelEndpointType[] = () => [],
): VercelCatalogPlan {
  const models: Record<string, ModelSpec> = structuredClone({ ...catalog });
  const plan: VercelCatalogPlan = {
    models,
    added: [],
    unions: [],
    updated: [],
    links: [],
    skipped: [],
  };
  for (const model of vercelModels) {
    const { id } = model;
    const canonical = vercelCanonicalId(id);
    const skip = (reason: string) => plan.skipped.push({ id, reason });
    if (!isSupportedVercelModel(model)) {
      skip("not a text-output language model");
      continue;
    }
    if (!canonical || !isSupportedTranslatedModelName(id, VERCEL_PROVIDER)) {
      skip("unsupported model ID");
      continue;
    }
    if (isExcluded(id) || isExcluded(canonical)) {
      skip("excluded from sync");
      continue;
    }
    const endpoints = endpointsById.get(id) ?? null;
    if (endpoints && activeEndpoints(endpoints).length === 0) {
      skip("no active endpoints");
      continue;
    }
    const tiers = vercelPricing(model, endpoints);
    const target = vercelLinkTarget(models, id);
    const existing = Object.prototype.hasOwnProperty.call(models, id)
      ? models[id]
      : undefined;
    if (existing) {
      if (existing.providers?.[VERCEL_PROVIDER]?.retired) {
        skip("retired on Vercel AI Gateway");
        continue;
      }
      const before = JSON.stringify(existing);
      // Other providers' retirements stay in their `providers` entries.
      if (existing.retired) {
        delete existing.retired;
      }
      const listed = existing.available_providers ?? [];
      const providers = existing.providers
        ? listed
        : inRouteOrder(listed, routedProviders(id));
      if (!providers.includes(VERCEL_PROVIDER)) {
        existing.available_providers = [...providers, VERCEL_PROVIDER];
        plan.unions.push(id);
      }
      const retirementDate = vercelRetirementDate(model);
      existing.providers = {
        ...(existing.providers ?? listedProviderLimits(existing, providers)),
        [VERCEL_PROVIDER]: {
          ...(existing.providers?.[VERCEL_PROVIDER] ??
            (retirementDate && { retirement_date: retirementDate })),
          ...vercelLimits(model),
        },
      };
      // Retired providers count too: their spans still price at top level.
      const soleProvider = Object.keys(existing.providers).every(
        (provider) => provider === VERCEL_PROVIDER,
      );
      const prices = soleProvider ? vercelTopLevelPrices(model) : undefined;
      if (prices) {
        for (const field of VERCEL_PRICE_FIELDS) {
          if (prices[field] === undefined) {
            delete existing[field];
          } else {
            existing[field] = prices[field];
          }
        }
      }
      if (Object.keys(tiers).length > 0) {
        setVercelPricing(existing, tiers, prices);
      }
      if (JSON.stringify(existing) !== before && !plan.unions.includes(id)) {
        plan.updated.push(id);
      }
    } else {
      models[id] = newVercelModel(
        model,
        tiers,
        target && models[target].displayName,
      );
      plan.added.push(id);
    }
    if (target && !models[target].fallback_models?.includes(id)) {
      models[target].fallback_models = [
        ...(models[target].fallback_models ?? []),
        id,
      ];
      plan.links.push({ model: target, fallback: id });
    }
  }
  return plan;
}
