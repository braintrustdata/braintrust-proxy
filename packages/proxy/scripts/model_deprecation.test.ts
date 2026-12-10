import fs from "fs";
import path from "path";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { describe, expect, it, vi } from "vitest";
import * as braintrustSecrets from "./braintrust_secrets";
import {
  classifyProbe,
  parseBasetenRetirementDates,
  parseOpenRouterRetirementDates,
  PROVIDER_APIS,
  REPORT_ONLY_PROVIDERS,
} from "./model_probe";
import {
  effectiveProviders,
  NEVER_DEPRECATE_MODELS,
  parseAnthropicRetirements,
  parseIndexEndpointTypes,
  isRetired,
  retirementUpdatesFromDates,
  runAudit,
  stillServedAfterRetirement,
} from "./reconcile_provider_models";
import {
  addToDeprecatedIds,
  applyDeprecations,
  applyRetirements,
  buildSummaryMarkdown,
  markRetired,
  retirementReviewNotes,
  rewriteIndexEntry,
} from "./apply_deprecations";

it("reports Azure for manual review without looking up OpenAI credentials", async () => {
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map());

  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: { "gpt-4.1-nano": { available_providers: ["openai", "azure"] } },
      indexContent: "",
      concurrency: 1,
      providerFilter: ["azure"],
    });

    expect(report.reportOnly).toEqual([{ provider: "azure", modelCount: 1 }]);
    expect(report.deprecations).toEqual([]);
    expect(report.retirements).toEqual([]);
    expect(report.skipped).toEqual([]);
    expect(fetchSecrets).not.toHaveBeenCalled();
  } finally {
    fetchSecrets.mockRestore();
  }
});

describe("openrouter deprecation adapter", () => {
  it("is registered as an authoritative, list-only, non-report-only provider", () => {
    const api = PROVIDER_APIS.openrouter;
    expect(api).toBeDefined();
    // Absence from OpenRouter's public directory alone marks a model deprecated
    // (proactive removal), so the list is authoritative and there is no probe.
    expect(api.listIsAuthoritative).toBe(true);
    expect(api.probeModel).toBeNull();
    expect(api.listModels).not.toBeNull();
    // Must NOT be report-only, or deprecations would never be applied.
    expect(REPORT_ONLY_PROVIDERS.has("openrouter")).toBe(false);
    // The /api/v1/models directory is public, so the audit must run even when
    // the org has no openrouter secret (otherwise openrouter-only entries would
    // go unaudited). Public lists are only valid together with probeModel: null.
    expect(api.listRequiresSecret).toBe(false);
    expect(api.probeModel).toBeNull();
  });
});

describe("vercel_ai_gateway lifecycle adapter", () => {
  it("is registered as a public, authoritative, list-only provider", () => {
    const api = PROVIDER_APIS.vercel_ai_gateway;
    expect(api.listIsAuthoritative).toBe(true);
    expect(api.listRequiresSecret).toBe(false);
    expect(api.probeModel).toBeNull();
    expect(REPORT_ONLY_PROVIDERS.has("vercel_ai_gateway")).toBe(false);
  });

  it("applies removals and deprecated_at to the Vercel provider only", async () => {
    const fetchSecrets = vi
      .spyOn(braintrustSecrets, "fetchProviderSecrets")
      .mockResolvedValue(new Map());
    const adapter = PROVIDER_APIS.vercel_ai_gateway;
    PROVIDER_APIS.vercel_ai_gateway = {
      ...adapter,
      listModels: async () => new Set(["vendor/dated"]),
      listRetirementDates: async () =>
        new Map([["vendor/dated", "2027-01-28"]]),
    };
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T12:00:00Z"));
    const shared = () => ({
      available_providers: ["openrouter", "vercel_ai_gateway"],
      providers: { openrouter: {}, vercel_ai_gateway: {} },
    });
    const catalog: Record<string, Record<string, unknown>> = {
      "vendor/gone": shared(),
      "vendor/dated": shared(),
    };

    try {
      const report = await runAudit({
        braintrustApiKey: "",
        catalog,
        indexContent: "",
        concurrency: 1,
        providerFilter: ["vercel_ai_gateway"],
      });
      expect(report.deprecations).toMatchObject([
        { model: "vendor/gone", provider: "vercel_ai_gateway" },
      ]);
      expect(report.retirements).toMatchObject([
        {
          model: "vendor/dated",
          provider: "vercel_ai_gateway",
          retirement_date: "2027-01-28",
        },
      ]);

      const { catalog: applied } = applyDeprecations(
        catalog,
        "",
        [],
        report.deprecations,
        report.retirements,
      );
      applyRetirements(applied, report.retirements);
      expect(applied["vendor/gone"]).toMatchObject({
        available_providers: ["openrouter"],
        providers: { openrouter: {}, vercel_ai_gateway: { retired: true } },
        retired: false,
      });
      expect(applied["vendor/dated"].retirement_date).toBeUndefined();
      expect(applied["vendor/dated"].providers).toEqual({
        openrouter: {},
        vercel_ai_gateway: { retirement_date: "2027-01-28" },
      });
    } finally {
      vi.useRealTimers();
      PROVIDER_APIS.vercel_ai_gateway = adapter;
      fetchSecrets.mockRestore();
    }
  });
});

