/**
 * It's a Plan's REST API, signed with the personal API key saved in Settings. The site saved
 * beside it is the web app; the API's own address is read from the page the site serves, since
 * an instance may put it on a subdomain or under a path. It's a Plan writes its refusals for
 * people, so they pass through.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { ITSAPLAN_HOST, ITSAPLAN_KIND } from "../shared/issueUrl.ts";

export const KIND = ITSAPLAN_KIND;
const REQUEST_TIMEOUT = "30 seconds";
/** The most issues one list or search request returns. */
export const MAX_ISSUES = 500;

const User = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  username: Schema.optional(Schema.NullOr(Schema.String)),
  image: Schema.optional(Schema.NullOr(Schema.String)),
  isAgent: Schema.optional(Schema.Boolean),
});
export type ItsAPlanUser = typeof User.Type;

const Me = Schema.Union([
  Schema.Struct({ authenticated: Schema.Literal(false) }),
  Schema.Struct({ authenticated: Schema.Literal(true), user: User }),
]);

const ProjectListItem = Schema.Struct({
  ref: Schema.String,
  name: Schema.String,
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
});

const Column = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  stateType: Schema.String,
  position: Schema.Number,
});
export type ItsAPlanColumn = typeof Column.Type;

const Label = Schema.Struct({ id: Schema.Number, name: Schema.String, color: Schema.String });
export type ItsAPlanLabel = typeof Label.Type;

const Member = Schema.Struct({
  userId: Schema.String,
  name: Schema.String,
  username: Schema.NullOr(Schema.String),
  image: Schema.NullOr(Schema.String),
  kind: Schema.String,
  canAssign: Schema.optional(Schema.Boolean),
});
export type ItsAPlanMember = typeof Member.Type;

const Template = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  description: Schema.String,
  titleTemplate: Schema.String,
  descriptionTemplate: Schema.String,
  assigneeUserId: Schema.NullOr(Schema.String),
  labelIds: Schema.Array(Schema.Number),
});
export type ItsAPlanTemplate = typeof Template.Type;

const Project = Schema.Struct({
  project: Schema.Struct({
    id: Schema.Number,
    ref: Schema.String,
    teamRef: Schema.String,
    key: Schema.String,
  }),
  columns: Schema.Array(Column),
  labels: Schema.Array(Label),
  assignees: Schema.Array(Member),
  issueTemplates: Schema.Array(Template),
  viewer: Schema.Struct({ role: Schema.String }),
  permissions: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Boolean)),
});
export type ItsAPlanProject = typeof Project.Type;

/** What a list, a search hit and a board issue all carry. */
const IssueRow = Schema.Struct({
  id: Schema.Number,
  sequenceNumber: Schema.Number,
  identifier: Schema.String,
  title: Schema.String,
  columnId: Schema.Number,
  assigneeUserId: Schema.NullOr(Schema.String),
  labelIds: Schema.Array(Schema.Number),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  createdByUserId: Schema.optional(Schema.NullOr(Schema.String)),
  completedAt: Schema.optional(Schema.NullOr(Schema.String)),
  statusSince: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
});
export type ItsAPlanIssueRow = typeof IssueRow.Type;

const DevelopmentLink = Schema.Struct({
  kind: Schema.String,
  repository: Schema.String,
  number: Schema.NullOr(Schema.Number),
  title: Schema.String,
  url: Schema.NullOr(Schema.String),
  state: Schema.Literals(["open", "merged", "closed"]),
  draft: Schema.Boolean,
});
export type ItsAPlanDevelopmentLink = typeof DevelopmentLink.Type;

const Issue = Schema.Struct({
  ...IssueRow.fields,
  projectId: Schema.Number,
  description: Schema.String,
  development: Schema.optional(Schema.Array(DevelopmentLink)),
});
export type ItsAPlanIssue = typeof Issue.Type;

const ActivitySide = Schema.Struct({
  value: Schema.NullOr(Schema.String),
  stateType: Schema.optional(Schema.NullOr(Schema.String)),
});

