import { expect, test } from "vitest";
import type { ModelSpec } from "../schema/models";
import {
  parseBedrockCard,
  parseBedrockLifecycle,
  reconcileBedrock,
  syncBedrockProfiles,
} from "./reconcile_bedrock_models";
import { collectEnrichmentTasks } from "./collect_changed_model_ids";
import { canonicalizeLocalModelsContent } from "./sync_models";

const us = "us.openai.gpt-6.3-astra";
const global = "global.openai.gpt-6.3-astra";
const source =
  "https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-3-astra.html";
const baseModels = {
  "gpt-6.3-astra": {
    displayName: "GPT-6.3 Astra",
    format: "openai",
    flavor: "chat",
    reasoning: true,
    available_providers: ["openai"],
  },
} satisfies Record<string, ModelSpec>;

const astraCard = `
  <p><b>Model lifecycle:</b> Active</p>
  <p><b>Max output tokens:</b> 130,000</p>
  <table>
    <tr><th>Input Modalities</th><th>Output Modalities</th></tr>
    <tr><td><img alt="supported"> Image — Yes</td><td><img alt="supported"> Text — Yes</td></tr>
  </table>
  <p><b>APIs supported on <code class="code">bedrock-runtime</code></b></p>
  <table>
    <tr><th>Chat Completions</th><th>Converse</th></tr>
    <tr><td><img alt="supported"> Yes</td><td><img alt="supported"> Yes</td></tr>
  </table>
  <h2>Pricing</h2>
  <p>All prices are in USD per 1 million tokens.</p>
  ${[
    [
      "short context (272K input tokens or fewer)",
      ["8.80", "44", "0.44", "11"],
      ["8", "40", "0.40", "10"],
    ],
    [
      "long context (more than 272K input tokens)",
      ["17.60", "66", "0.88", "22"],
      ["16", "60", "0.80", "20"],
    ],
  ]
    .map(
      ([title, geoPrices, globalPrices]) => `
    <h3>Standard — Commercial Regions, ${title}</h3>
    <table>
      <tr><th>Inference option</th><th>Input</th><th>Output</th>
        <th>Input — cache read</th><th>Input — 30-minute cache write</th></tr>
      ${[
        ["Geo CRIS", geoPrices],
        ["Global CRIS", globalPrices],
      ]
        .map(
          ([option, prices]) =>
            `<tr><td>${option}</td>${(prices as string[]).map((price) => `<td>$${price}</td>`).join("")}</tr>`,
        )
        .join("")}
    </table>
  `,
    )
    .join("")}
  <h2>Programmatic Access</h2>
  <table>
    <tr><th>Endpoint</th><th>Model ID</th><th>In-Region endpoint URL</th>
      <th>Geo inference ID</th><th>Global inference ID</th></tr>
    <tr><td><code>bedrock-runtime</code></td><td>openai.gpt-6.3-astra</td><td>Not supported</td>
      <td>${us}</td><td>${global}</td></tr>
  </table>
`;

test("creates both Astra profiles with AWS context bands and skips re-enriching verified pricing", () => {
  const card = { ...parseBedrockCard(astraCard), source };
  const { catalog, changed, verified } = syncBedrockProfiles(
    [card],
    baseModels,
    "2026-12-21",
  );
  expect(changed).toEqual([`${us} — ${source}`, `${global} — ${source}`]);
  const { models } = canonicalizeLocalModelsContent(JSON.stringify(catalog));
  expect(models["gpt-6.3-astra"].fallback_models).toEqual([global, us]);
  expect(models[us]).toMatchObject({
    available_providers: ["bedrock"],
    max_output_tokens: 130_000,
    multimodal: true,
    input_cost_per_mil_tokens: 8.8,
    input_cache_write_30m_cost_per_mil_tokens: 11,
    pricing: {
      bedrock: {
        standard: [
          { max_input_tokens: 272_000, output_cost_per_mil_tokens: 44 },
          {
            min_input_tokens: 272_001,
            output_cost_per_mil_tokens: 66,
            input_cache_read_cost_per_mil_tokens: 0.88,
            input_cache_write_30m_cost_per_mil_tokens: 22,
          },
        ],
      },
    },
  });
  expect(models[global].pricing?.bedrock?.standard).toMatchObject([
    {
      max_input_tokens: 272_000,
      input_cost_per_mil_tokens: 8,
      output_cost_per_mil_tokens: 40,
    },
    {
      min_input_tokens: 272_001,
      input_cost_per_mil_tokens: 16,
      output_cost_per_mil_tokens: 60,
      input_cache_write_30m_cost_per_mil_tokens: 20,
    },
  ]);
  expect(syncBedrockProfiles([card], models, "2026-12-21").changed).toEqual([]);
  expect(collectEnrichmentTasks(baseModels, models, new Set(verified))).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ model: us, pricingProviders: [] }),
      expect.objectContaining({ model: global, pricingProviders: [] }),
    ]),
  );
});