it("does not retire every model when an authoritative list is empty", async () => {
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map());
  const adapter = PROVIDER_APIS.openrouter;
  PROVIDER_APIS.openrouter = {
    ...adapter,
    listModels: async () => new Set(),
    listRetirementDates: async () => new Map(),
  };
  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: { "vendor/model": { available_providers: ["openrouter"] } },
      indexContent: "",
      concurrency: 1,
      providerFilter: ["openrouter"],
    });
    expect(report.deprecations).toEqual([]);
    expect(report.skipped).toEqual([
      {
        provider: "openrouter",
        reason: "authoritative list was unexpectedly empty",
      },
    ]);
  } finally {
    PROVIDER_APIS.openrouter = adapter;
    fetchSecrets.mockRestore();
  }
});

it("keeps account-scoped 404s in review unless public lifecycle confirms removal", async () => {
  const secret = { type: "anthropic", secret: "test", metadata: {} };
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map([["anthropic", secret]]));
  const list = vi
    .spyOn(PROVIDER_APIS.anthropic, "listModels")
    .mockResolvedValue(new Set(["another-model"]));
  const probe = vi
    .spyOn(PROVIDER_APIS.anthropic, "probeModel")
    .mockResolvedValue({ status: 404, body: "" });
  const lifecycle = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(
        "| retired-model | Retired | May 1, 2026 | July 1, 2026 |\n" +
          "| claude-mythos-5-2 | Active | N/A | Not sooner than November 9, 2027 |",
      ),
    );
  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: Object.fromEntries(
        ["claude-mythos-5-2", "gated-model", "retired-model"].map((id) => [
          id,
          {
            available_providers: ["anthropic"],
            ...(id === "gated-model" && { retirement_date: "2000-01-01" }),
          },
        ]),
      ),
      indexContent: "",
      concurrency: 1,
      providerFilter: ["anthropic"],
    });
    expect(report.deprecations.map((d) => d.model)).toEqual(["retired-model"]);
    expect(report.reviewNotes.map((n) => n.model)).toEqual([
      "claude-mythos-5-2",
      "gated-model",
    ]);
    expect(lifecycle).toHaveBeenCalledTimes(1);
  } finally {
    lifecycle.mockRestore();
    probe.mockRestore();
    list.mockRestore();
    fetchSecrets.mockRestore();
  }
});

it("keeps invalid-model responses in review when the applicable retirement date is in the future", async () => {
  const secret = { type: "mistral", secret: "test", metadata: {} };
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map([["mistral", secret]]));
  const adapter = PROVIDER_APIS.mistral;
  PROVIDER_APIS.mistral = {
    ...adapter,
    listModels: async () => new Set(),
    probeModel: async (_, model) => ({
      status: 400,
      body: JSON.stringify({
        message: `Invalid model: ${model}`,
        type: "invalid_model",
      }),
    }),
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));

  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: {
        "model-level-future": {
          available_providers: ["mistral"],
          providers: { mistral: {} },
          retirement_date: "2027-04-30",
        },
        "provider-level-future": {
          available_providers: ["mistral", "openrouter"],
          providers: { mistral: { retirement_date: "2027-03-31" } },
        },
        "provider-level-past": {
          available_providers: ["mistral", "openrouter"],
          providers: { mistral: { retirement_date: "2026-10-31" } },
          retirement_date: "2027-04-30",
        },
        "model-level-past": {
          available_providers: ["mistral"],
          retirement_date: "2026-10-31",
        },
        undated: { available_providers: ["mistral"] },
      },
      indexContent: "",
      concurrency: 1,
      providerFilter: ["mistral"],
    });

    expect(report.deprecations.map((d) => d.model)).toEqual([
      "model-level-past",
      "provider-level-past",
      "undated",
    ]);
    expect(report.reviewNotes).toEqual([
      {
        model: "model-level-future",
        provider: "mistral",
        note: "not removing before retirement_date 2027-04-30: absent from list + probe not-found (HTTP 400)",
      },
      {
        model: "provider-level-future",
        provider: "mistral",
        note: "not removing before retirement_date 2027-03-31: absent from list + probe not-found (HTTP 400)",
      },
    ]);
  } finally {
    vi.useRealTimers();
    PROVIDER_APIS.mistral = adapter;
    fetchSecrets.mockRestore();
  }
});

