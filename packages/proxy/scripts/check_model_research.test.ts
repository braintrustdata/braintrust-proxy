import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkModelCapabilities,
  checkModelPrices,
  checkModelResearch,
  providerCapabilityLookup,
  readEvidenceFile,
} from "./check_model_research";

const success = { type: "result", subtype: "success", is_error: false };

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("checkModelPrices", () => {
  const model = "databricks-inkling-2-small";
  const field = "input_cost_per_mil_tokens";
  const after = { [model]: { [field]: 0.3, displayName: "Inkling 2 Small" } };
  const mappings = {
    before: "",
    after: `export const AvailableEndpointTypes = {
      "${model}": ["databricks"],
};`,
  };
  const evidence = {
    model,
    provider: "databricks",
    surface: "Mosaic AI Model Serving",
    field,
    value: 0.3,
    source: "https://docs.databricks.com/pricing-example",
    quote:
      "Mosaic AI Model Serving: Inkling 2 Small, $0.30 per million input tokens",
  };

  it("rejects copied Fireworks pricing even if its source is labeled Databricks", () => {
    const source = "https://fireworks.ai/models/fireworks/inkling-2-small";
    expect(() =>
      checkModelPrices(
        {},
        after,
        [
          {
            ...evidence,
            model: "accounts/fireworks/models/inkling-2-small",
            provider: "fireworks",
            source,
          },
          { ...evidence, source },
          { ...evidence, value: 0.29 },
        ],
        mappings,
      ),
    ).toThrow("missing exact-provider pricing evidence");
  });

  it("accepts an exact source or omission, but does not inherit prices onto new routes", () => {
    expect(() =>
      checkModelPrices({}, after, [evidence], mappings),
    ).not.toThrow();
    expect(() =>
      checkModelPrices({}, { [model]: {} }, [], mappings),
    ).not.toThrow();
    expect(() =>
      checkModelPrices(after, after, [], {
        before: mappings.after,
        after: mappings.after,
      }),
    ).not.toThrow();
    expect(() => checkModelPrices(after, after, [], mappings)).toThrow(
      "missing exact-provider pricing evidence",
    );
  });

  it.each([
    [
      "another model",
      "Mosaic AI Model Serving: Llama 3, $0.30 per million input tokens",
    ],
    [
      "a longer model ID",
      "Mosaic AI Model Serving: databricks-inkling-2-small-preview, $0.30 per million input tokens",
    ],
    [
      "another surface",
      "Provisioned Throughput: Inkling 2 Small, $0.30 per million input tokens",
    ],
    [
      "another rate",
      "Mosaic AI Model Serving: Inkling 2 Small, $10.30 per million input tokens",
    ],
    [
      "a rate with extra digits",
      "Mosaic AI Model Serving: Inkling 2 Small, $0.301 per million input tokens",
    ],
  ])("rejects a same-provider excerpt for %s", (_reason, quote) => {
    expect(() =>
      checkModelPrices({}, after, [{ ...evidence, quote }], mappings),
    ).toThrow("missing exact-provider pricing evidence");
  });

  it.each([
    ["google", "Gemini API", "https://aistudio.google.com/docs/pricing"],
    [
      "vertex",
      "Agent Platform",
      "https://cloud.google.com/model-garden/pricing",
    ],
  ])("accepts %s pricing from %s", (provider, surface, source) => {
    const gemini = "gemini-nano-banana-3";
    expect(() =>
      checkModelPrices(
        {},
        { [gemini]: { [field]: 1.5 } },
        [
          {
            model: gemini,
            provider,
            surface,
            field,
            value: 1.5,
            source,
            quote: `${surface}: ${gemini}, $1.50 per million input tokens`,
          },
        ],
        {
          before: "",
          after: `export const AvailableEndpointTypes = {
      "${gemini}": ["${provider}"],
};`,
        },
      ),
    ).not.toThrow();
  });

  it("rejects a quoted surface that does not serve the catalog route", () => {
    const surface = "Provisioned Throughput";
    const quote = evidence.quote.replace(evidence.surface, surface);
    expect(() =>
      checkModelPrices({}, after, [{ ...evidence, surface, quote }], mappings),
    ).toThrow("missing exact-provider pricing evidence");
  });

  it.each([
    {
      field: "output_cost_per_mil_tokens",
      rates: "input $0.30 per 1M tokens, output $0.60 per 1M tokens",
      correct: 0.6,
      wrong: 0.3,
    },
    {
      field: "input_cost_per_mil_tokens",
      rates: "input $0.0003 per 1K tokens",
      correct: 0.3,
      wrong: 0.0003,
    },
    {
      field: "input_cost_per_token",
      rates: "input $0.0003 per 1,000 tokens",
      correct: 0.0000003,
      wrong: 0.0003,
    },
    {
      field: "input_audio_cost_per_mil_tokens",
      rates:
        "$0.30 per million input tokens; $0.60 per million audio input tokens",
      correct: 0.6,
      wrong: 0.3,
    },
    {
      field: "input_cache_read_cost_per_mil_tokens",
      rates:
        "cache write $0.30 per 1M tokens | cached input $0.60 per 1M tokens",
      correct: 0.6,
      wrong: 0.3,
    },
    {
      field: "input_cache_write_1h_cost_per_mil_tokens",
      rates:
        "5m Cache Writes: $0.30 / 1M tokens\n1h Cache Writes: $0.60 / 1M tokens",
      correct: 0.6,
      wrong: 0.3,
    },
  ])(
    "checks the labeled rate and token unit for $field",
    ({ field, rates, correct, wrong }) => {
      const quote = `${evidence.surface}: ${model}\n${rates}`;
      const check = (value: number) =>
        checkModelPrices(
          {},
          { [model]: { [field]: value } },
          [{ ...evidence, field, value, quote }],
          mappings,
        );
      expect(() => check(correct)).not.toThrow();
      expect(() => check(wrong)).toThrow(
        "missing exact-provider pricing evidence",
      );
    },
  );

  describe("audio rates", () => {
    const duration = "audio_duration_cost_per_second";
    const standby = "audio_standby_cost_per_second";
    const model = "gpt-live";
    const surface = "OpenAI API";
    const mappings = { before: "", after: "" };
    const catalog = (field: string, value: number) => ({
      [model]: { available_providers: ["openai"], [field]: value },
    });
    const check = (field: string, value: number, rates: string) =>
      checkModelPrices(
        {},
        catalog(field, value),
        [
          {
            model,
            provider: "openai",
            surface,
            field,
            value,
            source: "https://openai.com/pricing-example",
            quote: `${surface}: ${model}\n${rates}`,
          },
        ],
        mappings,
      );

    it.each([duration, standby])("requires evidence for %s", (field) => {
      expect(() =>
        checkModelPrices({}, catalog(field, 0.0001), [], mappings),
      ).toThrow(`missing exact-provider pricing evidence for ${field}`);
    });

    it.each([
      [duration, "Duration: $0.006 per minute", 0.0001],
      [duration, "$0.006 per active minute", 0.0001],
      [duration, "Active: $0.05/min; Standby: $0.02/min", 0.05 / 60],
      [standby, "Active: $0.05/min; Standby: $0.02/min", 0.02 / 60],
      [standby, "Standby: $0.36 per hour", 0.0001],
      [standby, "USD 0.001 per second of standby", 0.001],
    ])("verifies %s from %s", (field, quote, value) => {
      expect(() => check(field, value, quote)).not.toThrow();
    });

    it.each([
      [duration, "Standby: $0.006 per minute", 0.0001],
      [standby, "Active: $0.006 per minute", 0.0001],
      [duration, "$0.006 per minute", 0.0001],
      [duration, "Duration: $0.006 per minute of standby", 0.0001],
      [duration, "Duration: $0.006 per minute", 0.006],
      [duration, "Duration: $0.0001 per million tokens", 0.0001],
      [duration, "Active tokens: $0.006 per minute", 0.0001],
      [duration, "-$0.006 per active minute", 0.0001],
    ])("rejects %s from %s at %s", (field, quote, value) => {
      expect(() => check(field, value, quote)).toThrow(
        "missing exact-provider pricing evidence",
      );
    });
  });

  it("requires evidence when direct sync adds a route but leaves its price unchanged", () => {
    const cwd = mkdtempSync(join(tmpdir(), "model-price-evidence-"));
    const write = (path: string, content: string) =>
      writeFileSync(join(cwd, path), content);
    const git = (...args: string[]) => execFileSync("git", args, { cwd });
    try {
      const schema = "packages/proxy/schema";
      const catalog = `${schema}/model_list.json`;
      const index = `${schema}/index.ts`;
      mkdirSync(join(cwd, schema), { recursive: true });
      git("init", "--quiet");
      const entry = { [field]: 0.3, available_providers: ["together"] };
      write(catalog, JSON.stringify({ "shared-model": entry }));
      write(index, "");
      git("add", catalog, index);
      git(
        "-c",
        "user.name=Pricing Test",
        "-c",
        "user.email=pricing-test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--quiet",
        "-m",
        "Base catalog",
      );

      write(
        catalog,
        JSON.stringify({
          "shared-model": {
            ...entry,
            available_providers: ["together", "groq"],
          },
        }),
      );
      write("execution.json", JSON.stringify([success]));
      write("price-evidence.json", "[]");

      const result = spawnSync(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("./check_model_research.ts", import.meta.url)),
        ],
        {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            EXECUTION_FILE: "execution.json",
            PRICE_EVIDENCE_FILE: "price-evidence.json",
            CAPABILITY_EVIDENCE_FILE: "",
          },
        },
      );
      expect(result.stderr).toContain(
        `shared-model @ groq: missing exact-provider pricing evidence for ${field}`,
      );
      expect(result.status).toBe(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("checkModelCapabilities", () => {
  const model = "accounts/fireworks/models/inkling-2-small";
  const after = {
    [model]: { multimodal: true, available_providers: ["fireworks"] },
  };
  const claim = {
    model,
    provider: "fireworks",
    surface: "Serverless",
    capability: "multimodal",
    supported: true,
    source: "https://fireworks.ai/models/fireworks/inkling-2-small",
    quote: `${model} supports image input on Fireworks Serverless.`,
  };

  it("rejects image support from a different provider or model", async () => {
    await expect(
      checkModelCapabilities(
        {},
        after,
        [
          { ...claim, provider: "openrouter" },
          { ...claim, model: "accounts/fireworks/models/inkling" },
          { ...claim, surface: "Dedicated" },
        ],
        async () => undefined,
      ),
    ).rejects.toThrow("missing exact-provider evidence for multimodal");
  });

  it.each([true, false])(
    "lets a provider negative win over a positive (structured: %s)",
    async (structuredNegative) => {
      const negativeQuote = `${model} does not support image input on Fireworks Serverless.`;
      vi.stubGlobal("fetch", async () => new Response(negativeQuote));
      await expect(
        checkModelCapabilities(
          {},
          after,
          structuredNegative
            ? [claim]
            : [claim, { ...claim, supported: false, quote: negativeQuote }],
          async () => (structuredNegative ? false : true),
        ),
      ).rejects.toThrow("multimodal is unsupported");
    },
  );

  it("accepts exact-provider evidence, structured metadata, or unchanged claims", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          `<p><code>${model}</code>\n supports image input on Fireworks Serverless.</p>`,
        ),
    );
    await expect(
      checkModelCapabilities({}, after, [claim], async () => undefined),
    ).resolves.toBeUndefined();
    await expect(
      checkModelCapabilities({}, after, [], async () => true),
    ).resolves.toBeUndefined();
    await expect(
      checkModelCapabilities(after, after, [], async () => false),
    ).resolves.toBeUndefined();
  });

  it.each([
    { source: "https://openrouter.ai/models/inkling-2-small" },
    { body: "This source does not mention the quoted claim." },
    {
      body: `accounts/fireworks/models/inkling-2-small-fast supports image input on Fireworks Serverless.`,
    },
    {
      body: `${model} supports image input on Fireworks Serverless only on dedicated deployments.`,
    },
    { quote: `${model} supports reasoning on Fireworks Serverless.` },
    { quote: `${model} does not support image input on Fireworks Serverless.` },
    { quote: `${model} supports image input on Fireworks Dedicated.` },
  ])(
    "rejects relabeled, fabricated, or unrelated source evidence: %j",
    async ({ source, body, quote }) => {
      vi.stubGlobal(
        "fetch",
        async () => new Response(body ?? quote ?? claim.quote),
      );
      await expect(
        checkModelCapabilities(
          {},
          after,
          [
            {
              ...claim,
              source: source ?? claim.source,
              quote: quote ?? claim.quote,
            },
          ],
          async () => undefined,
        ),
      ).rejects.toThrow("missing exact-provider evidence for multimodal");
    },
  );

  it("does not follow redirects outside the claimed provider's domains", async () => {
    const fetch = vi.fn(async () => Response.redirect("https://example.com/"));
    vi.stubGlobal("fetch", fetch);
    await expect(
      checkModelCapabilities({}, after, [claim], async () => undefined),
    ).rejects.toThrow("missing exact-provider evidence for multimodal");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports an unavailable source separately from missing provider evidence", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
    await expect(
      checkModelCapabilities({}, after, [claim], async () => undefined),
    ).rejects.toThrow("Provider evidence request failed with HTTP 503");
  });

  it("does not let an unverified negative override structured support", async () => {
    vi.stubGlobal("fetch", async () => new Response(claim.quote));
    await expect(
      checkModelCapabilities(
        {},
        after,
        [
          {
            ...claim,
            supported: false,
            quote: `${model} does not support image input on Fireworks Serverless.`,
          },
        ],
        async () => true,
      ),
    ).resolves.toBeUndefined();
  });

  it("resolves index-only companions and still rejects claims with no route", async () => {
    const companion = "publishers/anthropic/models/claude-opus-5-5";
    const catalog = { [companion]: { reasoning: true } };
    const vertexClaim = {
      ...claim,
      model: companion,
      provider: "vertex",
      surface: "Vertex AI Model Garden",
      capability: "reasoning",
      source:
        "https://cloud.google.com/vertex-ai/generative-ai/docs/partner-models/claude",
      quote: `${companion} supports extended thinking.`,
    };
    vi.stubGlobal("fetch", async () => new Response(vertexClaim.quote));
    const index = `export const AvailableEndpointTypes = {
      "${companion}": ["vertex"],
};`;
    await expect(
      checkModelCapabilities(
        {},
        catalog,
        [vertexClaim],
        async () => undefined,
        {
          before: "",
          after: index,
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      checkModelCapabilities(catalog, catalog, [], async () => undefined, {
        before: index,
        after: index,
      }),
    ).resolves.toBeUndefined();
    await expect(
      checkModelCapabilities({}, catalog, [vertexClaim], async () => undefined),
    ).rejects.toThrow("no provider to verify reasoning against");
  });
});

describe("Anthropic capability evidence", () => {
  const model = "claude-sonnet-5-6";
  const catalog = {
    [model]: {
      available_providers: ["anthropic"],
      multimodal: true,
      reasoning: true,
    },
  };
  const url = `https://api.anthropic.com/v1/models/${model}`;
  const capabilities = {
    image_input: { supported: true },
    thinking: { supported: true },
  };

  it("verifies both flags from one exact-model lookup without quoted evidence", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    const fetch = vi.fn(async () => Response.json({ id: model, capabilities }));
    vi.stubGlobal("fetch", fetch);

    await expect(
      checkModelCapabilities({}, catalog, [], providerCapabilityLookup()),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({
        headers: {
          "anthropic-version": "2023-06-01",
          "x-api-key": "test-key",
        },
        redirect: "error",
      }),
    );
  });

  it.each([
    { id: "claude-opus-5-6", capabilities },
    { id: model, capabilities: null },
  ])(
    "rejects a generic thinking quote when exact model metadata is unavailable: %j",
    async (body) => {
      vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
      vi.stubGlobal("fetch", async () => Response.json(body));

      await expect(
        checkModelCapabilities(
          {},
          { [model]: { ...catalog[model], multimodal: false } },
          [
            {
              model,
              provider: "anthropic",
              surface: "Claude API",
              capability: "reasoning",
              supported: true,
              source:
                "https://platform.claude.com/docs/en/about-claude/models/overview",
              quote:
                "| Thinking | Adaptive (always on) | Adaptive (always on) |",
            },
          ],
          providerCapabilityLookup(),
        ),
      ).rejects.toThrow("missing exact-provider evidence for reasoning");
    },
  );

  it("rejects an explicitly unsupported capability", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
    vi.stubGlobal("fetch", async () =>
      Response.json({
        id: model,
        capabilities: { ...capabilities, thinking: { supported: false } },
      }),
    );
    await expect(
      checkModelCapabilities({}, catalog, [], providerCapabilityLookup()),
    ).rejects.toThrow(`${model} @ anthropic: reasoning is unsupported`);
  });

  it("accepts an exact provider quote when no API key is configured", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    const source =
      "https://platform.claude.com/docs/en/about-claude/models/overview";
    const quote = `${model} supports extended thinking.`;
    const fetch = vi.fn(async () => new Response(quote));
    vi.stubGlobal("fetch", fetch);
    await expect(
      checkModelCapabilities(
        {},
        { [model]: { ...catalog[model], multimodal: false } },
        [
          {
            model,
            provider: "anthropic",
            surface: "Claude API",
            capability: "reasoning",
            supported: true,
            source,
            quote,
          },
        ],
        providerCapabilityLookup(),
      ),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      new URL(source),
      expect.anything(),
    );
  });
});

