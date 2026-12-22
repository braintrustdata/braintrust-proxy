import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { ModelEndpointType, ModelSchema } from "../schema/models";
import {
  effectiveProviders,
  parseIndexEndpointTypes,
} from "./reconcile_provider_models";

class ModelEvidenceError extends Error {}

function checkEvidenceResponse(response: Response): void {
  if (response.status === 429 || response.status >= 500) {
    throw new Error(
      `Provider evidence request failed with HTTP ${response.status}`,
    );
  }
}

const providerType = z.enum(ModelEndpointType);
const capability = z.enum([
  "multimodal",
  "o1_like",
  "reasoning",
  "reasoning_budget",
  "supports_streaming",
  "supports_decisions",
  "streaming_only",
]);
const evidenceSchema = z.array(
  z.object({
    model: z.string().min(1),
    provider: z.string().min(1),
    surface: z.string().trim().min(1),
    capability,
    supported: z.boolean(),
    source: z.string().url().startsWith("https://"),
    quote: z.string().trim().min(1),
  }),
);
type Capability = z.infer<typeof capability>;
type Catalog = Record<
  string,
  Partial<Record<Capability, boolean | null>> & {
    available_providers?: string[] | null;
  }
>;
type ProviderMappings = { before: string; after: string };

const priceFieldPattern = /^(.+)_cost_per_(second|(?:mil_)?tokens?)$/;
const priceKeys = Object.keys(ModelSchema.shape).filter((key) =>
  priceFieldPattern.test(key),
);
const priceEvidenceSchema = z.array(
  z.object({
    model: z.string().min(1),
    provider: providerType,
    surface: z.string().trim().min(1),
    field: z.string(),
    value: z.number().nonnegative(),
    source: z.string().url().startsWith("https://"),
    quote: z.string().trim().min(1),
  }),
);
const pricingRoutes: Record<
  ModelEndpointType,
  { domains: string[]; surfaces: string[] } | null
> = {
  anthropic: {
    domains: ["anthropic.com", "claude.com"],
    surfaces: ["Claude API"],
  },
  azure: {
    domains: ["azure.com", "microsoft.com"],
    surfaces: ["Global Standard", "Data Zone Standard"],
  },
  azure_ai_gateway: null,
  baseten: { domains: ["baseten.co"], surfaces: ["Model APIs"] },
  bedrock: { domains: ["aws.amazon.com"], surfaces: ["On-Demand"] },
  braintrust: null,
  cerebras: { domains: ["cerebras.ai"], surfaces: ["Cerebras Inference"] },
  relace: { domains: ["relace.ai"], surfaces: ["Open Models"] },
  cohere: null,
  databricks: {
    domains: ["databricks.com"],
    surfaces: ["Mosaic AI Model Serving"],
  },
  fireworks: { domains: ["fireworks.ai"], surfaces: ["Serverless"] },
  google: {
    domains: ["ai.google.dev", "ai.google", "aistudio.google.com"],
    surfaces: ["Gemini API", "Gemini Developer API"],
  },
  groq: { domains: ["groq.com"], surfaces: ["GroqCloud"] },
  js: null,
  lepton: null,
  meta: { domains: ["dev.meta.ai"], surfaces: ["Model API"] },
  mistral: { domains: ["mistral.ai"], surfaces: ["La Plateforme"] },
  ollama: null,
  openai: { domains: ["openai.com"], surfaces: ["OpenAI API"] },
  openrouter: { domains: ["openrouter.ai"], surfaces: ["OpenRouter"] },
  perplexity: { domains: ["perplexity.ai"], surfaces: ["Sonar API"] },
  replicate: null,
  together: {
    domains: ["together.ai", "together.xyz"],
    surfaces: ["Serverless"],
  },
  typesafe: null,
  vercel_ai_gateway: {
    domains: ["vercel.com", "vercel.sh"],
    surfaces: ["AI Gateway"],
  },
  vertex: {
    domains: ["cloud.google.com"],
    surfaces: ["Vertex AI", "Agent Platform"],
  },
  xAI: { domains: ["x.ai"], surfaces: ["xAI API"] },
};

