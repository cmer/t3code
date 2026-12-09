import { IssueTrackerKind } from "@t3tools/contracts";

export const ITSAPLAN_KIND = IssueTrackerKind.make("itsaplan");
/** It's a Plan Cloud. A self-hosted instance is reached at its own site, saved with the key. */
export const ITSAPLAN_HOST = "itsaplan.cloud";

/** Linear's issue URLs share the path shape, and only Linear's tracker may claim them. */
const LINEAR_HOST = "linear.app";

/**
 * `<site>/<teamRef>/issue/<KEY>-<n>`, keeping the site as the workspace. Any host can serve It's a
 * Plan, so the path alone is recognized; a link resolves only when its site is the connected one.
 * The scope is the project's ref, `<teamRef>.<KEY>`, since keys repeat across teams.
 */
export function parseItsAPlanIssueUrl(url: URL) {
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const workspace = url.host.toLowerCase();
  if (url.hostname.toLowerCase() === LINEAR_HOST) return null;
  const [, team, resource, key, ...rest] = url.pathname.split("/");
  if (!team || resource !== "issue" || key === undefined || rest.some((part) => part !== ""))
    return null;
  const project = /^([A-Z][A-Z0-9]*)-[1-9][0-9]*$/.exec(key)?.[1];
  const teamRef = safeDecode(team);
  if (project === undefined || teamRef === null) return null;
  return { host: ITSAPLAN_HOST, workspace, scope: `${teamRef}.${project}`, key };
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}