describe("providerCapabilityLookup", () => {
  it.each([
    [
      "openrouter",
      "https://openrouter.ai/api/v1/models",
      undefined,
      {
        data: [
          {
            id: "test/model",
            architecture: { input_modalities: ["text"] },
            supported_parameters: ["reasoning_effort"],
          },
        ],
      },
    ],
    [
      "cerebras",
      "https://api.cerebras.ai/public/v1/models",
      undefined,
      {
        data: [
          {
            id: "test/model",
            capabilities: { vision: false, reasoning: true },
          },
        ],
      },
    ],
    [
      "groq",
      "https://api.groq.com/openai/v1/models",
      "GROQ_API_KEY",
      {
        data: [
          {
            id: "test/model",
            input_modalities: ["text"],
            supported_features: ["reasoning"],
          },
        ],
      },
    ],
    [
      "baseten",
      "https://inference.baseten.co/v1/models",
      "BASETEN_API_KEY",
      {
        data: [
          {
            id: "test/model",
            input_modalities: ["text"],
            supported_features: ["reasoning"],
          },
        ],
      },
    ],
    [
      "xAI",
      "https://api.x.ai/v1/language-models",
      "XAI_API_KEY",
      { models: [{ id: "test/model", input_modalities: ["text"] }] },
    ],
  ] as const)(
    "checks exact %s model metadata once per validation",
    async (provider, url, key, body) => {
      const fetch = vi.fn(async () => Response.json(body));
      vi.stubGlobal("fetch", fetch);
      if (key) vi.stubEnv(key, "test-key");
      const lookup = providerCapabilityLookup();
      await expect(lookup("test/model", provider, "multimodal")).resolves.toBe(
        false,
      );
      await expect(lookup("test/model", provider, "reasoning")).resolves.toBe(
        provider === "xAI" ? undefined : true,
      );
      await expect(
        lookup("test/model-fast", provider, "multimodal"),
      ).resolves.toBeUndefined();
      expect(fetch).toHaveBeenCalledExactlyOnceWith(
        url,
        expect.objectContaining({
          headers: key ? { Authorization: "Bearer test-key" } : {},
        }),
      );
    },
  );

  it("reads Meta family page model IDs and capabilities once per family", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(`<h2>At a glance</h2><table><tbody>
<tr><td><strong><a><span>Standard mode</span></a> model IDs</strong></td><td><code>muse-test-2.0</code>, <code>muse-test-1.0</code></td></tr>
<tr><td><strong>Contributor-mode variants</strong></td><td><code>muse-test-2.0-contributor</code></td></tr>
<tr><td><strong>Input</strong></td><td>Text, image, and PDF</td></tr>
<tr><td><strong><a><span>Reasoning effort</span></a></strong></td><td><code>&quot;minimal&quot;</code> to <code>&quot;max&quot;</code></td></tr>
</tbody></table>`),
    );
    vi.stubGlobal("fetch", fetch);
    const lookup = providerCapabilityLookup();
    await expect(lookup("muse-test-2.0", "meta", "multimodal")).resolves.toBe(
      true,
    );
    await expect(
      lookup("muse-test-2.0-contributor", "meta", "reasoning"),
    ).resolves.toBe(true);
    await expect(
      lookup("muse-test-3.0", "meta", "multimodal"),
    ).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "https://dev.meta.ai/docs/muse-test",
      expect.objectContaining({ redirect: "error" }),
    );
  });

  const metaIds =
    "<tr><td>Model IDs</td><td><code>muse-test-2.0</code></td></tr>";
  it.each([
    [
      "no At a glance table",
      `<table>${metaIds}</table>`,
      "multimodal",
      undefined,
    ],
    [
      "no input row",
      `At a glance<table>${metaIds}</table>`,
      "multimodal",
      undefined,
    ],
    [
      "no reasoning row",
      `At a glance<table>${metaIds}</table>`,
      "reasoning",
      undefined,
    ],
    [
      "text-only input",
      `At a glance<table>${metaIds}<tr><td>Input</td><td>Text</td></tr></table>`,
      "multimodal",
      false,
    ],
  ] as const)(
    "handles a Meta family page with %s",
    async (_, html, flag, expected) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(html)),
      );
      await expect(
        providerCapabilityLookup()("muse-test-2.0", "meta", flag),
      ).resolves.toBe(expected);
    },
  );
});

