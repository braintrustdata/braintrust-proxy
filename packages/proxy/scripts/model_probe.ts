import https from "https";
import { z } from "zod";
import type { ProviderSecret } from "./braintrust_secrets";
import { openRouterCanonicalId } from "./sync_models";
import { fetchVercelModels, parseVercelRetirementDates } from "./sync_vercel";

// Per-provider model-list and direct-probe adapters used by the deprecation
// audit. Probes hit the provider directly (not the gateway) because the gateway
// returns control-plane-lag 404s for new models that are not yet provisioned —
// the provider's own response is the authoritative signal for deprecation.

export type ProbeOutcome = "active" | "deprecated" | "transient" | "unknown";

type HttpResult = { status: number; body: string };

function request(
  method: "GET" | "POST",
  url: string,
  headers: Record<string, string>,
  body?: string,
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers }, (res) => {
      let data = "";
      res.on("data", (chunk) => {
        data += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on("error", reject);
    if (body) {
      req.write(body);
    }
    req.end();
  });
}

const RATE_LIMIT_STATUS = new Set([429, 503, 529]);
const TRANSIENT_TEXT =
  /rate[\s_-]?limit|too many requests|overloaded|quota exceeded|temporarily unavailable|service unavailable|try again/i;
// Markers that a model id was rejected because it does not exist / was retired.
const DEPRECATED_TEXT =
  /not[\s_-]?found|does not exist|no longer available|has been deprecated|decommission|model_not_found|invalid model|unknown model|unsupported model|is not supported/i;
// Markers that the model EXISTS but is not usable from chat/completions (image,
// audio, realtime, embeddings, responses-only models). These must NOT be
// treated as deprecations even though they often come back as 404/400.
const WRONG_ENDPOINT_TEXT =
  /not a chat model|chat completions are not supported|v1\/(completions|responses|audio|embeddings|images|realtime)|only supports streaming|must be at least/i;

// Markers that the model EXISTS but the probe sent a parameter it rejects
// (e.g. reasoning models require `max_completion_tokens` instead of
// `max_tokens`). A parameter-validation error proves the id is recognized, so
// it must NOT be treated as a deprecation.
const PARAM_ERROR_TEXT =
  /unsupported parameter|unknown parameter|unsupported value|max_completion_tokens/i;
const ACCESS_ERROR_TEXT = /\b(?:do|does) not have access\b/i;

// Classify a direct-provider probe. A single definitive not-found / deprecated
// response marks the model deprecated; rate-limit / overload / network noise is
// transient (never deprecate); anything else is unknown (inconclusive).
export function classifyProbe(status: number, body: string): ProbeOutcome {
  if (status >= 200 && status < 300) {
    return "active";
  }
  if (RATE_LIMIT_STATUS.has(status) || TRANSIENT_TEXT.test(body)) {
    return "transient";
  }
  // The model exists but is the wrong modality / endpoint for a chat probe —
  // not a deprecation. Check this before the not-found rules below.
  if (WRONG_ENDPOINT_TEXT.test(body)) {
    return "unknown";
  }
  // The model exists but rejected a request parameter (e.g. reasoning models
  // want `max_completion_tokens`, not `max_tokens`). A param error is not a
  // deprecation — check before the not-found rules, whose "is not supported"
  // marker would otherwise match "'max_tokens' is not supported".
  if (PARAM_ERROR_TEXT.test(body) || ACCESS_ERROR_TEXT.test(body)) {
    return "unknown";
  }
  if (status === 404 || status === 410) {
    return "deprecated";
  }
  if (
    (status === 400 || status === 403 || status === 422) &&
    DEPRECATED_TEXT.test(body)
  ) {
    return "deprecated";
  }
  return "unknown";
}

const listSchema = z
  .object({
    data: z.array(z.object({ id: z.string() }).passthrough()).optional(),
    models: z.array(z.object({ name: z.string() }).passthrough()).optional(),
    endpoints: z.array(z.object({ name: z.string() }).passthrough()).optional(),
  })
  .passthrough();

