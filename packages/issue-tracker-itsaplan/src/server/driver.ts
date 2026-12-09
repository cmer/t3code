import * as Effect from "effect/Effect";

import * as ItsAPlanApi from "./ItsAPlanApi.ts";
import * as ItsAPlanIssueTracker from "./ItsAPlanIssueTracker.ts";

/**
 * It's a Plan, hosted or self-hosted, over its own REST client. Needs the platform HttpClient,
 * and the server's `IssueTrackerHost` for the site and API key saved in Settings.
 */
export const make = ItsAPlanIssueTracker.make.pipe(
  Effect.provideServiceEffect(ItsAPlanApi.ItsAPlanApi, ItsAPlanApi.make),
);