function isProviderHost(host: string, domains: string[]): boolean {
  return domains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`),
  );
}

type PricingCatalog = Record<
  string,
  Record<string, unknown> & {
    available_providers?: string[] | null;
    displayName?: string | null;
  }
>;

export function readEvidenceFile(filePath: string | undefined): unknown {
  if (!filePath || !existsSync(filePath)) return [];
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function quoteNames(quote: string, name: string): boolean {
  const literal = name.trim().replace(/\s+/g, " ");
  if (!literal) return false;
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^\\w/:-])${escaped}(?![\\w/-]|[.:]\\w)`, "i").test(
    quote,
  );
}

const priceLabels = new Map(
  Object.entries({
    input: "input",
    output: "output",
    "cached input": "input_cache_read",
    "cache read": "input_cache_read",
    "input cache read": "input_cache_read",
    "cache write": "input_cache_write",
    "input cache write": "input_cache_write",
    "audio input": "input_audio",
    "input audio": "input_audio",
    "audio output": "output_audio",
    "output audio": "output_audio",
    "cached audio input": "input_audio_cache_read",
    "audio cache read": "input_audio_cache_read",
    "input audio cache read": "input_audio_cache_read",
  }),
);

const durationPriceLabels = new Map(
  Object.entries({
    active: "audio_duration",
    "active audio": "audio_duration",
    "active duration": "audio_duration",
    duration: "audio_duration",
    "audio duration": "audio_duration",
    "metered duration": "audio_duration",
    "metered audio duration": "audio_duration",
    standby: "audio_standby",
    "audio standby": "audio_standby",
    "standby audio": "audio_standby",
    "standby duration": "audio_standby",
  }),
);

function priceFieldLabel(text: string, perSecond: boolean): string | undefined {
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, " ");
  if (perSecond) return durationPriceLabels.get(normalized);
  const label = normalized
    .replace(/ tokens?$/, "")
    .replace(/(read|write)s$/, "$1");
  const ttl = /^(\d+[mh]) cache write$|^(?:input )?cache write (\d+[mh])$/.exec(
    label,
  );
  return ttl ? `input_cache_write_${ttl[1] ?? ttl[2]}` : priceLabels.get(label);
}

const tokenUnitPowers = new Map([
  ["", 0],
  ["1", 0],
  ["k", 3],
  ["1k", 3],
  ["1000", 3],
  ["thousand", 3],
  ["m", 6],
  ["1m", 6],
  ["1000000", 6],
  ["million", 6],
]);

function quoteHasPrice(quote: string, field: string, value: number): boolean {
  const fieldParts = priceFieldPattern.exec(field);
  if (!fieldParts) return false;
  const [, expectedLabel, catalogUnit] = fieldParts;
  const perSecond = catalogUnit === "second";
  const ratePattern = perSecond
    ? /(?:\$|\bUSD\s+)\s*(?<amount>\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*(?:per\s+|\/\s*)(?:(?<prefixLabel>.*?)\s+)?(?<unit>seconds?|secs?|s|minutes?|mins?|hours?|hrs?|h)\b(?:\s+(?:of\s+)?(?<suffixLabel>.*?))?[.)]?\s*$/i
    : /(?:\$|\bUSD\s+)\s*(?<amount>\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)\s*(?:per\s+|\/\s*)(?:(?<unit>\d[\d,]*[mk]?|million|thousand|[mk])\s+)?(?<suffixLabel>.*?)\btokens?\b[.)]?\s*$/i;
  return quote.split(/[|;\n]|,(?!\d{3}\b)/).some((clause) => {
    const rate = ratePattern.exec(clause);
    if (!rate?.groups) return false;
    const { amount, unit = "", prefixLabel, suffixLabel } = rate.groups;
    const suffix = [prefixLabel, suffixLabel].filter(Boolean).join(" ");
    const leadingText = clause.slice(0, rate.index).trim();
    if (perSecond && /[-−]$/.test(leadingText)) return false;
    const prefix = leadingText.replace(/[:=]$/, "").split(":").pop() ?? "";
    const before = priceFieldLabel(prefix, perSecond);
    const after = priceFieldLabel(suffix, perSecond);
    if (
      (suffix.trim() && !after) ||
      (before && after && before !== after) ||
      (after ?? before) !== expectedLabel
    ) {
      return false;
    }

    const normalizedUnit = unit.toLowerCase().replace(/,/g, "");
    const normalizedAmount = amount.replace(/,/g, "");
    if (perSecond) {
      const seconds = normalizedUnit.startsWith("m")
        ? 60
        : normalizedUnit.startsWith("h")
          ? 3600
          : 1;
      const converted = Number(normalizedAmount) / seconds;
      return (
        Number.isFinite(converted) &&
        Math.abs(converted - value) <= Number.EPSILON * converted
      );
    }

    const catalogPower = catalogUnit.startsWith("mil_") ? 6 : 0;
    const quotePower = tokenUnitPowers.get(normalizedUnit);
    return (
      quotePower !== undefined &&
      Number(`${normalizedAmount}e${catalogPower - quotePower}`) === value
    );
  });
}