const FeedItem = Schema.Struct({
  id: Schema.Number,
  issueId: Schema.Number,
  kind: Schema.String,
  actorUserId: Schema.NullOr(Schema.String),
  actorName: Schema.NullOr(Schema.String),
  body: Schema.NullOr(Schema.String),
  action: Schema.NullOr(Schema.String),
  payload: Schema.Struct({
    from: Schema.optional(ActivitySide),
    to: Schema.optional(ActivitySide),
  }),
  createdAt: Schema.String,
  reactions: Schema.Array(
    Schema.Struct({
      emoji: Schema.String,
      users: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    }),
  ),
});
export type ItsAPlanFeedItem = typeof FeedItem.Type;

const FeedPage = Schema.Struct({
  items: Schema.Array(FeedItem),
  nextCursor: Schema.NullOr(Schema.Struct({ ts: Schema.String, id: Schema.Number })),
});

const ErrorBody = Schema.fromJsonString(
  Schema.Struct({ error: Schema.optional(Schema.NullOr(Schema.String)) }),
);
const decodeErrorBody = Schema.decodeUnknownOption(ErrorBody);

const RuntimeEnv = Schema.fromJsonString(Schema.Struct({ apiUrl: Schema.String }));
const decodeRuntimeEnv = Schema.decodeUnknownOption(RuntimeEnv);
/** The web app writes its API address into every page; `<` is escaped inside the JSON. */
const RUNTIME_ENV_SCRIPT = /window\.__ITSAPLAN_ENV__\s*=\s*(\{[^<]*\})/u;

/** Where the web app and its API live, and the key every request carries. */
export interface ItsAPlanInstance {
  readonly site: string;
  readonly api: string;
  readonly token: string;
}

export const fail = (
  operation: string,
  reason: IssueTrackerError["reason"],
  detail: string,
  extra: { readonly retryAt?: number | undefined; readonly cause?: unknown } = {},
) =>
  new IssueTrackerError({
    tracker: KIND,
    operation,
    reason,
    detail,
    ...(extra.retryAt === undefined ? {} : { retryAt: extra.retryAt }),
    ...(extra.cause === undefined ? {} : { cause: extra.cause }),
  });

const hasScheme = (value: string) => /^[a-z][a-z0-9+.-]*:\/\//iu.test(value);

/**
 * `acme` (a Cloud workspace), `plan.example.com`, or any page of the site, as the origin the web
 * app is served from. Plain http is kept only when typed out, for an instance on a private network.
 */
export function siteOrigin(site: string): string | null {
  const trimmed = site.trim();
  if (trimmed.length === 0) return null;
  const named = /^[a-z0-9-]+$/iu.test(trimmed) ? `${trimmed}.${ITSAPLAN_HOST}` : trimmed;
  const url = URL.parse(hasScheme(named) ? named : `https://${named}`);
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  return url.origin;
}

/** The API address the page names, refused when it would send the key over a weaker scheme. */
export function apiOrigin(html: string, site: string): string | null {
  const json = RUNTIME_ENV_SCRIPT.exec(html)?.[1];
  const env = json === undefined ? Option.none() : decodeRuntimeEnv(json);
  if (Option.isNone(env)) return null;
  const url = URL.parse(env.value.apiUrl.trim());
  if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) return null;
  if (url.protocol === "http:" && site.startsWith("https:")) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/u, "");
}

function retryAt(value: string | undefined, now: number): number | undefined {
  const seconds = /^\d+$/u.test(value?.trim() ?? "") ? Number(value) : Number.NaN;
  return Number.isSafeInteger(seconds) ? now + seconds * 1_000 : undefined;
}

type Query = Readonly<Record<string, string | number | undefined>>;

export interface ListIssuesQuery {
  readonly assigneeUserId?: string | undefined;
  readonly labelIds?: ReadonlyArray<number> | undefined;
  readonly includeArchived: boolean;
  readonly sort: "updated" | "created";
}

export interface FeedQuery {
  readonly filter: "comments" | "history";
  readonly limit: number;
  readonly cursor?: string | undefined;
}

export interface IssueWrite {
  readonly title?: string;
  readonly description?: string;
  readonly columnId?: number;
  readonly assigneeUserId?: string | null;
  readonly labelIds?: ReadonlyArray<number>;
}

