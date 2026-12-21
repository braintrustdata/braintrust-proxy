import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { getDirectModelEndpointTypes } from "../schema";
import type {
  StoredModelSpec as ModelSpec,
  PricingRate,
} from "../schema/models";

const AWS_GUIDE = "https://docs.aws.amazon.com/bedrock/latest/userguide/";
const PROFILE_PREFIX =
  /^(?:global|us|eu|apac|au|jp|in|ca|sa|us-gov(?:-west|-east)?)\./;
const MODEL_ID = /^[\w-]+\.[\w.:-]+$/;
const OPENAI_PROFILE = /^(us|global)\.openai\.(gpt-[\w.-]+)$/;
const CARD_PATH = /^model-card-[\w-]+\.html$/;
const MODEL_LIST = new URL("../schema/model_list.json", import.meta.url);

const plainText = (html: string) =>
  html
    .replace(/<[^>]*>/g, " ")
    .replace(/(?:\s|&nbsp;)+/g, " ")
    .trim();
const supported = (html: string) => /\balt=["']supported["']/i.test(html);
const column = (row: string[], index: number) => row[index] ?? "";
const supportsModality = (html: string, modality: string) =>
  supported(html) && plainText(html).replace(/ — Yes$/, "") === modality;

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

const rateColumns = {
  input_cost_per_mil_tokens: "Input",
  output_cost_per_mil_tokens: "Output",
  input_cache_read_cost_per_mil_tokens: "Input — cache read",
  input_cache_write_cost_per_mil_tokens: "Input — 30-minute cache write",
  input_cache_write_30m_cost_per_mil_tokens: "Input — 30-minute cache write",
} as const;

function parseCommercialRates(html: string, option: string) {
  const pricing = html.match(
    /<h2\b[^>]*>\s*Pricing\s*<\/h2>([\s\S]*?)(?=<h2\b|$)/i,
  )?.[1];
  if (
    !pricing ||
    !plainText(pricing).includes("All prices are in USD per 1 million tokens.")
  )
    return;
  const bands = Array.from(
    pricing.matchAll(/<h3\b[^>]*>([\s\S]*?)<\/h3>([\s\S]*?)(?=<h3\b|$)/gi),
  ).filter(([, title]) =>
    plainText(title).startsWith("Standard — Commercial Regions"),
  );
  if (bands.length !== 2) return;

  const short = bands.find(([, title]) =>
    /^Standard — Commercial Regions, short context \(\d+K input tokens or fewer\)$/.test(
      plainText(title),
    ),
  );
  const long = bands.find(([, title]) =>
    /^Standard — Commercial Regions, long context \(more than \d+K input tokens\)$/.test(
      plainText(title),
    ),
  );
  if (!short || !long) return;
  const boundary = (title: string) =>
    Number(plainText(title).match(/(\d+)K input tokens/)?.[1]) * 1000;
  const limit = boundary(short[1]);
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit !== boundary(long[1]))
    return;

  const readRates = (section: string) => {
    const [table, ...others] = tables(section);
    if (!table || others.length) return;
    const [header, ...rows] = table.map((row) => row.map(plainText));
    if (!header || new Set(header).size !== header.length) return;
    const options = rows.filter(
      (row) => row[header.indexOf("Inference option")] === option,
    );
    if (options.length !== 1) return;
    const rates: PricingRate = {};
    for (const [key, label] of Object.entries(rateColumns) as [
      keyof typeof rateColumns,
      string,
    ][]) {
      const value = options[0][header.indexOf(label)];
      if (!value || !/^\$\d+(?:\.\d+)?$/.test(value)) return;
      const rate = Number(value.slice(1));
      if (!Number.isFinite(rate)) return;
      rates[key] = rate;
    }
    return rates;
  };
  const shortRates = readRates(short[2]);
  const longRates = readRates(long[2]);
  if (!shortRates || !longRates) return;
  return {
    base: shortRates,
    standard: [
      { ...shortRates, max_input_tokens: limit },
      { ...longRates, min_input_tokens: limit + 1 },
    ],
  };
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
  const textOutput = modalities
    ?.slice(1)
    .some((row) => supportsModality(column(row, outputColumn), "Text"));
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
  const pricedProfiles = new Map<
    string,
    ReturnType<typeof parseCommercialRates>
  >();
  const runtimeApiSection = html.match(
    /<p>\s*<b>APIs supported on\s*<code\b[^>]*>bedrock-runtime<\/code>\s*<\/b>\s*<\/p>([\s\S]*?<\/table>)/i,
  )?.[1];
  const [runtimeApiHeader, runtimeApiSupport] =
    tables(runtimeApiSection ?? "")[0] ?? [];
  const chatCompletions =
    runtimeApiHeader &&
    runtimeApiSupport &&
    supported(
      column(
        runtimeApiSupport,
        runtimeApiHeader.map(plainText).indexOf("Chat Completions"),
      ),
    );
  const maxOutputTokens = Number(
    html
      .match(/<b>Max output tokens:<\/b>\s*([\d,]+)(?: tokens)?\s*<\/p>/i)?.[1]
      .replace(/,/g, ""),
  );
  const inputColumn = modalHeaders.indexOf("Input Modalities");
  const imageInput = Boolean(
    modalities
      ?.slice(1)
      .some((row) => supportsModality(column(row, inputColumn), "Image")),
  );
  for (const row of rows) {
    const cell = (name: string) => column(row, headers.indexOf(name));
    const base = plainText(cell("Model ID"));
    const runtime = plainText(cell("Endpoint")) === "bedrock-runtime";
    if (MODEL_ID.test(base)) ids.add(base);
    const profiles = ["Geo inference ID", "Global inference ID"].flatMap(
      (name) =>
        (plainText(cell(name)).match(/[\w-]+(?:\.[\w:-]+)+/g) ?? []).filter(
          (id) => PROFILE_PREFIX.test(id),
        ),
    );
    if (lifecycle === "Active" && runtime) {
      for (const id of profiles) {
        const scope = id.match(OPENAI_PROFILE)?.[1];
        if (!scope || id.slice(scope.length + 1) !== base) continue;
        const option = scope === "us" ? "Geo CRIS" : "Global CRIS";
        const profileColumn =
          scope === "us" ? "Geo inference ID" : "Global inference ID";
        const rates =
          textOutput && chatCompletions && plainText(cell(profileColumn)) === id
            ? parseCommercialRates(html, option)
            : undefined;
        pricedProfiles.set(id, pricedProfiles.has(id) ? undefined : rates);
      }
    }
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
      if (runtime && textOutput && converse) {
        runtimeChatIds.add(id);
      }
    }
  }
  if (!ids.size) throw new Error("No AWS model IDs found");
  return {
    lifecycle,
    ids,
    callableIds,
    runtimeChatIds,
    pricedProfiles,
    maxOutputTokens,
    imageInput,
  };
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