it("allows an updated provider-published retirement date to supersede a future catalog date", async () => {
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map());
  const adapter = PROVIDER_APIS.openrouter;
  PROVIDER_APIS.openrouter = {
    ...adapter,
    listModels: async () => new Set(["vendor/other-model"]),
    listRetirementDates: async () => new Map([["vendor/model", "2026-11-30"]]),
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));

  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: {
        "vendor/model": {
          available_providers: ["openrouter"],
          retirement_date: "2027-04-30",
        },
      },
      indexContent: "",
      concurrency: 1,
      providerFilter: ["openrouter"],
    });

    expect(report.retirements).toMatchObject([
      { model: "vendor/model", retirement_date: "2026-11-30" },
    ]);
    expect(report.deprecations).toMatchObject([{ model: "vendor/model" }]);
    expect(report.reviewNotes).toEqual([]);
  } finally {
    vi.useRealTimers();
    PROVIDER_APIS.openrouter = adapter;
    fetchSecrets.mockRestore();
  }
});

it("keeps an undated model in review when the provider publishes a future retirement date", async () => {
  const model = "vendor/model";
  const catalog = { [model]: { available_providers: ["openrouter"] } };
  const url = "https://openrouter.ai/api/v1/models";
  const server = setupServer(
    http.get(
      url,
      () => HttpResponse.json({ data: [{ id: "vendor/other-model" }] }),
      { once: true },
    ),
    http.get(url, () =>
      HttpResponse.json({
        data: [{ id: model, expiration_date: "2027-04-30" }],
      }),
    ),
  );
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map());
  server.listen({ onUnhandledRequest: "error" });
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T12:00:00Z"));

  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog,
      indexContent: "",
      concurrency: 1,
      providerFilter: ["openrouter"],
    });

    expect(report.retirements).toMatchObject([
      { model, retirement_date: "2027-04-30", previous_retirement_date: null },
    ]);
    expect(report.deprecations).toEqual([]);
    expect(report.reviewNotes).toEqual([
      {
        model,
        provider: "openrouter",
        note: "not removing before retirement_date 2027-04-30: absent from provider model list",
      },
    ]);
  } finally {
    vi.useRealTimers();
    server.close();
    fetchSecrets.mockRestore();
  }
});

it("counts Mistral aliases from the model list as served without probing them", async () => {
  const alias = "mistral-medium-3-5-26-04";
  const server = setupServer(
    http.get("https://api.mistral.ai/v1/models", () =>
      HttpResponse.json({
        data: [{ id: "mistral-medium-3-5", aliases: [alias] }],
      }),
    ),
  );
  const secret = { type: "mistral", secret: "test", metadata: {} };
  const fetchSecrets = vi
    .spyOn(braintrustSecrets, "fetchProviderSecrets")
    .mockResolvedValue(new Map([["mistral", secret]]));
  const adapter = PROVIDER_APIS.mistral;
  const probe = vi.fn(async () => ({
    status: 400,
    body: `Invalid model: ${alias}`,
  }));
  PROVIDER_APIS.mistral = { ...adapter, probeModel: probe };
  server.listen({ onUnhandledRequest: "error" });

  try {
    const report = await runAudit({
      braintrustApiKey: "",
      catalog: { [alias]: { available_providers: ["mistral"] } },
      indexContent: "",
      concurrency: 1,
      providerFilter: ["mistral"],
    });

    expect(probe).not.toHaveBeenCalled();
    expect(report.deprecations).toEqual([]);
    expect(report.skipped).toEqual([]);
  } finally {
    server.close();
    PROVIDER_APIS.mistral = adapter;
    fetchSecrets.mockRestore();
  }
});

describe("cohere deprecation adapter", () => {
  it("is registered as an authoritative, list-only, non-report-only provider", () => {
    const api = PROVIDER_APIS.cohere;
    expect(api).toBeDefined();
    // Absence from Cohere's /v1/models alone marks a model deprecated (Cohere
    // hosts only its own models), so the list is authoritative and there is no
    // probe. This is what prunes models Cohere removes but LiteLLM still lists.
    expect(api.listIsAuthoritative).toBe(true);
    expect(api.probeModel).toBeNull();
    expect(api.listModels).not.toBeNull();
    // Must NOT be report-only, or deprecations would never be applied.
    expect(REPORT_ONLY_PROVIDERS.has("cohere")).toBe(false);
  });
});

