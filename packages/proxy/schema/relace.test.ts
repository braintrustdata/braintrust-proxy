import { describe, expect, it } from "vitest";
import {
  AISecretTypes,
  APISecretSchema,
  EndpointProviderToBaseURL,
} from "./index";

describe("Relace Open Models", () => {
  it("accepts the built-in provider and its default secret", () => {
    expect(AISecretTypes.RELACE_API_KEY).toBe("relace");
    expect(EndpointProviderToBaseURL.relace).toBe(
      "https://models.relace.ai/v1",
    );
    expect(
      APISecretSchema.parse({
        type: AISecretTypes.RELACE_API_KEY,
        name: "RELACE_API_KEY",
        secret: "test-relace-key",
      }).type,
    ).toBe("relace");
  });
});