export class ItsAPlanApi extends Context.Service<
  ItsAPlanApi,
  {
    /** The connected instance. Fails when It's a Plan is not connected. */
    readonly instance: Effect.Effect<ItsAPlanInstance, IssueTrackerError>;
    /** Takes the credential so it can vet a new one before it is stored. */
    readonly me: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<ItsAPlanUser, IssueTrackerError>;
    readonly projects: (
      credential?: IssueTrackerCredential,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly ref: string; readonly name: string }>,
      IssueTrackerError
    >;
    /** Columns, labels, assignable people, templates, and what the account may do in it. */
    readonly project: (ref: string) => Effect.Effect<ItsAPlanProject, IssueTrackerError>;
    /** The newest by the sort, at most `MAX_ISSUES`. */
    readonly listIssues: (
      ref: string,
      query: ListIssuesQuery,
    ) => Effect.Effect<ReadonlyArray<ItsAPlanIssueRow>, IssueTrackerError>;
    /** Best match first, archived issues included, at most `MAX_ISSUES`. */
    readonly searchIssues: (
      ref: string,
      text: string,
    ) => Effect.Effect<ReadonlyArray<ItsAPlanIssueRow>, IssueTrackerError>;
    /** Every active issue with its author and description. */
    readonly boardIssues: (
      ref: string,
    ) => Effect.Effect<ReadonlyArray<ItsAPlanIssueRow>, IssueTrackerError>;
    /** An issue moved to another project still resolves by its old number. */
    readonly getIssue: (
      ref: string,
      sequenceNumber: number,
    ) => Effect.Effect<ItsAPlanIssue, IssueTrackerError>;
    /** Newest first. The cursor is opaque. */
    readonly feed: (
      issueId: number,
      query: FeedQuery,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<ItsAPlanFeedItem>; readonly nextCursor: string | null },
      IssueTrackerError
    >;
    readonly createIssue: (
      ref: string,
      body: IssueWrite & { readonly title: string; readonly columnId: number },
    ) => Effect.Effect<{ readonly sequenceNumber: number }, IssueTrackerError>;
    readonly updateIssue: (
      issueId: number,
      body: IssueWrite,
    ) => Effect.Effect<void, IssueTrackerError>;
    readonly addComment: (issueId: number, body: string) => Effect.Effect<void, IssueTrackerError>;
    readonly setReaction: (input: {
      readonly commentId: number;
      readonly emoji: string;
      readonly reacted: boolean;
    }) => Effect.Effect<void, IssueTrackerError>;
  }
>()("@t3tools/issue-tracker-itsaplan/server/ItsAPlanApi") {}

