import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { getDirectModelEndpointTypes } from "../schema";
import type { ModelSpec } from "../schema/models";

const AWS_GUIDE = "https://docs.aws.amazon.com/bedrock/latest/userguide/";
const PROFILE_PREFIX =
  /^(?:global|us|eu|apac|au|jp|in|ca|sa|us-gov(?:-west|-east)?)\./;
const MODEL_ID = /^[\w-]+\.[\w.:-]+$/;

const plainText = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/(?:\s|&nbsp;)+/g, " ")
    .trim();
const supported = (html: string) => /\balt=["']supported["']/i.test(html);
const column = (row: string[], index: number) => row[index] ?? "";

function tables(html: string) {
  return Array.from(
    html.matchAll(/<table\b[^>]*>([\s\S]*?)<\/table>/gi),
    ([, table]) =>
      Array.from(table.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi), ([, row]) =>
        Array.from(
          row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi),
          ([, cell]) => cell,
        ),
      ),
  );
}

export function parseBedrockCard(html: string) {
  const lifecycle = plainText(
    html.match(/<b>Model lifecycle:<\/b>([\s\S]*?)<\/p>/i)?.[1] ?? "",
  );
  const allTables = tables(html);
  const routes = allTables.find(([header]) =>
    header?.some((cell) => plainText(cell) === "Model ID"),
  );
  if (!routes || !lifecycle)
    throw new Error("Missing AWS model routes or lifecycle");
  const [header, ...rows] = routes;
  const headers = header.map(plainText);
  const modalities = allTables.find(([cells]) =>
    cells?.some((cell) => plainText(cell) === "Output Modalities"),
  );
  const modalHeaders = modalities?.[0].map(plainText) ?? [];
  const outputColumn = modalHeaders.indexOf("Output Modalities");
  const apiColumn = modalHeaders.indexOf("APIs supported");
  const textOutput = modalities?.slice(1).some((row) => {
    const cell = column(row, outputColumn);
    return plainText(cell) === "Text" && supported(cell);
  });
  const converseTable = allTables.find(([cells]) =>
    cells?.some((cell) => plainText(cell) === "Converse"),
  );
  const converse =
    apiColumn >= 0
      ? modalities?.slice(1).some((row) => {
          const cell = column(row, apiColumn);
          return plainText(cell) === "Converse" && supported(cell);
        })
      : converseTable &&
        supported(
          column(
            converseTable[1] ?? [],
            converseTable[0].findIndex(
              (cell) => plainText(cell) === "Converse",
            ),
          ),
        );

  const ids = new Set<string>();
  const runtimeChatIds = new Set<string>();
  const callableIds = new Set<string>();
  for (const row of rows) {
    const cell = (name: string) => column(row, headers.indexOf(name));
    const base = plainText(cell("Model ID"));
    if (MODEL_ID.test(base)) ids.add(base);
    const profiles = ["Geo inference ID", "Global inference ID"].flatMap(
      (name) =>
        (plainText(cell(name)).match(/[\w-]+(?:\.[\w:-]+)+/g) ?? []).filter(
          (id) => PROFILE_PREFIX.test(id),
        ),
    );
    const callable = [
      ...profiles,
      ...(MODEL_ID.test(base) &&
      plainText(cell("In-Region endpoint URL")).startsWith("https://")
        ? [base]
        : []),
    ];
    for (const id of profiles) ids.add(id);
    for (const id of callable) {
      callableIds.add(id);
      if (
        plainText(cell("Endpoint")) === "bedrock-runtime" &&
        textOutput &&
        converse
      ) {
        runtimeChatIds.add(id);
      }
    }
  }
  if (!ids.size) throw new Error("No AWS model IDs found");
  return { lifecycle, ids, callableIds, runtimeChatIds };
}

function dateOnly(value: string) {
  if (!/^(?:[A-Za-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})$/.test(value)) return;
  const date = new Date(`${value} UTC`);
  if (!Number.isNaN(date.valueOf())) return date.toISOString().slice(0, 10);
}

export function parseBedrockLifecycle(html: string) {
  const result = new Map<
    string,
    { regions: string; legacy?: string; eol?: string }[]
  >();
  for (const [header, ...rows] of tables(html)) {
    if (!header) continue;
    const headers = header.map(plainText);
    const idColumn = headers.indexOf("Model ID");
    const regionColumn = headers.indexOf("Regions");
    const eolColumn = headers.indexOf("EOL date");
    if (idColumn < 0 || regionColumn < 0 || eolColumn < 0) continue;
    let id = "";
    for (const row of rows) {
      // AWS uses rowspans for the first three cells of regional follow-up rows.
      const offset = headers.length - row.length;
      if (offset === 0) id = plainText(column(row, idColumn));
      if ((offset !== 0 && offset !== 3) || !MODEL_ID.test(id)) continue;
      const entries = result.get(id) ?? [];
      entries.push({
        regions: plainText(column(row, regionColumn - offset)),
        legacy: dateOnly(
          plainText(column(row, headers.indexOf("Legacy date") - offset)),
        ),
        eol: dateOnly(plainText(column(row, eolColumn - offset))),
      });
      result.set(id, entries);
    }
  }
  if (!result.size) throw new Error("No AWS legacy lifecycle rows found");
  return result;
}