describe("classifyProbe", () => {
  it("treats 2xx as active", () => {
    expect(classifyProbe(200, "{}")).toBe("active");
  });

  it("treats 404 / 410 and not-found bodies as deprecated", () => {
    expect(classifyProbe(404, "")).toBe("deprecated");
    expect(classifyProbe(410, "deprecated")).toBe("deprecated");
    expect(classifyProbe(400, '{"error":"Model not found: grok-2"}')).toBe(
      "deprecated",
    );
    expect(
      classifyProbe(
        400,
        '{"message":"Invalid model: foo","type":"invalid_model"}',
      ),
    ).toBe("deprecated");
    expect(classifyProbe(400, "The model `x` has been decommissioned")).toBe(
      "deprecated",
    );
  });

  it("treats rate-limit / overload as transient, never deprecated", () => {
    expect(classifyProbe(429, "")).toBe("transient");
    expect(classifyProbe(503, "")).toBe("transient");
    expect(classifyProbe(529, "overloaded")).toBe("transient");
    expect(classifyProbe(200, "")).not.toBe("transient");
  });

  it("treats unrelated 400 / auth errors as unknown (not deprecated)", () => {
    expect(
      classifyProbe(400, '{"error":"max_tokens must be at least 16"}'),
    ).toBe("unknown");
    expect(classifyProbe(401, '{"error":"invalid x-api-key"}')).toBe("unknown");
  });

  it("treats a probe that cannot distinguish missing models from missing access as inconclusive", () => {
    expect(
      classifyProbe(
        404,
        "The model does not exist or you do not have access to it.",
      ),
    ).toBe("unknown");
    expect(
      classifyProbe(
        404,
        "The model does not exist or your team does not have access to it.",
      ),
    ).toBe("unknown");
  });

  it("does not deprecate existing non-chat models (wrong endpoint / modality)", () => {
    expect(
      classifyProbe(
        404,
        "This is not a chat model and thus not supported in the v1/chat/completions endpoint. Did you mean to use v1/completions?",
      ),
    ).toBe("unknown");
    expect(
      classifyProbe(400, '{"error":"This model only supports streaming"}'),
    ).toBe("unknown");
  });

  it("does not deprecate reasoning models that reject max_tokens (param error, model exists)", () => {
    expect(
      classifyProbe(
        400,
        '{"error":{"message":"Unsupported parameter: \'max_tokens\' is not supported with this model. Use \'max_completion_tokens\' instead.","type":"invalid_request_error","param":"max_tokens"}}',
      ),
    ).toBe("unknown");
  });
});

