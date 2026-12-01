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

  const configured = [
    "ftp://localhost:3000",
    "not a URL",
    "http://app.lvh.me:3000/admin",
    "http://app.localhost:3000/",
    "http://localhost:3000",
  ];

  it("opens a server at the first configured URL on its port when this client shares its loopback", () => {
    const servers = [server(3000), server(5173)];
    expect(
      withConfiguredServerUrls(servers, configured, { anyHost: true }).map((entry) => entry.url),
    ).toEqual(["http://app.lvh.me:3000/admin", "http://localhost:5173"]);
  });

  it("keeps only names the resolver maps onto a remote environment", () => {
    expect(
      withConfiguredServerUrls([server(3000)], configured, { anyHost: false }).map(
        (entry) => entry.url,
      ),
    ).toEqual(["http://app.localhost:3000/"]);
  });

  it("opens a server at the address it announces before any configured URL", () => {
    const announced = (port: number, announcedUrl: string): DiscoveredLocalServer => ({
      ...server(port),
      announcedUrl,
    });
    const servers = [
      announced(3000, "http://app.lvh.me:3000/"),
      announced(3417, "http://alderwick.localhost:3417/"),
      server(5173),
    ];
    expect(
      withConfiguredServerUrls(servers, configured, { anyHost: true }).map((entry) => entry.url),
    ).toEqual([
      "http://app.lvh.me:3000/",
      "http://alderwick.localhost:3417/",
      "http://localhost:5173",
    ]);
    // A remote environment's client would resolve app.lvh.me itself, so the configured
    // app.localhost stands in for it.
    expect(
      withConfiguredServerUrls(servers, configured, { anyHost: false }).map((entry) => entry.url),
    ).toEqual([
      "http://app.localhost:3000/",
      "http://alderwick.localhost:3417/",
      "http://localhost:5173",
    ]);
  });

  it("returns the same list when no configured URL applies", () => {
    const servers = [server(3000)];
    expect(withConfiguredServerUrls(servers, undefined, { anyHost: true })).toBe(servers);
    expect(withConfiguredServerUrls(servers, ["http://localhost:4000"], { anyHost: true })).toEqual(
      servers,
    );
  });
});