async function fetchOpenRouterModels(): Promise<z.infer<typeof listSchema>> {
  const { status, body } = await request(
    "GET",
    "https://openrouter.ai/api/v1/models",
    {},
  );
  if (status >= 400) {
    throw new Error(
      `list openrouter /api/v1/models -> HTTP ${status}: ${body.slice(0, 160)}`,
    );
  }
  return listSchema.parse(JSON.parse(body));
}

const openRouterExpirationSchema = z.object({
  id: z.string(),
  expiration_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullish(),
});

// OpenRouter's /api/v1/models sets expiration_date (YYYY-MM-DD) on models it
// has scheduled for removal. Keyed by the raw `<vendor>/<model>` slug only:
// canonical ids carry other providers, so their retirement is not OpenRouter's
// to decide.
export function parseOpenRouterRetirementDates(
  parsed: z.infer<typeof listSchema>,
): Map<string, string> {
  const dates = new Map<string, string>();
  for (const model of parsed.data ?? []) {
    const result = openRouterExpirationSchema.safeParse(model);
    if (result.success && result.data.expiration_date) {
      dates.set(result.data.id, result.data.expiration_date);
    }
  }
  return dates;
}

export const BASETEN_DEPRECATION_URL =
  "https://docs.baseten.co/inference/model-apis/deprecation.md";

