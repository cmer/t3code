import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  PREVIEW_URL_MAX_LENGTH,
  type DiscoveredLocalServer,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { boundConfiguredLocalServerUrls, withConfiguredServerUrls } from "./portDiscoveryState";

describe("boundConfiguredLocalServerUrls", () => {
  it("keeps subscription payloads within the discovery RPC bounds", () => {
    const urls = Array.from(
      { length: CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS + 1 },
      (_, index) => `http://localhost:${3_000 + index}`,
    );
    urls.unshift(
      "https://example.com",
      "not a URL",
      `http://localhost/${"a".repeat(PREVIEW_URL_MAX_LENGTH)}`,
    );

    const bounded = boundConfiguredLocalServerUrls(urls);

    expect(bounded).toHaveLength(CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS);
    expect(bounded.every((url) => url.startsWith("http://localhost:"))).toBe(true);
  });

  it("does not let fragment-only variants crowd out another server", () => {
    const fragments = Array.from(
      { length: CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS },
      (_, index) => `http://localhost:3000/docs#section-${index}`,
    );

    expect(boundConfiguredLocalServerUrls([...fragments, "http://localhost:4000/app"])).toEqual([
      "http://localhost:3000/docs#section-0",
      "http://localhost:4000/app",
    ]);
  });
});

describe("withConfiguredServerUrls", () => {
  const server = (port: number): DiscoveredLocalServer => ({
    host: "localhost",
    port,
    url: `http://localhost:${port}`,
    processName: "ruby",
    pid: port,
    terminal: null,
  });

  it("opens a server at the first local configured URL on its port", () => {
    const servers = [server(3000), server(5173)];
    expect(
      withConfiguredServerUrls(servers, [
        "https://example.com:3000",
        "http://app.localhost:3000/admin",
        "http://localhost:3000",
        "not a URL",
      ]).map((entry) => entry.url),
    ).toEqual(["http://app.localhost:3000/admin", "http://localhost:5173"]);
  });

  it("returns the same list when no configured URL applies", () => {
    const servers = [server(3000)];
    expect(withConfiguredServerUrls(servers, undefined)).toBe(servers);
    expect(withConfiguredServerUrls(servers, ["http://localhost:4000"])).toEqual(servers);
  });
});