export function checkModelPrices(
  before: PricingCatalog,
  after: PricingCatalog,
  rawEvidence: unknown,
  providerMappings: ProviderMappings,
): void {
  const evidence = priceEvidenceSchema.parse(rawEvidence);
  const beforeIndex = parseIndexEndpointTypes(providerMappings.before);
  const afterIndex = parseIndexEndpointTypes(providerMappings.after);
  for (const [model, entry] of Object.entries(after)) {
    const previous = before[model];
    const previousProviders = effectiveProviders(
      model,
      { available_providers: previous?.available_providers ?? undefined },
      beforeIndex,
    );
    const providers = effectiveProviders(
      model,
      { available_providers: entry.available_providers ?? undefined },
      afterIndex,
    );
    for (const field of priceKeys) {
      const value = entry[field];
      if (value == null) continue;
      const unchanged = value === previous?.[field];
      if (
        providers.length === 0 &&
        (!unchanged || previousProviders.length > 0)
      ) {
        throw new ModelEvidenceError(
          `${model}: no provider to verify ${field} against`,
        );
      }
      for (const provider of providers) {
        if (unchanged && previousProviders.includes(provider)) continue;
        const verified = evidence.some((claim) => {
          if (
            claim.model !== model ||
            claim.provider !== provider ||
            claim.field !== field ||
            claim.value !== value
          ) {
            return false;
          }
          const host = new URL(claim.source).hostname;
          const route = pricingRoutes[claim.provider];
          const surface = claim.surface.replace(/\s+/g, " ").toLowerCase();
          if (
            !route?.surfaces.some(
              (candidate) => candidate.toLowerCase() === surface,
            ) ||
            !isProviderHost(host, route.domains)
          )
            return false;

          const quote = claim.quote.replace(/\s+/g, " ");
          return (
            (quoteNames(quote, model) ||
              (entry.displayName != null &&
                quoteNames(quote, entry.displayName))) &&
            quoteNames(quote, claim.surface) &&
            quoteHasPrice(claim.quote, field, claim.value)
          );
        });
        if (!verified) {
          throw new ModelEvidenceError(
            `${model} @ ${provider}: missing exact-provider pricing evidence for ${field}; omit the unverified price`,
          );
        }
      }
    }
  }
}

type CapabilityClaim = z.infer<typeof evidenceSchema>[number];

const capabilityPhrase: Record<Capability, string> = {
  multimodal: "(?:images? as (?:an? )?inputs?|(?:text and )?image inputs?)",
  o1_like: "(?:(?:extended )?thinking|reasoning)(?: tokens)?",
  reasoning: "(?:(?:extended )?thinking|reasoning)(?: tokens)?",
  reasoning_budget:
    "(?:(?:reasoning|thinking)(?: token)? budgets?|budget_tokens|thinking_budget)",
  supports_streaming: "(?:native )?streaming(?: responses?)?",
  supports_decisions: "(?:the )?(?:POST )?/v1/decisions(?: endpoint)?",
  streaming_only: "streaming(?: to be enabled)?",
};