describe("applyDeprecations", () => {
  const baseIndex = `export const AvailableEndpointTypes: { [name: string]: ModelEndpointType[] } = {
  "model-a": ["together", "baseten"],
  "model-b": ["xAI"],
  "model-c": ["openai", "azure"],
};
`;
  const baseDeprecatedIds: string[] = ["claude-opus-4-7-20260416"];

  it("updates provider metadata before deriving the remaining routes and limits", () => {
    const catalog = {
      "model-c": {
        available_providers: ["openai", "azure"],
        providers: {
          openai: { retirement_date: "2026-07-23", max_input_tokens: 10 },
          azure: { max_input_tokens: 20 },
        },
        pricing: { openai: { standard: [{ input_cost_per_mil_tokens: 1 }] } },
      },
    };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-c", provider: "openai", reason: "gone" },
    ]);
    expect(out.catalog["model-c"]).toMatchObject({
      available_providers: ["azure"],
      providers: {
        openai: { retired: true, retirement_date: "2026-07-23" },
      },
      retired: false,
      max_input_tokens: 20,
    });
    expect(out.indexContent).toContain('"model-c": ["azure"]');
    expect(out.catalog["model-c"].pricing).toEqual({
      openai: { standard: [{ input_cost_per_mil_tokens: 1 }] },
    });
  });

  // A repeated audit must not remove an explicitly retained retired route.
  it("leaves an explicitly listed retired provider in the catalog and index", () => {
    const catalog = {
      "model-c": {
        available_providers: ["openai", "azure"],
        providers: {
          openai: { retired: true, retirement_date: "2026-07-23" },
          azure: {},
        },
      },
    };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-c", provider: "openai", reason: "gone" },
    ]);
    expect(out.catalog["model-c"].available_providers).toEqual([
      "openai",
      "azure",
    ]);
    expect(out.indexContent).toBe(baseIndex);
  });

  it("narrows providers when a model survives on another provider", () => {
    const catalog = {
      "model-a": {
        available_providers: ["together", "baseten"],
        max_input_tokens: 64,
        pricing: {
          together: { standard: [{ input_cost_per_mil_tokens: 1 }] },
          baseten: {
            standard: [{ input_cost_per_mil_tokens: 2 }],
            flex: { alias: "standard" as const },
          },
        },
      },
    };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-a", provider: "baseten", reason: "probe not-found" },
    ]);
    expect(out.catalog["model-a"].available_providers).toEqual(["together"]);
    expect(out.catalog["model-a"].providers).toEqual({
      together: { max_input_tokens: 64 },
      baseten: { retired: true, max_input_tokens: 64 },
    });
    expect(out.catalog["model-a"].pricing).toEqual({
      together: { standard: [{ input_cost_per_mil_tokens: 1 }] },
      baseten: {
        standard: [{ input_cost_per_mil_tokens: 2 }],
        flex: { alias: "standard" },
      },
    });
    expect(out.indexContent).toContain('"model-a": ["together"],');
    expect(out.result.retiredModels).toEqual([]);
    expect(out.result.narrowedModels[0]).toMatchObject({
      model: "model-a",
      dropped: ["baseten"],
      remaining: ["together"],
    });
  });

  it("clears the route but keeps provider history when retiring a model without provider metadata", () => {
    const catalog: Record<string, Record<string, unknown>> = {
      "model-b": {
        available_providers: ["xAI"],
        retirement_date: "2026-11-19",
        max_input_tokens: 64,
      },
    };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-b", provider: "xAI", reason: "probe not-found" },
    ]);
    expect(out.catalog["model-b"]).toEqual({
      available_providers: [],
      retired: true,
      retirement_date: "2026-11-19",
      max_input_tokens: 64,
      providers: {
        xAI: {
          retired: true,
          max_input_tokens: 64,
        },
      },
    });
    expect(out.indexContent).toContain('"model-b": [],');
    expect(out.result.retiredModels).toEqual(["model-b"]);
    expect(out.result.removedRoutes).toEqual([]);
    expect(out.deprecatedIds).toContain("model-b");
  });

  it("keeps past and future retirement dates and drops only an inconsistent deprecation date", () => {
    const past: Record<string, unknown> = {
      available_providers: ["xAI"],
      retirement_date: "2026-10-01",
    };
    markRetired(past);
    expect(past).toMatchObject({
      retired: true,
      retirement_date: "2026-10-01",
    });

    const early: Record<string, unknown> = {
      available_providers: ["xAI"],
      deprecation_date: "2026-12-01",
      retirement_date: "2027-03-01",
    };
    markRetired(early);
    expect(early).toEqual({
      available_providers: ["xAI"],
      retired: true,
      deprecation_date: "2026-12-01",
      retirement_date: "2027-03-01",
    });

    const inconsistent = { ...past, deprecation_date: "2026-12-01" };
    markRetired(inconsistent);
    expect(inconsistent).not.toHaveProperty("deprecation_date");
  });

  it("cleans removed fallback references while retaining surviving targets and order", () => {
    const catalog = {
      "model-a": {
        available_providers: ["together"],
        fallback_models: ["model-b", "model-c"],
      },
      "model-b": { available_providers: ["xAI"] },
      "model-c": {
        available_providers: ["openai", "azure"],
        fallback_models: ["model-b"],
      },
    };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-b", provider: "xAI", reason: "not found" },
      { model: "model-c", provider: "azure", reason: "not found" },
    ]);
    expect(out.catalog["model-a"].fallback_models).toEqual(["model-c"]);
    expect(out.catalog["model-c"].fallback_models).toBeUndefined();
  });

  it("is a no-op for a provider the model does not have", () => {
    const catalog = { "model-c": { available_providers: ["openai", "azure"] } };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-c", provider: "groq", reason: "x" },
    ]);
    expect(out.catalog["model-c"].available_providers).toEqual([
      "openai",
      "azure",
    ]);
    expect(out.result.retiredModels).toEqual([]);
    expect(out.result.narrowedModels).toEqual([]);
  });

  it("retires an index-only model (no available_providers) routed via index.ts", () => {
    // model-b is mapped only in index.ts (["xAI"]) with no available_providers.
    const catalog = { "model-b": { format: "openai" } };
    const out = applyDeprecations(catalog, baseIndex, baseDeprecatedIds, [
      { model: "model-b", provider: "xAI", reason: "probe not-found" },
    ]);
    expect(out.catalog["model-b"]).toMatchObject({
      retired: true,
      available_providers: [],
      providers: { xAI: { retired: true } },
    });
    expect(out.catalog["model-b"]).not.toHaveProperty("retirement_date");
    expect(out.indexContent).toContain('"model-b": [],');
    expect(out.result.retiredModels).toEqual(["model-b"]);
    expect(out.deprecatedIds).toContain("model-b");
  });

  it("removes an index.ts route that has no catalog entry", () => {
    const out = applyDeprecations({}, baseIndex, baseDeprecatedIds, [
      { model: "model-b", provider: "xAI", reason: "probe not-found" },
    ]);
    expect(out.indexContent).not.toContain('"model-b"');
    expect(out.indexContent).toContain('"model-a"');
    expect(out.result.removedRoutes).toEqual(["model-b"]);
    expect(out.result.retiredModels).toEqual([]);
  });
});

