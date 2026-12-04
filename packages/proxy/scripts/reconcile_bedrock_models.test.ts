import { expect, test } from "vitest";
import type { ModelSpec } from "../schema/models";
import {
  parseBedrockCard,
  parseBedrockLifecycle,
  reconcileBedrock,
} from "./reconcile_bedrock_models";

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