type SourcedCard = Card & { source: string };

function canRefreshStandardPricing(
  standard: NonNullable<
    NonNullable<ModelSpec["pricing"]>["bedrock"]
  >["standard"],
) {
  if (standard == null) return true;
  if (!Array.isArray(standard) || standard.length !== 2) return false;
  const [short, long] = standard;
  const allowed = new Set([
    ...Object.keys(rateColumns),
    "min_input_tokens",
    "max_input_tokens",
  ]);
  return (
    typeof short.max_input_tokens === "number" &&
    long.min_input_tokens === short.max_input_tokens + 1 &&
    short.min_input_tokens == null &&
    long.max_input_tokens == null &&
    standard.every((row) =>
      Object.keys(row).every((field) => allowed.has(field)),
    )
  );
}

export function syncBedrockProfiles(
  cards: SourcedCard[],
  models: Record<string, ModelSpec>,
  today: string,
) {
  const catalog = { ...models };
  const changed: string[] = [];
  const verified: string[] = [];
  const review: string[] = [];
  const candidates = new Map<string, SourcedCard[]>();
  for (const card of cards) {
    for (const id of card.pricedProfiles.keys()) {
      const sources = candidates.get(id) ?? [];
      sources.push(card);
      candidates.set(id, sources);
    }
  }

  for (const [id, sources] of candidates) {
    const [card] = sources;
    const rates = card.pricedProfiles.get(id);
    const existing = models[id];
    const canonical = models[id.match(OPENAI_PROFILE)![2]];
    const provider = existing?.providers?.bedrock;
    const retired =
      provider?.retired ??
      (provider?.retirement_date != null && provider.retirement_date <= today);
    if (existing?.retired || retired) continue;
    if (
      sources.length !== 1 ||
      !rates ||
      (existing
        ? existing.format !== "openai" ||
          existing.flavor !== "chat" ||
          existing.available_providers?.length !== 1 ||
          existing.available_providers[0] !== "bedrock" ||
          !canRefreshStandardPricing(existing.pricing?.bedrock?.standard)
        : !canonical?.displayName ||
          canonical.retired ||
          canonical.format !== "openai" ||
          canonical.flavor !== "chat" ||
          !Number.isSafeInteger(card.maxOutputTokens) ||
          card.maxOutputTokens <= 0)
    ) {
      review.push(
        `${id} — verify the profile or pricing manually (${sources.map(({ source }) => source).join(", ")})`,
      );
      continue;
    }
    const model: ModelSpec = existing ?? {
      format: "openai",
      flavor: "chat",
      multimodal: card.imageInput,
      displayName: canonical.displayName,
      reasoning: canonical.reasoning,
      max_output_tokens: card.maxOutputTokens,
      available_providers: ["bedrock"],
    };
    const updated: ModelSpec = {
      ...model,
      ...rates.base,
      pricing: {
        ...model.pricing,
        bedrock: { ...model.pricing?.bedrock, standard: rates.standard },
      },
    };
    verified.push(id);
    if (!isDeepStrictEqual(existing, updated)) {
      catalog[id] = updated;
      changed.push(`${id} — ${card.source}`);
    }
  }
  return { catalog, changed, verified, review };
}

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
  const { values } = parseArgs({
    options: {
      write: { type: "boolean" },
      "litellm-snapshot": { type: "string" },
      "verified-output": { type: "string" },
    },
  });
  const [index, legacy] = await Promise.all([
    fetchGuidePage("model-cards.html"),
    fetchGuidePage("model-lifecycle-legacy.html"),
  ]);
  const links = new Set(
    Array.from(
      index.matchAll(/\bhref=["'](?:\.\/)?(model-card-[\w-]+\.html)["']/gi),
      ([, link]) => link,
    ),
  );
  if (!links.size) throw new Error("No linked AWS model cards found");
  const snapshotPath = values["litellm-snapshot"];
  if (snapshotPath) {
    const snapshot: Record<
      string,
      { source?: string; litellm_provider?: string }
    > = JSON.parse(await readFile(snapshotPath, "utf8"));
    for (const { source, litellm_provider } of Object.values(snapshot)) {
      if (
        !litellm_provider?.startsWith("bedrock") ||
        !source?.startsWith(AWS_GUIDE)
      )
        continue;
      const page = source.slice(AWS_GUIDE.length);
      if (CARD_PATH.test(page)) links.add(page);
    }
  }
  const pages = [...links];
  const cards: SourcedCard[] = [];
  const failures: string[] = [];
  for (let offset = 0; offset < pages.length; offset += 10) {
    cards.push(
      ...(
        await Promise.all(
          pages.slice(offset, offset + 10).map(async (link) => {
            const source = new URL(link, AWS_GUIDE).href;
            try {
              return [
                { ...parseBedrockCard(await fetchGuidePage(link)), source },
              ];
            } catch (error) {
              failures.push(`${source} — ${String(error)}`);
              return [];
            }
          }),
        )
      ).flat(),
    );
  }
  if (!cards.length)
    throw new Error(`Could not read AWS model cards: ${failures.join("; ")}`);
  const models: Record<string, ModelSpec> = JSON.parse(
    await readFile(MODEL_LIST, "utf8"),
  );
  const catalog = new Map(
    Object.entries(models).filter(
      ([id, model]) =>
        model.available_providers?.includes("bedrock") ||
        model.providers?.bedrock ||
        getDirectModelEndpointTypes(id).includes("bedrock"),
    ),
  );
  const today = new Date().toISOString().slice(0, 10);
  const { missing, unsupported, stale } = reconcileBedrock(
    cards,
    parseBedrockLifecycle(legacy),
    catalog,
    today,
  );
  const sync = syncBedrockProfiles(cards, models, today);
  if (values.write && sync.changed.length) {
    const { canonicalizeLocalModelsContent } = await import("./sync_models");
    const { canonicalContent } = canonicalizeLocalModelsContent(
      JSON.stringify(sync.catalog),
    );
    await writeFile(MODEL_LIST, canonicalContent);
  }
  const verifiedOutput = values["verified-output"];
  if (values.write && verifiedOutput) {
    await writeFile(verifiedOutput, JSON.stringify(sync.verified) + "\n");
  }
  console.log(
    `## AWS Bedrock catalog report\n\nRead ${cards.length} AWS model cards. Published routes do not imply account access.\n`,
  );
  for (const [title, items] of [
    [
      values.write
        ? "Profiles priced from AWS"
        : "Proposed profile pricing changes",
      sync.changed,
    ],
    ["Profile pricing needs review", sync.review],
    ["Model cards that could not be read", failures.sort()],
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
