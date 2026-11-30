import { describe, expect, it } from "vitest";
import {
  canonicalizeLocalModelName,
  getEquivalentLocalModelNames,
  isSupportedTranslatedModelName,
  translateToBraintrust,
} from "./model_name_translation";

describe("translateToBraintrust", () => {
  it("strips only the Relace access prefix and preserves upstream IDs", () => {
    expect(
      translateToBraintrust("relace/deepseek-ai/DeepSeek-V4-Pro", "relace"),
    ).toBe("deepseek-ai/DeepSeek-V4-Pro");
    expect(translateToBraintrust("z-ai/glm-5.3", "relace")).toBe(
      "z-ai/glm-5.3",
    );
    expect(translateToBraintrust("relace/relace-search", "openrouter")).toBe(
      "relace/relace-search",
    );
  });

  it("strips fireworks_ai prefixes from Fireworks model ids", () => {
    expect(
      translateToBraintrust(
        "fireworks_ai/accounts/fireworks/models/llama4-maverick-instruct-basic",
        "fireworks_ai",
      ),
    ).toBe("accounts/fireworks/models/llama4-maverick-instruct-basic");
  });

  it("strips fireworks prefixes from Fireworks model ids", () => {
    expect(
      translateToBraintrust(
        "fireworks/accounts/fireworks/models/qwen3-next-80b-a3b-instruct",
        "fireworks",
      ),
    ).toBe("accounts/fireworks/models/qwen3-next-80b-a3b-instruct");
  });

  it("strips baseten prefixes from Baseten model ids", () => {
    expect(
      translateToBraintrust("baseten/deepseek-ai/DeepSeek-V3-0324", "baseten"),
    ).toBe("deepseek-ai/DeepSeek-V3-0324");
  });

  it("rejects the Fireworks provider root path", () => {
    expect(
      isSupportedTranslatedModelName(
        "accounts/fireworks/models/",
        "fireworks_ai",
      ),
    ).toBe(false);
  });

  it("rejects Fireworks pricing bucket entries", () => {
    expect(
      isSupportedTranslatedModelName("fireworks-ai-default", "fireworks_ai"),
    ).toBe(false);
  });

  it("rejects embedding bucket entries even without provider metadata", () => {
    expect(
      isSupportedTranslatedModelName("fireworks-ai-embedding-150m-to-350m"),
    ).toBe(false);
    expect(isSupportedTranslatedModelName("text-embedding-3-large")).toBe(
      false,
    );
  });

  it("rejects embedding-style model ids with embed segments", () => {
    expect(
      isSupportedTranslatedModelName(
        "fireworks_ai/nomic-ai/nomic-embed-text-v1",
      ),
    ).toBe(false);
  });

  it("accepts concrete Fireworks model ids", () => {
    expect(
      isSupportedTranslatedModelName(
        "accounts/fireworks/models/llama4-maverick-instruct-basic",
        "fireworks_ai",
      ),
    ).toBe(true);
  });

  it("accepts concrete Baseten model ids after prefix stripping", () => {
    expect(
      isSupportedTranslatedModelName("deepseek-ai/DeepSeek-V3-0324", "baseten"),
    ).toBe(true);
  });

  it("rejects model ids that cannot be emitted safely into generated source", () => {
    expect(
      isSupportedTranslatedModelName(`model\"; process.exit(1); //`, "baseten"),
    ).toBe(false);
    expect(isSupportedTranslatedModelName("model\nnext", "baseten")).toBe(
      false,
    );
  });

  it("canonicalizes legacy Fireworks local keys", () => {
    expect(
      canonicalizeLocalModelName(
        "fireworks_ai/accounts/fireworks/models/glm-4p5",
      ),
    ).toBe("accounts/fireworks/models/glm-4p5");
  });

  it("returns equivalent Fireworks local keys", () => {
    expect(
      getEquivalentLocalModelNames("accounts/fireworks/models/glm-4p5"),
    ).toEqual([
      "accounts/fireworks/models/glm-4p5",
      "fireworks_ai/accounts/fireworks/models/glm-4p5",
      "fireworks/accounts/fireworks/models/glm-4p5",
    ]);
  });
});