export function parseBasetenRetirementDates(
  markdown: string,
  knownSlugs: ReadonlySet<string>,
): Map<string, string> | undefined {
  const lines = markdown.split(/\r?\n/).map((line) => line.trim());
  const heading = lines.findIndex((line) =>
    /^#{1,6}\s+Planned deprecations$/i.test(line),
  );
  if (heading === -1) return;
  const section = lines.slice(heading + 1);
  const end = section.findIndex((line) => /^#{1,6}\s/.test(line));
  const table = end === -1 ? section : section.slice(0, end);
  const header = table.findIndex((line) => line.startsWith("|"));
  if (header === -1) return;
  const cells = (line: string) =>
    /^\|.*\|$/.test(line)
      ? line
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim())
      : [];
  const columns = cells(table[header]);
  const slugColumn = columns.indexOf("Slug");
  const dateColumn = columns.indexOf("Deprecation date");
  const separator = cells(table[header + 1] ?? "");
  if (
    slugColumn === -1 ||
    dateColumn === -1 ||
    separator.length !== columns.length ||
    !separator.every((cell) => /^:?-+:?$/.test(cell))
  ) {
    return;
  }

  const dates = new Map<string, string>();
  let rowCount = 0;
  for (const line of table.slice(header + 2)) {
    if (!line.startsWith("|")) break;
    const row = cells(line);
    if (row.length !== columns.length) return;
    const slug = /^`([^\s`]+)`$/.exec(row[slugColumn])?.[1];
    const parts =
      /^(January|February|March|April|May|June|July|August|September|October|November|December) (\d{1,2}), (\d{4})(?:, at (?:0?[1-9]|1[0-2])(?::[0-5]\d)? [AP]M PT)?$/.exec(
        row[dateColumn],
      );
    if (!slug || !parts) return;
    const [, month, day, year] = parts;
    const date = new Date(`${month} ${day}, ${year} UTC`);
    if (!Number.isFinite(date.valueOf()) || date.getUTCDate() !== Number(day)) {
      return;
    }
    rowCount++;
    if (knownSlugs.has(slug)) {
      // Shutdowns happen during the listed Pacific day (e.g. 5 PM PT), which
      // ends after that UTC date, so retire on the next UTC date.
      date.setUTCDate(date.getUTCDate() + 1);
      dates.set(slug, date.toISOString().slice(0, 10));
    }
  }
  return rowCount ? dates : undefined;
}

async function fetchBasetenRetirementDates(
  knownSlugs: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const response = await fetch(BASETEN_DEPRECATION_URL, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const dates = parseBasetenRetirementDates(await response.text(), knownSlugs);
  if (!dates) throw new Error("empty or malformed Planned deprecations table");
  return dates;
}

// Cohere's /v1/models is paginated: { models: [{ name }], next_page_token }.
const cohereListSchema = z
  .object({
    models: z.array(z.object({ name: z.string() }).passthrough()),
    next_page_token: z.string().nullish(),
  })
  .passthrough();

// OpenAI-compatible /models responses come back either as { data: [{id}] } or,
// for some providers (e.g. Together), as a bare array of { id }.
function extractOpenAiModelIds(
  body: string,
  includeAliases: boolean,
): Set<string> {
  const json: unknown = JSON.parse(body);
  const arr = Array.isArray(json) ? json : listSchema.parse(json).data ?? [];
  const ids = new Set<string>();
  for (const entry of arr) {
    if (entry && typeof entry === "object" && "id" in entry) {
      const id = (entry as { id: unknown }).id;
      if (typeof id === "string" && id) {
        ids.add(id);
      }
      if (
        includeAliases &&
        "aliases" in entry &&
        Array.isArray(entry.aliases)
      ) {
        for (const alias of entry.aliases) {
          if (typeof alias === "string" && alias) {
            ids.add(alias);
          }
        }
      }
    }
  }
  return ids;
}

function metaApiBase(secret: ProviderSecret, fallback: string): string {
  const base = secret.metadata?.api_base;
  return (typeof base === "string" && base ? base : fallback).replace(
    /\/$/,
    "",
  );
}

export type ProviderApi = {
  // Live model-id set from the provider's list endpoint, or null if none.
  listModels: ((secret: ProviderSecret) => Promise<Set<string>>) | null;
  // Direct single-model probe, or null when only the list is authoritative.
  probeModel:
    | ((secret: ProviderSecret, modelId: string) => Promise<HttpResult>)
    | null;
  // When true, absence from listModels alone is treated as deprecated (no probe
  // needed because the list is authoritative for what is currently served).
  listIsAuthoritative?: boolean;
  // When false, listModels does NOT require a provider secret (the list endpoint
  // is public, e.g. OpenRouter). The audit then runs even when the Braintrust org
  // has no secret configured for the provider. Only valid together with
  // probeModel: null (a public list cannot fall back to an authenticated probe).
  listRequiresSecret?: boolean;
  // Retirement dates the provider publishes for models it still lists, keyed by
  // the provider's model id (e.g. OpenRouter's expiration_date).
  listRetirementDates?: (
    secret: ProviderSecret,
  ) => Promise<Map<string, string>>;
  listPublicRetirementDates?: (
    knownSlugs: ReadonlySet<string>,
  ) => Promise<Map<string, string>>;
};

// OpenAI-compatible providers: GET /models to list, POST /chat/completions to
// probe. The list narrows the probe set; the direct probe confirms.
function openAiCompatible(
  defaultBase: string,
  { includeAliases = false } = {},
): ProviderApi {
  return {
    listModels: async (secret) => {
      const base = metaApiBase(secret, defaultBase);
      const { status, body } = await request("GET", `${base}/models`, {
        authorization: `Bearer ${secret.secret}`,
      });
      if (status >= 400) {
        throw new Error(
          `list ${base}/models -> HTTP ${status}: ${body.slice(0, 160)}`,
        );
      }
      return extractOpenAiModelIds(body, includeAliases);
    },
    probeModel: async (secret, modelId) => {
      const base = metaApiBase(secret, defaultBase);
      return request(
        "POST",
        `${base}/chat/completions`,
        {
          authorization: `Bearer ${secret.secret}`,
          "content-type": "application/json",
        },
        JSON.stringify({
          model: modelId,
          messages: [{ role: "user", content: "ok" }],
          max_tokens: 16,
        }),
      );
    },
  };
}

const ANTHROPIC_VERSION = "2023-06-01";

// Anthropic secrets can be either a raw API key (x-api-key) or an OAuth bearer
// token (auth_type: "oauth_bearer", e.g. workload-identity federation). Mirror
// the proxy's anthropicAuthHeaders so the audit authenticates the same way.
function anthropicAuthHeaders(secret: ProviderSecret): Record<string, string> {
  const base = { "anthropic-version": ANTHROPIC_VERSION };
  if (secret.metadata?.auth_type === "oauth_bearer") {
    return { ...base, authorization: `Bearer ${secret.secret}` };
  }
  return { ...base, "x-api-key": secret.secret };
}

// Provider id (catalog ModelEndpointType) -> adapter. Providers absent from
// this map (bedrock, vertex) have no automated source and are report-only.
// openrouter has a public authoritative directory, so it is audited and applied
// (not report-only).
export const PROVIDER_APIS: Record<string, ProviderApi> = {
  openai: openAiCompatible("https://api.openai.com/v1"),
  together: openAiCompatible("https://api.together.xyz/v1"),
  fireworks: openAiCompatible("https://api.fireworks.ai/inference/v1"),
  groq: openAiCompatible("https://api.groq.com/openai/v1"),
  xAI: openAiCompatible("https://api.x.ai/v1"),
  mistral: openAiCompatible("https://api.mistral.ai/v1", {
    includeAliases: true,
  }),
  cerebras: openAiCompatible("https://api.cerebras.ai/v1"),
  relace: openAiCompatible("https://models.relace.ai/v1"),
  baseten: {
    ...openAiCompatible("https://inference.baseten.co/v1"),
    listPublicRetirementDates: fetchBasetenRetirementDates,
  },
  // Perplexity has no public /models list, but its chat endpoint probes fine.
  perplexity: {
    listModels: null,
    probeModel: async (secret, modelId) =>
      request(
        "POST",
        "https://api.perplexity.ai/chat/completions",
        {
          authorization: `Bearer ${secret.secret}`,
          "content-type": "application/json",
        },
        JSON.stringify({
          model: modelId,
          messages: [{ role: "user", content: "ok" }],
          max_tokens: 16,
        }),
      ),
  },
  anthropic: {
    listModels: async (secret) => {
      const { status, body } = await request(
        "GET",
        "https://api.anthropic.com/v1/models?limit=1000",
        anthropicAuthHeaders(secret),
      );
      if (status >= 400) {
        throw new Error(
          `list anthropic models -> HTTP ${status}: ${body.slice(0, 160)}`,
        );
      }
      const parsed = listSchema.parse(JSON.parse(body));
      return new Set((parsed.data ?? []).map((m) => m.id));
    },
    probeModel: async (secret, modelId) =>
      request(
        "POST",
        "https://api.anthropic.com/v1/messages",
        {
          ...anthropicAuthHeaders(secret),
          "content-type": "application/json",
        },
        JSON.stringify({
          model: modelId,
          max_tokens: 16,
          messages: [{ role: "user", content: "ok" }],
        }),
      ),
  },
  google: {
    listModels: async (secret) => {
      const { status, body } = await request(
        "GET",
        `https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&key=${secret.secret}`,
        {},
      );
      if (status >= 400) {
        throw new Error(
          `list google models -> HTTP ${status}: ${body.slice(0, 160)}`,
        );
      }
      const parsed = listSchema.parse(JSON.parse(body));
      // Names come back as "models/gemini-..."; the catalog stores the bare id.
      return new Set(
        (parsed.models ?? []).map((m) => m.name.replace(/^models\//, "")),
      );
    },
    probeModel: async (secret, modelId) =>
      request(
        "POST",
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
          modelId,
        )}:generateContent?key=${secret.secret}`,
        { "content-type": "application/json" },
        JSON.stringify({ contents: [{ parts: [{ text: "ok" }] }] }),
      ),
  },
  // Databricks serving-endpoints is the authoritative deployed-model list for
  // the workspace; absence means the endpoint is gone. No direct probe needed.
  databricks: {
    listIsAuthoritative: true,
    probeModel: null,
    listModels: async (secret) => {
      const base = metaApiBase(secret, "");
      if (!base) {
        throw new Error("databricks secret missing api_base metadata");
      }
      const { status, body } = await request(
        "GET",
        `${base}/api/2.0/serving-endpoints`,
        { authorization: `Bearer ${secret.secret}` },
      );
      if (status >= 400) {
        throw new Error(
          `list databricks endpoints -> HTTP ${status}: ${body.slice(0, 160)}`,
        );
      }
      const parsed = listSchema.parse(JSON.parse(body));
      return new Set((parsed.endpoints ?? []).map((e) => e.name));
    },
  },
  // Cohere hosts only its own models and its paginated /v1/models is the
  // authoritative directory of what it currently serves. A catalog model with
  // the cohere provider that is no longer listed is deprecated (list-only, no
  // probe) — this is what catches models Cohere removes (e.g. `command-r`,
  // removed 2025-09-15) that LiteLLM still lists. We list ALL models (no endpoint
  // filter) so a model still served on any endpoint is not falsely deprecated;
  // Cohere ids are bare names, matching catalog keys directly.
  cohere: {
    listIsAuthoritative: true,
    probeModel: null,
    listModels: async (secret) => {
      const names = new Set<string>();
      let pageToken: string | undefined;
      // Bound the pagination so a malformed next_page_token cannot loop forever.
      for (let page = 0; page < 100; page++) {
        const url = new URL("https://api.cohere.com/v1/models");
        url.searchParams.set("page_size", "1000");
        if (pageToken) {
          url.searchParams.set("page_token", pageToken);
        }
        const { status, body } = await request("GET", url.toString(), {
          authorization: `Bearer ${secret.secret}`,
        });
        if (status >= 400) {
          throw new Error(
            `list cohere /v1/models -> HTTP ${status}: ${body.slice(0, 160)}`,
          );
        }
        const parsed = cohereListSchema.parse(JSON.parse(body));
        for (const model of parsed.models) {
          names.add(model.name);
        }
        if (!parsed.next_page_token) {
          return names;
        }
        pageToken = parsed.next_page_token;
      }
      throw new Error("Cohere model list exceeded the pagination limit");
    },
  },
  // OpenRouter's /api/v1/models is a public, authoritative directory of what it
  // serves. The audit uses it to proactively prune openrouter: a catalog model
  // with the openrouter provider that is no longer listed loses openrouter (and
  // is removed outright if openrouter was its only provider). The live set holds
  // BOTH each raw `<vendor>/<model>` slug (matches openrouter-only entries keyed
  // by the slug) AND its stripped canonical id (matches models we carry under the
  // canonical id, where openrouter was unioned in). Uses the SAME
  // openRouterCanonicalId as sync-openrouter so the two never disagree. The
  // directory is public, so the secret is unused.
  openrouter: {
    listIsAuthoritative: true,
    listRequiresSecret: false,
    probeModel: null,
    listModels: async (_secret) => {
      const parsed = await fetchOpenRouterModels();
      const ids = new Set<string>();
      for (const model of parsed.data ?? []) {
        ids.add(model.id);
        const canonical = openRouterCanonicalId(model.id);
        if (canonical) {
          ids.add(canonical);
        }
      }
      return ids;
    },
    listRetirementDates: async (_secret) =>
      parseOpenRouterRetirementDates(await fetchOpenRouterModels()),
  },
  // Vercel's public /v1/models lists every ID the gateway serves; `deprecated_at`
  // is the provider-specific removal date.
  vercel_ai_gateway: {
    listIsAuthoritative: true,
    listRequiresSecret: false,
    probeModel: null,
    listModels: async (_secret) =>
      new Set((await fetchVercelModels()).map((model) => model.id)),
    listRetirementDates: async (_secret) =>
      parseVercelRetirementDates(await fetchVercelModels()),
  },
};

// Providers whose model availability is account / region / workspace scoped, so
// absence from one account's view is NOT a global deprecation signal:
//   - bedrock / vertex: no simple global list and region/account gated
//   - databricks: serving-endpoints is per-workspace
//   - fireworks: serverless deployments are account-scoped — current models
//     (deepseek-v3, glm-5, kimi-k2 ...) report "not deployed" when simply not
//     provisioned on this account, which is not a deprecation
// These are surfaced for manual review rather than auto-deprecated.
export const REPORT_ONLY_PROVIDERS = new Set([
  "azure",
  "bedrock",
  "vertex",
  "databricks",
  "fireworks",
]);