function normalizeQuote(text: string): string {
  return text
    .replace(/&(?:nbsp|#160|#xA0);/gi, " ")
    .replace(/&(?:quot|#34);/gi, '"')
    .replace(/&(?:apos|#39|#x27);/gi, "'")
    .replace(/&amp;/gi, "&")
    .replace(/[`"“”]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]$/, "");
}

function quoteSupportsClaim(claim: CapabilityClaim, quote: string): boolean {
  if (!quote.startsWith(`${claim.model} `)) return false;
  const assertion = quote.slice(claim.model.length + 1);
  const verb = claim.capability === "streaming_only" ? "require" : "support";
  const verbPhrase = claim.supported
    ? claim.capability === "multimodal"
      ? "(?:supports|accepts)"
      : `${verb}s`
    : `(?:does not|doesn't|doesn’t) ${verb}`;
  const surface =
    claim.provider === "fireworks" ? " on (?:Fireworks )?Serverless" : "";
  return new RegExp(
    `^${verbPhrase} ${capabilityPhrase[claim.capability]}${surface}$`,
    "i",
  ).test(assertion);
}

function sourceStatements(body: string): string[] {
  return body
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<\/?(?:p|div|li|section|tr|br|h[1-6])\b[^>]*>/gi, "\n\n")
    .replace(/<[^>]*>/g, "")
    .split(/\r?\n\s*\r?\n|(?<=[.!?])\s+/)
    .map(normalizeQuote);
}

function capabilitySourceLoader(): (
  source: string,
  provider: string,
) => Promise<Set<string> | undefined> {
  const cache = new Map<string, Promise<Set<string> | undefined>>();
  async function load(source: string, provider: string) {
    const parsed = providerType.safeParse(provider);
    if (!parsed.success) return undefined;
    const domains = pricingRoutes[parsed.data]?.domains;
    if (!domains) return undefined;
    let url = URL.parse(source);
    if (!url) return undefined;
    const signal = AbortSignal.timeout(15_000);
    for (let redirects = 0; redirects <= 3; redirects++) {
      if (
        url.protocol !== "https:" ||
        url.port ||
        url.username ||
        url.password ||
        !isProviderHost(url.hostname, domains)
      ) {
        return undefined;
      }
      const response = await fetch(url, { redirect: "manual", signal });
      checkEvidenceResponse(response);
      if (response.ok) return new Set(sourceStatements(await response.text()));
      const location = response.headers.get("location");
      if (response.status < 300 || response.status >= 400 || !location) {
        return undefined;
      }
      const redirect = URL.parse(location, url.href);
      if (!redirect) return undefined;
      url = redirect;
    }
    return undefined;
  }
  return (source, provider) => {
    const key = `${provider} ${source}`;
    let result = cache.get(key);
    if (!result) {
      result = load(source, provider);
      cache.set(key, result);
    }
    return result;
  };
}

export async function checkModelCapabilities(
  before: Catalog,
  after: Catalog,
  rawEvidence: unknown,
  structuredSupport: (
    model: string,
    provider: string,
    capability: Capability,
  ) => Promise<boolean | undefined>,
  providerMappings: ProviderMappings = {
    before: "",
    after: "",
  },
): Promise<void> {
  const evidence = evidenceSchema.parse(rawEvidence);
  const loadSource = capabilitySourceLoader();
  async function hasEvidence(claims: CapabilityClaim[], supported: boolean) {
    let unavailable: unknown;
    for (const claim of claims) {
      if (claim.supported !== supported) continue;
      const quote = normalizeQuote(claim.quote);
      if (!quoteSupportsClaim(claim, quote)) continue;
      try {
        if ((await loadSource(claim.source, claim.provider))?.has(quote)) {
          return true;
        }
      } catch (error) {
        unavailable = error;
      }
    }
    if (unavailable) throw unavailable;
    return false;
  }
  const beforeIndex = parseIndexEndpointTypes(providerMappings.before);
  const afterIndex = parseIndexEndpointTypes(providerMappings.after);
  for (const [model, entry] of Object.entries(after)) {
    const previous = before[model];
    const previousProviders = effectiveProviders(
      model,
      { available_providers: previous?.available_providers ?? undefined },
      beforeIndex,
    );
    const providers = effectiveProviders(
      model,
      { available_providers: entry.available_providers ?? undefined },
      afterIndex,
    );
    for (const flag of capability.options) {
      if (entry[flag] !== true) continue;
      for (const provider of providers) {
        if (previous?.[flag] === true && previousProviders.includes(provider)) {
          continue;
        }
        const claims = evidence.filter(
          (claim) =>
            claim.model === model &&
            claim.provider === provider &&
            claim.capability === flag &&
            (provider !== "fireworks" ||
              claim.surface.toLowerCase() === "serverless"),
        );
        let unavailable: unknown;
        const structured = await structuredSupport(model, provider, flag).catch(
          (error: unknown) => {
            unavailable = error;
            return undefined;
          },
        );
        if (structured === false || (await hasEvidence(claims, false))) {
          throw new ModelEvidenceError(
            `${model} @ ${provider}: ${flag} is unsupported`,
          );
        }
        if (structured !== true && !(await hasEvidence(claims, true))) {
          if (unavailable) throw unavailable;
          throw new ModelEvidenceError(
            `${model} @ ${provider}: missing exact-provider evidence for ${flag}`,
          );
        }
      }
      if (
        providers.length === 0 &&
        (previous?.[flag] !== true || previousProviders.length > 0)
      ) {
        throw new ModelEvidenceError(
          `${model}: no provider to verify ${flag} against`,
        );
      }
    }
  }
}

async function fireworksCapability(
  model: string,
): Promise<boolean | undefined> {
  if (!/^accounts\/[^/]+\/models\/[^/]+$/.test(model)) return undefined;
  const path = model.split("/").map(encodeURIComponent).join("/");
  const key = process.env.FIREWORKS_API_KEY;
  if (key) {
    const response = await fetch(`https://api.fireworks.ai/v1/${path}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    checkEvidenceResponse(response);
    if (response.ok) {
      const metadata = z
        .object({ supportsImageInput: z.boolean().optional() })
        .parse(await response.json());
      if (metadata.supportsImageInput !== undefined) {
        return metadata.supportsImageInput;
      }
    }
  }
  const [, account, , slug] = path.split("/");
  const card = await fetch(`https://fireworks.ai/models/${account}/${slug}`, {
    signal: AbortSignal.timeout(15_000),
  });
  checkEvidenceResponse(card);
  if (!card.ok) return undefined;
  const html = await card.text();
  if (!html.includes(`"modelApiName\\":\\"${model}\\"`)) return undefined;
  const imageInput =
    /Supporting image input<\/span><\/div><div[^>]*><span[^>]*>(Supported|Not Supported)<\/span>/.exec(
      html,
    );
  return imageInput ? imageInput[1] === "Supported" : undefined;
}

const modelMetadata = z.object({
  id: z.string(),
  input_modalities: z.array(z.string()).optional(),
  supported_features: z.array(z.string()).optional(),
  supported_parameters: z.array(z.string()).optional(),
  architecture: z
    .object({ input_modalities: z.array(z.string()).optional() })
    .optional(),
  capabilities: z
    .object({
      vision: z.boolean().optional(),
      reasoning: z.boolean().optional(),
    })
    .optional(),
});

const capabilityModelLists = new Map([
  [
    "baseten",
    { url: "https://inference.baseten.co/v1/models", key: "BASETEN_API_KEY" },
  ],
  [
    "groq",
    { url: "https://api.groq.com/openai/v1/models", key: "GROQ_API_KEY" },
  ],
  [
    "xAI",
    {
      url: "https://api.x.ai/v1/language-models",
      key: "XAI_API_KEY",
      list: "models",
    },
  ],
  ["cerebras", { url: "https://api.cerebras.ai/public/v1/models" }],
  ["openrouter", { url: "https://openrouter.ai/api/v1/models" }],
]);

function htmlText(html: string): string {
  return normalizeQuote(html.replace(/<[^>]*>/g, "")).toLowerCase();
}

async function loadMetaFamily(family: string) {
  const response = await fetch(`https://dev.meta.ai/docs/${family}`, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  checkEvidenceResponse(response);
  if (!response.ok) return undefined;
  const glance = /At a glance[\s\S]*?<table\b[^>]*>([\s\S]*?)<\/table>/.exec(
    await response.text(),
  )?.[1];
  if (!glance) return undefined;
  const rows = new Map<string, string>();
  for (const [, label, value] of glance.matchAll(
    /<tr\b[^>]*>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<td\b[^>]*>([\s\S]*?)<\/td>\s*<\/tr>/g,
  )) {
    rows.set(htmlText(label), value);
  }
  const input = rows.get("input");
  const capabilities = {
    input_modalities: input
      ?.split(/,|\band\b/)
      .map(htmlText)
      .filter(Boolean),
    supported_features: rows.has("reasoning effort")
      ? ["reasoning"]
      : undefined,
  };
  const models = new Map<string, z.infer<typeof modelMetadata>>();
  for (const [label, value] of rows) {
    if (!/model ids?$|variants$/.test(label)) continue;
    for (const [, id] of value.matchAll(/<code\b[^>]*>([^<]+)<\/code>/g)) {
      models.set(id.trim(), { id: id.trim(), ...capabilities });
    }
  }
  return models;
}

const capabilitySupport = z.object({ supported: z.boolean() }).nullish();
const anthropicModelMetadata = z.object({
  id: z.string(),
  capabilities: z
    .object({
      image_input: capabilitySupport,
      thinking: capabilitySupport,
    })
    .nullish(),
});

async function loadAnthropicModel(model: string) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || !model.startsWith("claude-")) return undefined;
  const response = await fetch(
    `https://api.anthropic.com/v1/models/${encodeURIComponent(model)}`,
    {
      headers: { "anthropic-version": "2023-06-01", "x-api-key": key },
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  checkEvidenceResponse(response);
  if (!response.ok) return undefined;
  const metadata = anthropicModelMetadata.safeParse(await response.json());
  // The Models API can resolve an alias to a different ID.
  if (metadata.success && metadata.data.id === model) {
    return metadata.data.capabilities;
  }
  return undefined;
}

export function providerCapabilityLookup() {
  type Metadata = z.infer<typeof modelMetadata>;
  const cache = new Map<string, Promise<Map<string, Metadata> | undefined>>();
  const anthropicModels = new Map<
    string,
    ReturnType<typeof loadAnthropicModel>
  >();
  async function load(provider: string) {
    const endpoint = capabilityModelLists.get(provider);
    if (!endpoint) return undefined;
    const key = endpoint.key ? process.env[endpoint.key] : undefined;
    if (endpoint.key && !key) return undefined;
    const response = await fetch(endpoint.url, {
      headers: key ? { Authorization: `Bearer ${key}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
    checkEvidenceResponse(response);
    if (!response.ok) return undefined;
    const list = (await response.json())[endpoint.list ?? "data"];
    if (!Array.isArray(list)) return undefined;
    const models = new Map<string, Metadata>();
    for (const item of list) {
      const model = modelMetadata.safeParse(item);
      if (model.success) models.set(model.data.id, model.data);
    }
    return models;
  }
  return async (model: string, provider: string, flag: Capability) => {
    if (provider === "fireworks" && flag === "multimodal") {
      return fireworksCapability(model);
    }
    if (flag !== "multimodal" && flag !== "reasoning" && flag !== "o1_like") {
      return undefined;
    }
    if (provider === "anthropic") {
      let result = anthropicModels.get(model);
      if (!result) {
        result = loadAnthropicModel(model);
        anthropicModels.set(model, result);
      }
      const capabilities = await result;
      return flag === "multimodal"
        ? capabilities?.image_input?.supported
        : capabilities?.thinking?.supported;
    }
    if (provider === "xAI" && flag !== "multimodal") return undefined;
    const key =
      provider === "meta" ? /^muse-[a-z]+(?=-\d)/.exec(model)?.[0] : provider;
    if (!key) return undefined;
    let result = cache.get(key);
    if (!result) {
      result = provider === "meta" ? loadMetaFamily(key) : load(provider);
      cache.set(key, result);
    }
    const metadata = (await result)?.get(model);
    if (!metadata) return undefined;
    if (provider === "cerebras") {
      return flag === "multimodal"
        ? metadata.capabilities?.vision
        : metadata.capabilities?.reasoning;
    }
    if (provider === "openrouter") {
      return flag === "multimodal"
        ? metadata.architecture?.input_modalities?.includes("image")
        : metadata.supported_parameters?.some(
            (parameter) =>
              parameter === "reasoning" || parameter === "reasoning_effort",
          );
    }
    return flag === "multimodal"
      ? metadata.input_modalities?.includes("image")
      : metadata.supported_features?.includes("reasoning");
  };
}

const executionSchema = z.array(
  z.object({
    type: z.string(),
    subtype: z.string().optional(),
    is_error: z.boolean().optional(),
    error: z.unknown().optional(),
    message: z
      .object({
        content: z.union([
          z.string(),
          z.array(
            z.object({
              type: z.string(),
              is_error: z.boolean().optional(),
              content: z.unknown().optional(),
            }),
          ),
        ]),
      })
      .optional(),
  }),
);

const toolResultTextSchema = z.union([
  z.string(),
  z.array(z.object({ type: z.literal("text"), text: z.string() })),
]);

function isUnavailableToolResult(content: unknown): boolean {
  const parsed = toolResultTextSchema.safeParse(content);
  if (!parsed.success) {
    return false;
  }
  const text =
    typeof parsed.data === "string"
      ? parsed.data
      : parsed.data.map((block) => block.text).join("\n");
  const trimmed = text.trim();
  const error =
    /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/.exec(trimmed)?.[1] ??
    trimmed;
  return /^(?:Error: )?No such tool available: ([\w.-]+)(?:\.\s+\1 is disabled for this session(?:, in subagents as well as here)?\.)?$/.test(
    error.trim(),
  );
}

export function checkModelResearch(execution: unknown): void {
  const messages = executionSchema.parse(execution);
  for (const message of messages) {
    if (
      message.is_error ||
      message.error ||
      (Array.isArray(message.message?.content) &&
        message.message.content.some(
          (block) =>
            block.is_error &&
            (block.type !== "tool_result" ||
              !isUnavailableToolResult(block.content)),
        ))
    ) {
      throw new Error(
        "Model research encountered an API or tool error; inspect the Claude execution report before retrying.",
      );
    }
  }
  const result = messages.find((message) => message.type === "result");
  if (result?.subtype !== "success" || result.is_error !== false) {
    throw new Error("Model research did not complete successfully.");
  }
}

async function main(): Promise<void> {
  const executionFile = process.env.EXECUTION_FILE;
  if (!executionFile) {
    throw new Error(
      "Missing Claude execution file; cannot verify model research.",
    );
  }
  checkModelResearch(JSON.parse(readFileSync(executionFile, "utf8")));
  const catalog = "packages/proxy/schema/model_list.json";
  const index = "packages/proxy/schema/index.ts";
  const readHead = (path: string) =>
    execFileSync("git", ["show", `HEAD:${path}`], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    });
  const priceEvidenceFile = process.env.PRICE_EVIDENCE_FILE;
  if (priceEvidenceFile) {
    checkModelPrices(
      JSON.parse(readHead(catalog)),
      JSON.parse(readFileSync(catalog, "utf8")),
      readEvidenceFile(priceEvidenceFile),
      { before: readHead(index), after: readFileSync(index, "utf8") },
    );
  }
  const evidenceFile = process.env.CAPABILITY_EVIDENCE_FILE;
  if (evidenceFile) {
    await checkModelCapabilities(
      JSON.parse(readHead(catalog)),
      JSON.parse(readFileSync(catalog, "utf8")),
      readEvidenceFile(evidenceFile),
      providerCapabilityLookup(),
      { before: readHead(index), after: readFileSync(index, "utf8") },
    );
  }
}

const entryPointPath = process.argv[1];
if (entryPointPath && import.meta.url === pathToFileURL(entryPointPath).href) {
  main().catch((error: Error) => {
    console.error(error.message);
    process.exitCode = error instanceof ModelEvidenceError ? 2 : 1;
  });
}