describe("checkModelResearch", () => {
  it("accepts successful research, including a verified no-change outcome", () => {
    expect(() => checkModelResearch([success])).not.toThrow();
  });

  const unavailableToolError =
    "<tool_use_error>Error: No such tool available: Bash. Bash is disabled for this session, in subagents as well as here.</tool_use_error>";

  it.each([
    { content: unavailableToolError },
    { content: [{ type: "text", text: unavailableToolError }] },
    { content: "No such tool available: Bash" },
  ])(
    "accepts an unavailable tool when the agent reports success: %j",
    ({ content }) => {
      expect(() =>
        checkModelResearch([
          {
            type: "user",
            message: {
              content: [{ type: "tool_result", is_error: true, content }],
            },
          },
          success,
        ]),
      ).not.toThrow();
    },
  );

  it.each([
    { content: "HTTP 400: upstream returned No such tool available: Bash" },
    {
      content: [
        { type: "text", text: unavailableToolError },
        { type: "text", text: "HTTP 400: invalid request" },
      ],
    },
  ])(
    "blocks other errors that mention an unavailable tool: %j",
    ({ content }) => {
      expect(() =>
        checkModelResearch([
          {
            type: "user",
            message: {
              content: [{ type: "tool_result", is_error: true, content }],
            },
          },
          success,
        ]),
      ).toThrow("API or tool error");
    },
  );

  it.each(["WebFetch", "WebSearch", "Agent"])(
    "blocks a failed %s even when the agent reports success",
    (tool) => {
      expect(() =>
        checkModelResearch([
          {
            type: "assistant",
            message: {
              content: [{ type: "tool_use", name: tool, id: "research" }],
            },
          },
          {
            type: "user",
            message: {
              content: [
                {
                  type: "tool_result",
                  tool_use_id: "research",
                  is_error: true,
                  content:
                    'HTTP 400: To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead of {"type": "disabled"}.',
                },
              ],
            },
          },
          success,
        ]),
      ).toThrow("API or tool error");
    },
  );

  it("blocks delegated API errors", () => {
    expect(() =>
      checkModelResearch([
        {
          type: "assistant",
          error: "invalid_request",
          parent_tool_use_id: "agent",
        },
        success,
      ]),
    ).toThrow("API or tool error");
  });

  it.each([
    [],
    [{ type: "result", subtype: "error_max_turns", is_error: true }],
    [{ type: "result", subtype: "success", is_error: true }],
    [{ type: "result", subtype: "success" }],
  ])("blocks incomplete or failed execution: %j", (...messages) => {
    expect(() => checkModelResearch(messages)).toThrow();
  });

  it("rejects malformed transcripts", () => {
    expect(() => checkModelResearch({})).toThrow();
  });
});