describe("parseIndexEndpointTypes / effectiveProviders", () => {
  const index = `export const DefaultEndpointTypes = {
  openai: ["openai", "azure"],
};

export const AvailableEndpointTypes: { [name: string]: ModelEndpointType[] } = {
  "meta-llama/Llama-3-70b-chat-hf": ["together"],
  "model-x": ["openai", "azure"],
};
`;

  it("parses only the AvailableEndpointTypes block", () => {
    const map = parseIndexEndpointTypes(index);
    expect(map.get("meta-llama/Llama-3-70b-chat-hf")).toEqual(["together"]);
    expect(map.get("model-x")).toEqual(["openai", "azure"]);
    expect(map.has("openai")).toBe(false); // not from DefaultEndpointTypes
  });

  it("unions model_list providers with index.ts mappings", () => {
    const map = parseIndexEndpointTypes(index);
    // index-only model: no available_providers, provider comes from index.ts
    expect(
      effectiveProviders("meta-llama/Llama-3-70b-chat-hf", {}, map),
    ).toEqual(["together"]);
    // union of both sources
    expect(
      effectiveProviders("model-x", { available_providers: ["openai"] }, map),
    ).toEqual(["openai", "azure"]);
  });
});

describe("rewriteIndexEntry / addToSyncExcluded", () => {
  it("rewrites and deletes index entries, preserving neighbors", () => {
    const idx = `export const AvailableEndpointTypes = {
  "x": ["a", "b"],
  "y": ["c"],
};
`;
    expect(rewriteIndexEntry(idx, "x", ["a"])).toContain('"x": ["a"],');
    expect(rewriteIndexEntry(idx, "y", [])).not.toContain('"y"');
    expect(rewriteIndexEntry(idx, "y", [])).toContain('"x"');
  });

  it("rewrites and removes complete multiline index arrays", async () => {
    const source = `export const AvailableEndpointTypes = {
  "vertex-model": [
    "vertex",
    "openai",
  ],
  "neighbor": ["openai"],
};
`;
    const narrowed = rewriteIndexEntry(source, "vertex-model", ["vertex"]);
    expect(narrowed).toContain('"vertex-model": ["vertex"],');
    expect(narrowed).not.toContain('    "openai",');
    const removed = rewriteIndexEntry(source, "vertex-model", []);
    expect(removed).not.toContain('"vertex"');
    expect(removed).toContain('"neighbor": ["openai"],');
    const { format } = await import("prettier");
    await expect(
      format(narrowed, { parser: "typescript" }),
    ).resolves.toBeDefined();
    await expect(
      format(removed, { parser: "typescript" }),
    ).resolves.toBeDefined();
  });

  it("adds ids to the deprecated-ids list, sorted and de-duplicated", () => {
    expect(addToDeprecatedIds(["a"], ["b", "a"])).toEqual(["a", "b"]);
    expect(addToDeprecatedIds(["m"], ["c", "z"])).toEqual(["c", "m", "z"]);
  });
});

describe("NEVER_DEPRECATE_MODELS (don't-deprecate list)", () => {
  const readJson = (rel: string) =>
    JSON.parse(fs.readFileSync(path.resolve(__dirname, rel), "utf-8"));

  it("keeps the gated OpenAI GPT-5.6 preview family", () => {
    for (const id of [
      "gpt-5.6-cyber",
      "daybreak-blue-latest",
      "daybreak-red-latest",
    ]) {
      expect(NEVER_DEPRECATE_MODELS.has(id)).toBe(true);
    }
  });

  it("protects the gated Claude Mythos 5.2 preview", () => {
    expect(NEVER_DEPRECATE_MODELS.has("claude-mythos-5-2")).toBe(true);
  });

  it("never lists a preserved model as deprecated (no contradiction)", () => {
    const deprecated: string[] = readJson("./deprecated_model_ids.json");
    for (const id of NEVER_DEPRECATE_MODELS) {
      expect(deprecated).not.toContain(id);
    }
  });

  it("keeps every preserved model present in the catalog", () => {
    const catalog: Record<string, unknown> = readJson(
      "../schema/model_list.json",
    );
    for (const id of NEVER_DEPRECATE_MODELS) {
      expect(catalog[id]).toBeDefined();
    }
  });
});