test("refreshes verified rates and preserves prices when AWS pricing or scope is ambiguous", () => {
  const card = { ...parseBedrockCard(astraCard), source };
  const { catalog } = syncBedrockProfiles([card], baseModels, "2026-12-21");
  const updatedCard = {
    ...parseBedrockCard(astraCard.replace("$8.80", "$9.00")),
    source,
  };
  expect(
    syncBedrockProfiles([updatedCard], catalog, "2026-12-21").catalog[us]
      .input_cost_per_mil_tokens,
  ).toBe(9);

  const incomplete = {
    ...parseBedrockCard(astraCard.replace("$8.80", "Contact AWS")),
    source,
  };
  const review = syncBedrockProfiles([incomplete], catalog, "2026-12-21");
  expect(review.catalog).toEqual(catalog);
  expect(review.review[0]).toContain(us);
  const ambiguous = {
    ...parseBedrockCard(astraCard.replace(us, `${us} eu.openai.gpt-6.3-astra`)),
    source,
  };
  expect(
    syncBedrockProfiles([ambiguous], baseModels, "2026-12-21").catalog[us],
  ).toBeUndefined();
});

test("reports exact callable profiles, unknown bare routes, and regional EOL evidence", () => {
  const card = parseBedrockCard(`
    <p><b>Model lifecycle:</b> Active</p>
    <table>
      <tr><th>Output Modalities</th><th>APIs supported</th></tr>
      <tr><td><img alt="supported"> Text</td><td><img alt="supported"> Converse</td></tr>
    </table>
    <table>
      <tr><th>Endpoint</th><th>Model ID</th><th>In-Region endpoint URL</th>
          <th>Geo inference ID</th><th>Global inference ID</th></tr>
      <tr><td>bedrock-runtime</td><td>example.model</td><td>N/A</td>
          <td><code>us.example.model</code><br><code>in.example.model</code></td>
          <td>global.example.model</td></tr>
      <tr><td>bedrock-mantle</td><td>example.other</td><td>https://bedrock-mantle.example</td>
          <td>N/A</td><td>N/A</td></tr>
    </table>
  `);
  const lifecycle = parseBedrockLifecycle(`
    <table>
      <tr><th>Model provider</th><th>Model name</th><th>Model ID</th>
          <th>Regions</th><th>Legacy date</th><th>EOL date</th></tr>
      <tr><td rowspan="2">Example</td><td rowspan="2">Old</td><td rowspan="2">example.old</td>
          <td>eu-west-1</td><td>June 1, 2026</td><td>—</td></tr>
      <tr><td>us-east-1</td><td>June 2, 2026</td><td>November 1, 2026</td></tr>
    </table>
  `);
  const report = reconcileBedrock(
    [card],
    lifecycle,
    new Map([
      ["us.example.model", {}],
      ["us.example.old", {}],
    ]),
    "2026-12-01",
  );
  expect(report.missing).toEqual(["global.example.model", "in.example.model"]);
  expect(report.unsupported).toEqual([
    "example.model — Active",
    "example.other — Active",
  ]);
  expect(report.stale).toContain(
    "us.example.old — regional EOL 2026-11-01 (us-east-1); verify route scope",
  );
});

test("uses gateway provider retirement rules for catalog routes", () => {
  const lifecycle = parseBedrockLifecycle(`
    <table>
      <tr><th>Model provider</th><th>Model name</th><th>Model ID</th>
          <th>Regions</th><th>Legacy date</th><th>EOL date</th></tr>
      <tr><td>Example</td><td>Old</td><td>example.old</td>
          <td>us-east-1</td><td>June 2, 2026</td><td>November 1, 2026</td></tr>
    </table>
  `);
  const report = reconcileBedrock(
    [],
    lifecycle,
    new Map<string, Partial<ModelSpec>>([
      ["us.example.old", { available_providers: ["bedrock"], retired: true }],
      [
        "eu.example.old",
        {
          available_providers: ["bedrock"],
          providers: {
            bedrock: { retirement_date: "2026-11-01", retired: false },
          },
        },
      ],
      [
        "apac.example.old",
        {
          available_providers: ["bedrock"],
          providers: { bedrock: { retirement_date: "2026-12-01" } },
        },
      ],
    ]),
    "2026-12-01",
  );
  expect(report.stale.filter((line) => line.includes("regional EOL"))).toEqual([
    "eu.example.old — regional EOL 2026-11-01 (us-east-1); verify route scope",
    "us.example.old — regional EOL 2026-11-01 (us-east-1); verify route scope",
  ]);
});