type Catalog = Pick<
  ModelSpec,
  "available_providers" | "retired" | "deprecation_date" | "providers"
>;
type Card = ReturnType<typeof parseBedrockCard>;

export function reconcileBedrock(
  cards: Card[],
  lifecycle: ReturnType<typeof parseBedrockLifecycle>,
  catalog: ReadonlyMap<string, Catalog>,
  today: string,
) {
  const missing = new Set<string>();
  const unsupported = new Set<string>();
  const stale = new Set<string>();
  const documented = new Map<string, Set<string>>();
  const retired = (model: Catalog) => {
    const bedrock = model.providers?.bedrock;
    const date = bedrock?.retirement_date;
    const providerRetired =
      bedrock?.retired ??
      Boolean(
        date &&
          date <= today &&
          !Number.isNaN(Date.parse(date)) &&
          new Date(date).toISOString().slice(0, 10) === date,
      );
    return model.available_providers?.length
      ? providerRetired || !model.available_providers.includes("bedrock")
      : providerRetired || model.retired === true;
  };
  for (const card of cards) {
    for (const id of card.ids) {
      const statuses = documented.get(id) ?? new Set<string>();
      statuses.add(card.lifecycle);
      documented.set(id, statuses);
      const model = catalog.get(id);
      if (model && !retired(model)) continue;
      if (card.lifecycle === "Active" && card.runtimeChatIds.has(id))
        missing.add(id);
      else if (card.callableIds.has(id) || card.lifecycle === "Active") {
        unsupported.add(`${id} — ${card.lifecycle}`);
      }
    }
  }
  for (const [id, model] of catalog) {
    if (retired(model)) continue;
    const statuses = documented.get(id);
    const base = id.replace(PROFILE_PREFIX, "");
    const deprecation =
      model.providers?.bedrock?.deprecation_date ?? model.deprecation_date;
    const dates = lifecycle.get(base) ?? [];
    for (const { regions, legacy, eol } of dates) {
      if (eol && eol < today)
        stale.add(
          `${id} — regional EOL ${eol} (${regions}); verify route scope`,
        );
      else if (legacy && legacy <= today && !deprecation)
        stale.add(
          `${id} — AWS Legacy since ${legacy} (${regions}); no catalog deprecation date`,
        );
    }
    if (!statuses) {
      stale.add(
        `${id} — not documented in the current card index; verify, do not infer retirement`,
      );
    } else if ([...statuses].some((state) => /\bEOL\b/.test(state))) {
      stale.add(
        `${id} — card lifecycle: ${[...statuses].join("; ")}; verify route scope`,
      );
    } else if (
      !deprecation &&
      [...statuses].some((state) => /\bLegacy\b/.test(state))
    ) {
      stale.add(
        `${id} — card lifecycle: ${[...statuses].join("; ")}; no catalog deprecation date`,
      );
    }
  }
  return {
    missing: [...missing].sort(),
    unsupported: [...unsupported]
      .filter((line) => !missing.has(line.split(" — ")[0]))
      .sort(),
    stale: [...stale].sort(),
  };
}

async function fetchGuidePage(page: string) {
  const response = await fetch(new URL(page, AWS_GUIDE), {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw new Error(`AWS docs ${page}: HTTP ${response.status}`);
  return response.text();
}

async function main() {
  const [index, legacy] = await Promise.all([
    fetchGuidePage("model-cards.html"),
    fetchGuidePage("model-lifecycle-legacy.html"),
  ]);
  const links = Array.from(
    new Set(
      Array.from(
        index.matchAll(/\bhref=["'](?:\.\/)?(model-card-[\w-]+\.html)["']/gi),
        ([, link]) => link,
      ),
    ),
  );
  if (!links.length) throw new Error("No linked AWS model cards found");
  const cards: Card[] = [];
  for (let offset = 0; offset < links.length; offset += 10) {
    cards.push(
      ...(await Promise.all(
        links.slice(offset, offset + 10).map(async (link) => {
          try {
            return parseBedrockCard(await fetchGuidePage(link));
          } catch (error) {
            throw new Error(`AWS model card ${link}: ${String(error)}`);
          }
        }),
      )),
    );
  }
  const models: Record<string, Catalog> = JSON.parse(
    await readFile(
      new URL("../schema/model_list.json", import.meta.url),
      "utf8",
    ),
  );
  const catalog = new Map(
    Object.entries(models).filter(
      ([id, model]) =>
        model.available_providers?.includes("bedrock") ||
        model.providers?.bedrock ||
        getDirectModelEndpointTypes(id).includes("bedrock"),
    ),
  );
  const { missing, unsupported, stale } = reconcileBedrock(
    cards,
    parseBedrockLifecycle(legacy),
    catalog,
    new Date().toISOString().slice(0, 10),
  );
  console.log(
    `## AWS Bedrock catalog report\n\nRead ${cards.length} AWS model cards. No catalog changes. Published routes do not imply account access.\n`,
  );
  for (const [title, items] of [
    ["Missing but supported (active Runtime Converse text)", missing],
    ["Documented but unsupported or unknown", unsupported],
    ["Stale lifecycle or undocumented catalog IDs (review only)", stale],
  ] as const) {
    console.log(
      `### ${title} (${items.length})\n\n${items.map((item) => `- ${item}`).join("\n") || "None."}\n`,
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