describe("Baseten's published shutdown schedule", () => {
  const heading = "## Planned deprecations";
  const header =
    "| Model | Slug | Deprecation date | Recommended replacement |";
  const separator = "| - | - | - | - |";
  const knownSlugs = new Set(["vendor/Still-Listed", "vendor/other"]);

  it("retires exact catalog slugs the day after the listed date, even for still-listed models", () => {
    const markdown = `
## Example

${header}
${separator}
| Not a notice | \`vendor/Still-Listed\` | January 1, 2027 | — |

${heading}

${header}
${separator}
| Still listed | \`vendor/Still-Listed\` | December 23, 2026, at 5 PM PT | \`vendor/replacement\` |
| Case mismatch | \`vendor/still-listed\` | December 23, 2026 | — |
| Unknown | \`vendor/unknown\` | December 23, 2026 | — |
| Other | \`vendor/other\` | December 31, 2026 | — |

## Next steps
`;
    expect(parseBasetenRetirementDates(markdown, knownSlugs)).toEqual(
      new Map([
        ["vendor/Still-Listed", "2026-12-24"],
        ["vendor/other", "2027-01-01"],
      ]),
    );
  });

  it.each([
    "",
    [heading, header, separator].join("\n"),
    [heading, header.replace("Slug", "Name"), separator].join("\n"),
    [
      heading,
      header,
      separator,
      "| Good | `vendor/other` | January 2, 2027 | — |",
      "| Bad | `vendor/Still-Listed` | February 30, 2027 | — |",
    ].join("\n"),
  ])("rejects an empty or malformed schedule (%#)", (markdown) => {
    expect(parseBasetenRetirementDates(markdown, knownSlugs)).toBeUndefined();
  });
});

describe("Anthropic's published shutdown schedule", () => {
  it.each([true, false])(
    "reports scheduled dates independently of live model probes (credential present: %s)",
    async (hasCredential) => {
      const model = "claude-example-20251101";
      const source =
        "https://docs.claude.com/en/docs/about-claude/model-deprecations.md";
      const server = setupServer(
        http.post("*/api/secret", () =>
          HttpResponse.json(
            hasCredential ? [{ type: "anthropic", secret: "test" }] : [],
          ),
        ),
        http.get("https://api.anthropic.com/v1/models", () =>
          HttpResponse.json({ data: [{ id: model }] }),
        ),
        http.get(source, () =>
          HttpResponse.text(
            `| ${model} | Deprecated | November 23, 2026 | January 22, 2027 |`,
          ),
        ),
      );
      server.listen({ onUnhandledRequest: "error" });
      try {
        const report = await runAudit({
          braintrustApiKey: "test",
          catalog: {
            [model]: {
              available_providers: ["anthropic"],
              providers: { anthropic: { retirement_date: "2027-01-22" } },
              retirement_date: "2027-01-22",
            },
          },
          indexContent: "",
          concurrency: 1,
          providerFilter: ["anthropic"],
        });
        expect(report.retirements).toMatchObject([
          {
            model,
            provider: "anthropic",
            deprecation_date: "2026-11-23",
            retirement_date: "2027-01-22",
            source,
          },
        ]);
        expect(report.deprecations).toEqual([]);
      } finally {
        server.close();
      }
    },
  );

  it("parses fixed dates and aliases without treating upcoming shutdowns as retired", () => {
    const markdown = `
| API model name | Current state | Deprecated | Tentative retirement date |
| --- | --- | --- | --- |
| claude-example-20251101 | Deprecated | November 23, 2026 | January 22, 2027 |
| claude-past-20241001 | Retired | May 1, 2026 | July 1, 2026 |
| claude-tentative | Deprecated | November 23, 2026 | Not sooner than January 22, 2027 |
| claude-pending | Deprecated | November 23, 2026 | To be announced |
| claude-missing | Deprecated | November 23, 2026 | N/A |
| claude-invalid | Deprecated | November 23, 2026 | February 30, 2027 |
| claude-active | Active | N/A | January 22, 2027 |

### A scheduled shutdown

| Retirement date | Deprecated model | Recommended replacement |
| --- | --- | --- |
| January 22, 2027 | \`claude-example-20251101\` | \`claude-active\` |

This retirement includes \`claude-example\`.

### A past shutdown

| Retirement date | Deprecated model | Recommended replacement |
| --- | --- | --- |
| July 1, 2026 | \`claude-past-20241001\` | \`claude-active\` |

This retirement includes \`claude-past\`.
`;
    expect(parseAnthropicRetirements(markdown)).toEqual({
      scheduled: new Map([
        [
          "claude-example-20251101",
          { deprecation_date: "2026-11-23", retirement_date: "2027-01-22" },
        ],
        [
          "claude-example",
          { deprecation_date: "2026-11-23", retirement_date: "2027-01-22" },
        ],
      ]),
      retired: new Map(
        ["claude-past-20241001", "claude-past"].map((model) => [
          model,
          { deprecation_date: "2026-05-01", retirement_date: "2026-07-01" },
        ]),
      ),
    });
  });

  it("returns no notices without a model lifecycle table", () => {
    expect(parseAnthropicRetirements("## Deprecation history")).toEqual({
      scheduled: new Map(),
      retired: new Map(),
    });
  });
});