export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const host = yield* IssueTrackerHost.IssueTrackerHost;
  /** Per site. Only a found address is kept, so a site that was down is asked again. */
  const apiBySite = new Map<string, string>();

  const unreachable = (operation: string, cause: unknown) =>
    fail(operation, "failed", "It's a Plan could not be reached.", { cause });

  const withDeadline = <A>(operation: string, effect: Effect.Effect<A, IssueTrackerError>) =>
    effect.pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        Cause.isTimeoutError(error) ? unreachable(operation, error) : error,
      ),
    );

  const discoverApi = Effect.fn("ItsAPlanApi.discoverApi")(function* (
    operation: string,
    site: string,
  ) {
    const known = apiBySite.get(site);
    if (known !== undefined) return known;
    const html = yield* withDeadline(
      operation,
      httpClient
        .execute(
          HttpClientRequest.get(`${site}/login`).pipe(
            HttpClientRequest.setHeader("accept", "text/html"),
          ),
        )
        .pipe(
          Effect.flatMap((response) => response.text),
          Effect.mapError((cause) => unreachable(operation, cause)),
        ),
    );
    const api = apiOrigin(html, site);
    if (api === null) {
      return yield* fail(
        operation,
        "unauthenticated",
        `No It's a Plan web app answered at ${site}. Enter the address you open It's a Plan at.`,
      );
    }
    apiBySite.set(site, api);
    return api;
  });

  const toInstance = Effect.fn("ItsAPlanApi.toInstance")(function* (
    operation: string,
    credential: IssueTrackerCredential,
  ) {
    const site = siteOrigin(credential.fields["site"] ?? "");
    if (site === null) {
      return yield* fail(
        operation,
        "unauthenticated",
        "Enter the It's a Plan site, such as acme.itsaplan.cloud or plan.example.com.",
      );
    }
    const api = yield* discoverApi(operation, site);
    return { site, api, token: credential.token } satisfies ItsAPlanInstance;
  });

  const storedInstance = (operation: string) =>
    host.credentials.get(KIND).pipe(
      Effect.flatMap(
        Effect.fromOption(() =>
          fail(operation, "unauthenticated", "It's a Plan is not connected on this server."),
        ),
      ),
      Effect.flatMap((credential) => toInstance(operation, credential)),
    );

  const refusal = Effect.fn("ItsAPlanApi.refusal")(function* (
    operation: string,
    response: HttpClientResponse.HttpClientResponse,
  ): Effect.fn.Return<never, IssueTrackerError> {
    const now = yield* Clock.currentTimeMillis;
    const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
    const said = Option.match(decodeErrorBody(body), {
      onNone: () => undefined,
      onSome: (error) => error.error?.trim() || undefined,
    });
    if (response.status === 429) {
      return yield* fail(operation, "rate-limited", "It's a Plan's rate limit was reached.", {
        retryAt: retryAt(response.headers["retry-after"], now),
      });
    }
    if (response.status === 401) {
      return yield* fail(operation, "unauthenticated", "It's a Plan rejected the API key.");
    }
    if (response.status === 404) {
      return yield* fail(
        operation,
        "not-found",
        said ?? "It's a Plan has nothing at that address.",
      );
    }
    return yield* fail(
      operation,
      "failed",
      said ??
        (response.status === 403
          ? "This It's a Plan account is not allowed to do that."
          : `It's a Plan returned HTTP ${response.status}.`),
    );
  });

  const send = Effect.fn("ItsAPlanApi.send")(function* <S extends Schema.Top>(
    operation: string,
    schema: S,
    request: {
      readonly method: "GET" | "POST" | "PATCH" | "DELETE";
      readonly path: string;
      readonly query?: Query;
      readonly body?: unknown;
      readonly credential?: IssueTrackerCredential | undefined;
    },
  ): Effect.fn.Return<S["Type"], IssueTrackerError, S["DecodingServices"]> {
    yield* Effect.annotateCurrentSpan({ "itsaplan.operation": operation });
    const instance =
      request.credential === undefined
        ? yield* storedInstance(operation)
        : yield* toInstance(operation, request.credential);
    const base = HttpClientRequest.make(request.method)(`${instance.api}${request.path}`, {
      urlParams: Object.entries(request.query ?? {}).flatMap(([key, value]) =>
        value === undefined ? [] : [[key, String(value)] as const],
      ),
    }).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeader("x-api-key", instance.token));
    // The deadline covers the body too: a server can send its headers and then stall.
    return yield* Effect.gen(function* () {
      const response = yield* httpClient
        .execute(
          request.body === undefined
            ? base
            : base.pipe(HttpClientRequest.bodyJsonUnsafe(request.body)),
        )
        .pipe(Effect.mapError((cause) => unreachable(operation, cause)));
      if (response.status < 200 || response.status >= 300) {
        return yield* refusal(operation, response);
      }
      if (response.status === 204) return undefined as S["Type"];
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.mapError((cause) =>
          fail(operation, "failed", "It's a Plan returned an unexpected body.", { cause }),
        ),
      );
    }).pipe(
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.mapError((error) =>
        Cause.isTimeoutError(error) ? unreachable(operation, error) : error,
      ),
    );
  });

  const projectPath = (ref: string) => `/projects/${encodeURIComponent(ref)}`;

  const me: ItsAPlanApi["Service"]["me"] = (credential) =>
    send("me", Me, { method: "GET", path: "/me", credential }).pipe(
      Effect.flatMap((answer) =>
        answer.authenticated
          ? Effect.succeed(answer.user)
          : Effect.fail(fail("me", "unauthenticated", "It's a Plan rejected the API key.")),
      ),
    );

  const projects: ItsAPlanApi["Service"]["projects"] = (credential) =>
    send("projects", Schema.Array(ProjectListItem), {
      method: "GET",
      path: "/projects",
      credential,
    }).pipe(Effect.map((list) => list.filter((project) => project.archivedAt == null)));

  const project: ItsAPlanApi["Service"]["project"] = (ref) =>
    send("project", Project, { method: "GET", path: projectPath(ref) });

  const listIssues: ItsAPlanApi["Service"]["listIssues"] = (ref, query) =>
    send("listIssues", Schema.Array(IssueRow), {
      method: "GET",
      path: `${projectPath(ref)}/issues`,
      query: {
        assigneeUserId: query.assigneeUserId,
        labelIds:
          query.labelIds === undefined || query.labelIds.length === 0
            ? undefined
            : query.labelIds.join(","),
        includeArchived: query.includeArchived ? "true" : undefined,
        sort: query.sort,
        dir: "desc",
        limit: MAX_ISSUES,
      },
    });

  const searchIssues: ItsAPlanApi["Service"]["searchIssues"] = (ref, text) =>
    send("searchIssues", Schema.Array(IssueRow), {
      method: "GET",
      path: `${projectPath(ref)}/issues/search`,
      query: { q: text, limit: MAX_ISSUES },
    });

  const boardIssues: ItsAPlanApi["Service"]["boardIssues"] = (ref) =>
    send("boardIssues", Schema.Struct({ issues: Schema.Array(IssueRow) }), {
      method: "GET",
      path: `${projectPath(ref)}/issues/board`,
    }).pipe(Effect.map((board) => board.issues));

  const getIssue: ItsAPlanApi["Service"]["getIssue"] = (ref, sequenceNumber) =>
    send("getIssue", Issue, {
      method: "GET",
      path: `${projectPath(ref)}/issues/${sequenceNumber}`,
    });

  const feed: ItsAPlanApi["Service"]["feed"] = (issueId, query) =>
    send("feed", FeedPage, {
      method: "GET",
      path: `/issues/${issueId}/feed`,
      query: { filter: query.filter, limit: query.limit, cursor: query.cursor },
    }).pipe(
      Effect.map((page) => ({
        items: page.items,
        nextCursor: page.nextCursor === null ? null : JSON.stringify(page.nextCursor),
      })),
    );

  const createIssue: ItsAPlanApi["Service"]["createIssue"] = (ref, body) =>
    send("createIssue", Schema.Struct({ sequenceNumber: Schema.Number }), {
      method: "POST",
      path: `${projectPath(ref)}/issues`,
      body,
    });

  const updateIssue: ItsAPlanApi["Service"]["updateIssue"] = (issueId, body) =>
    send("updateIssue", Schema.Unknown, {
      method: "PATCH",
      path: `/issues/${issueId}`,
      body,
    }).pipe(Effect.asVoid);

  const addComment: ItsAPlanApi["Service"]["addComment"] = (issueId, body) =>
    send("addComment", Schema.Unknown, {
      method: "POST",
      path: `/issues/${issueId}/comments`,
      body: { body },
    }).pipe(Effect.asVoid);

  const setReaction: ItsAPlanApi["Service"]["setReaction"] = (input) =>
    (input.reacted
      ? send("setReaction", Schema.Unknown, {
          method: "POST",
          path: `/comments/${input.commentId}/reactions`,
          body: { emoji: input.emoji },
        })
      : send("setReaction", Schema.Unknown, {
          method: "DELETE",
          path: `/comments/${input.commentId}/reactions/${encodeURIComponent(input.emoji)}`,
        })
    ).pipe(Effect.asVoid);

  return ItsAPlanApi.of({
    instance: storedInstance("instance"),
    me,
    projects,
    project,
    listIssues,
    searchIssues,
    boardIssues,
    getIssue,
    feed,
    createIssue,
    updateIssue,
    addComment,
    setReaction,
  });
});

export const layer = Layer.effect(ItsAPlanApi, make);
