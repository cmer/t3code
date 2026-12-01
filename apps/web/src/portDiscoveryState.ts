import {
  CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS,
  PREVIEW_URL_MAX_LENGTH,
  type DiscoveredLocalServer,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { isLocalServerHost, isLoopbackHost } from "@t3tools/shared/preview";

import { sharesEnvironmentLoopback } from "./browser/browserTargetResolver";
import { previewEnvironment } from "./state/preview";
import { useEnvironmentQuery } from "./state/query";

const EMPTY_PORTS: ReadonlyArray<DiscoveredLocalServer> = Object.freeze([]);

interface DiscoveredPortsState {
  readonly servers: ReadonlyArray<DiscoveredLocalServer>;
  readonly configuredUrlProbing: boolean;
}

export function boundConfiguredLocalServerUrls(
  urls: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  const bounded: string[] = [];
  const seen = new Set<string>();
  for (const raw of urls ?? []) {
    if (raw.length === 0 || raw.length > PREVIEW_URL_MAX_LENGTH || raw.trim().length !== raw.length)
      continue;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (!isLoopbackHost(url.hostname) || url.href.length > PREVIEW_URL_MAX_LENGTH) continue;
      const resourceUrl = new URL(url.href);
      resourceUrl.hash = "";
      if (seen.has(resourceUrl.href)) continue;
      seen.add(resourceUrl.href);
      bounded.push(url.href);
      if (bounded.length >= CONFIGURED_LOCAL_SERVER_URLS_MAX_ITEMS) break;
    } catch {}
  }
  return bounded;
}

function useDiscoveredPorts(
  environmentId: EnvironmentId | null,
  configuredUrls?: ReadonlyArray<string>,
): ReadonlyArray<DiscoveredLocalServer> {
  return useDiscoveredPortsState(environmentId, configuredUrls).servers;
}

export function useDiscoveredPortsState(
  environmentId: EnvironmentId | null,
  configuredUrls?: ReadonlyArray<string>,
): DiscoveredPortsState {
  const boundedConfiguredUrls = boundConfiguredLocalServerUrls(configuredUrls);
  const query = useEnvironmentQuery(
    environmentId === null
      ? null
      : previewEnvironment.discoveredServers({
          environmentId,
          input: boundedConfiguredUrls.length ? { configuredUrls: boundedConfiguredUrls } : {},
        }),
  );
  return {
    servers: query.data?.servers ?? EMPTY_PORTS,
    configuredUrlProbing: query.data?.configuredUrlProbing === true,
  };
}

/**
 * Gives each server the first configured URL on its port, so a project script's
 * `previewUrl` such as `http://app.lvh.me:3000` replaces `http://localhost:3000`.
 * The URL is the user's own setting and a server already listens on its port, so any host is
 * trusted when `anyHost`; otherwise only names the resolver maps onto the environment qualify.
 */
export function withConfiguredServerUrls(
  servers: ReadonlyArray<DiscoveredLocalServer>,
  configuredUrls: ReadonlyArray<string> | undefined,
  options: { readonly anyHost: boolean },
): ReadonlyArray<DiscoveredLocalServer> {
  const urlByPort = new Map<number, string>();
  for (const raw of configuredUrls ?? []) {
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (!options.anyHost && !isLocalServerHost(url.hostname)) continue;
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (!urlByPort.has(port)) urlByPort.set(port, url.href);
    } catch {}
  }
  if (urlByPort.size === 0) return servers;
  return servers.map((server) => {
    const url = urlByPort.get(server.port);
    return url ? { ...server, url } : server;
  });
}

export function useThreadDiscoveredPorts(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
  readonly configuredUrls?: ReadonlyArray<string> | undefined;
}): ReadonlyArray<DiscoveredLocalServer> {
  const ports = useDiscoveredPorts(input.environmentId);
  return input.threadId && input.environmentId
    ? withConfiguredServerUrls(
        ports.filter(
          (port) =>
            port.terminal?.threadId === input.threadId || port.agent?.threadId === input.threadId,
        ),
        input.configuredUrls,
        { anyHost: sharesEnvironmentLoopback(input.environmentId) },
      )
    : EMPTY_PORTS;
}