describe("lifecycle dates from the audit", () => {
  it("reads OpenRouter expiration_date keyed by slug", () => {
    const dates = parseOpenRouterRetirementDates({
      data: [
        { id: "z-ai/glm-4.5", expiration_date: "2026-12-31" },
        { id: "openai/gpt-5", expiration_date: null },
        { id: "vendor/bad-date", expiration_date: "soon" },
        { id: "vendor/no-date" },
      ],
    });
    expect([...dates]).toEqual([["z-ai/glm-4.5", "2026-12-31"]]);
  });

  it("only proposes retirement for models the provider alone serves", () => {
    const catalog = {
      "z-ai/glm-4.5": { available_providers: ["openrouter"] },
      "shared/model": { available_providers: ["openrouter", "together"] },
      "already/dated": {
        available_providers: ["openrouter"],
        retirement_date: "2026-11-20",
      },
      "index/only": {},
    };
    const updates = retirementUpdatesFromDates({
      provider: "openrouter",
      models: Object.keys(catalog),
      catalog,
      indexMap: new Map([["index/only", ["openrouter", "baseten"]]]),
      dates: new Map([
        ["z-ai/glm-4.5", "2026-12-31"],
        ["shared/model", "2026-12-31"],
        ["already/dated", "2026-11-20"],
        ["index/only", "2026-12-31"],
      ]),
    });
    expect(updates.map((u) => [u.model, u.retirement_date])).toEqual([
      ["z-ai/glm-4.5", "2026-12-31"],
    ]);
    expect(updates[0].previous_retirement_date).toBeNull();
  });

  it("flags models still listed after their retirement_date", () => {
    const notes = stillServedAfterRetirement({
      provider: "together",
      models: ["live/past", "live/future", "gone/past"],
      catalog: {
        "live/past": { retirement_date: "2026-10-16" },
        "live/future": { retirement_date: "2027-01-01" },
        "gone/past": { retirement_date: "2026-10-16" },
      },
      liveList: new Set(["live/past", "live/future"]),
      now: new Date("2026-11-17T00:00:00Z"),
    });
    expect(notes.map((n) => n.model)).toEqual(["live/past"]);
  });

  it("sets retirement_date and flags surprising removals", () => {
    const catalog: Record<string, Record<string, unknown>> = {
      "z-ai/glm-4.5": { available_providers: ["openrouter"] },
      "early/removal": {
        available_providers: ["openai"],
        retirement_date: "2027-02-01",
      },
      "undated/removal": { available_providers: ["openai"] },
      "expected/removal": {
        available_providers: ["openai"],
        retirement_date: "2026-10-23",
      },
    };
    const applied = applyRetirements(catalog, [
      {
        model: "z-ai/glm-4.5",
        provider: "openrouter",
        retirement_date: "2026-12-31",
        previous_retirement_date: null,
        source: "openrouter",
      },
    ]);
    expect(applied).toEqual(["z-ai/glm-4.5"]);
    expect(catalog["z-ai/glm-4.5"].retirement_date).toBe("2026-12-31");

    const notes = retirementReviewNotes(
      catalog,
      ["early/removal", "undated/removal", "expected/removal"],
      new Date("2026-11-17T00:00:00Z"),
    );
    expect(notes.map((n) => [n.model, n.note])).toEqual([
      [
        "early/removal",
        "retired by the audit on 2026-11-17, before its retirement_date 2027-02-01",
      ],
      [
        "undated/removal",
        "retired by the audit on 2026-11-17 with no retirement_date on record; check the provider's notice",
      ],
    ]);
    expect(
      buildSummaryMarkdown({ retirements: [], reviewNotes: notes }),
    ).toContain("### Needs review");
  });
});

describe("isRetired", () => {
  const now = new Date("2026-11-17T12:00:00Z");
  it("is true for retired: true or a retirement_date on or before today", () => {
    expect(isRetired({ retired: true }, now)).toBe(true);
    expect(isRetired({ retirement_date: "2026-11-17" }, now)).toBe(true);
    expect(isRetired({ retirement_date: "2026-11-18" }, now)).toBe(false);
    expect(isRetired({}, now)).toBe(false);
    expect(isRetired(undefined, now)).toBe(false);
  });
});
