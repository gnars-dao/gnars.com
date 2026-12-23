import { afterEach, describe, expect, it, vi } from "vitest";

import { pinningApiUrl, pinningUploadsUrl } from "./pinning";

describe("pinning service URLs", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("defaults both APIs to SkateHive's pinning service", () => {
    vi.stubEnv("PINATA_API_URL", "");
    vi.stubEnv("PINATA_UPLOADS_URL", "");
    expect(pinningApiUrl()).toBe("https://pin.skatehive.app");
    expect(pinningUploadsUrl()).toBe("https://pin.skatehive.app");
  });

  it("uses PINATA_API_URL for uploads when PINATA_UPLOADS_URL is unset", () => {
    vi.stubEnv("PINATA_API_URL", "https://pins.example/");
    vi.stubEnv("PINATA_UPLOADS_URL", "");
    expect(pinningApiUrl()).toBe("https://pins.example");
    expect(pinningUploadsUrl()).toBe("https://pins.example");
  });

  it("lets the two APIs live on separate hosts, as on Pinata", () => {
    vi.stubEnv("PINATA_API_URL", "https://api.pinata.cloud");
    vi.stubEnv("PINATA_UPLOADS_URL", "https://uploads.pinata.cloud");
    expect(pinningApiUrl()).toBe("https://api.pinata.cloud");
    expect(pinningUploadsUrl()).toBe("https://uploads.pinata.cloud");
  });
});
