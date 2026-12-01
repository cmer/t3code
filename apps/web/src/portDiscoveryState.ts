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
 * Whether a server URL reaches the environment from this client. Any host does when the client
 * shares the environment's loopback; elsewhere only names the resolver maps onto the environment.
 */
function reachesServer(url: URL, options: { readonly anyHost: boolean }): boolean {
  return (
    (url.protocol === "http:" || url.protocol === "https:") &&
    (options.anyHost || isLocalServerHost(url.hostname))
  );
}

/**
 * The URL a server is opened at: the address it announces for itself, else the first project
 * `previewUrl` on its port, else `http://localhost:<port>`. Both are the user's own settings and a
 * thread's server already listens on that port, so neither is ever fetched to check it.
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
      if (!reachesServer(url, options)) continue;
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (!urlByPort.has(port)) urlByPort.set(port, url.href);
    } catch {}
  }
  if (urlByPort.size === 0 && !servers.some((server) => server.announcedUrl)) return servers;
  return servers.map((server) => {
    const url = announcedServerUrl(server, options) ?? urlByPort.get(server.port);
    return url ? { ...server, url } : server;
  });
}

export function announcedServerUrl(
  server: DiscoveredLocalServer,
  options: { readonly anyHost: boolean },
): string | null {
  if (!server.announcedUrl) return null;
  try {
    return reachesServer(new URL(server.announcedUrl), options) ? server.announcedUrl : null;
  } catch {
    return null;
  }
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
