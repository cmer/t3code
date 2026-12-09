import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpClient, HttpClientResponse } from "effect/http";
import type {
  IssueTrackerCredential,
  StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@t3tools/source-control-core/server/IssueTrackerHost";

import { parseItsAPlanIssueUrl } from "../shared/issueUrl.ts";
import * as ItsAPlanApi from "./ItsAPlanApi.ts";
import * as ItsAPlanIssueTracker from "./ItsAPlanIssueTracker.ts";

const SITE = "https://plan.acme.test";
const API = "https://plan.acme.test/api";
const STORED: IssueTrackerCredential = { token: "key_stored", fields: { site: "plan.acme.test" } };

const LOGIN_PAGE = `<html><head><script>window.__ITSAPLAN_ENV__={"apiUrl":"${API}","privacyUrl":"","termsUrl":""}</script></head></html>`;

const JULIUS = { id: "u_julius", name: "Julius", username: "julius", image: "/avatars/j/raw" };
const THEO = { id: "u_theo", name: "Theo", username: "theo", image: null };

const member = (user: typeof JULIUS | typeof THEO) => ({
  userId: user.id,
  name: user.name,
  email: `${user.username}@acme.test`,
  username: user.username,
  image: user.image,
  kind: "member",
  canAssign: true,
});

const PROJECT = {
  project: { id: 7, ref: "acme.MKT", teamRef: "acme", key: "MKT", name: "Marketing" },
  columns: [
    { id: 3, name: "Done", stateType: "completed", position: 0 },
    { id: 1, name: "Todo", stateType: "unstarted", position: 0 },
    { id: 4, name: "Won't do", stateType: "canceled", position: 0 },
    { id: 2, name: "Doing", stateType: "started", position: 0 },
  ],
  labels: [
    { id: 10, name: "bug", color: "#ef4444" },
    { id: 11, name: "docs", color: "#3b82f6" },
  ],
  assignees: [member(JULIUS), member(THEO)],
  issueTemplates: [
    {
      id: 5,
      name: "Bug report",
      description: "Something broke",
      titleTemplate: "Bug: ",
      descriptionTemplate: "## Steps",
      assigneeUserId: THEO.id,
      labelIds: [10],
    },
  ],
  viewer: { role: "member" },
  permissions: { work_items: { read: true, create: true, edit: true, delete: false } },
};

const row = (number: number, extra: Record<string, unknown> = {}) => ({
  id: 100 + number,
  sequenceNumber: number,
  identifier: `MKT-${number}`,
  title: `Issue ${number}`,
  columnId: 1,
  assigneeUserId: THEO.id,
  labelIds: [10],
  createdAt: `2026-07-0${number}T10:00:00.000Z`,
  updatedAt: `2026-07-0${number}T12:00:00.000Z`,
  completedAt: null,
  ...extra,
});

const comment = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  issueId: 101,
  kind: "comment",
  replyToId: null,
  actorUserId: JULIUS.id,
  actorName: JULIUS.name,
  actorSource: null,
  body: `Comment ${id}`,
  action: null,
  payload: {},
  createdAt: "2026-07-03T10:00:00.000Z",
  editedAt: null,
  reactions: [],
  repositoryComment: null,
  ...extra,
});

interface Seen {
  readonly method: string;
  readonly origin: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly apiKey: string | undefined;
  readonly body: unknown;
}

/** Answers each request by `METHOD /path` below the API, the way an instance would. */
function fakePlan(
  answers: Record<string, (seen: Seen) => unknown>,
  stored: IssueTrackerCredential | null = STORED,
  page = LOGIN_PAGE,
) {
  const requests: Seen[] = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const url = new URL(request.url);
        for (const [key, value] of request.urlParams.params) {
          if (typeof value === "string") url.searchParams.append(key, value);
        }
        if (url.pathname === "/login") {
          return HttpClientResponse.fromWeb(request, new Response(page));
        }
        const body = request.body;
        const seen: Seen = {
          method: request.method,
          origin: url.origin,
          path: decodeURIComponent(url.pathname.replace(/^\/api/u, "")),
          query: url.searchParams,
          apiKey: request.headers["x-api-key"],
          body: body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(body.body)) : null,
        };
        requests.push(seen);
        const answer = answers[`${seen.method} ${seen.path}`];
        const answered = answer?.(seen);
        const response =
          answered instanceof Response
            ? answered
            : answer === undefined
              ? Response.json({ error: `No answer for ${seen.path}` }, { status: 400 })
              : answered === undefined
                ? new Response(null, { status: 204 })
                : Response.json(answered);
        return HttpClientResponse.fromWeb(request, response);
      }),
    ),
  );
  const host = Layer.succeed(
    IssueTrackerHost.IssueTrackerHost,
    IssueTrackerHost.IssueTrackerHost.of({
      credentials: { get: () => Effect.succeed(Option.fromNullishOr(stored)) },
    }),
  );
  const tracker = ItsAPlanIssueTracker.make.pipe(
    Effect.map(
      (api) =>
        api as StandaloneIssueTrackerApi &
          Required<
            Pick<
              StandaloneIssueTrackerApi,
              "create" | "comment" | "update" | "setState" | "setReaction" | "listTemplates"
            >
          >,
    ),
    Effect.provide(ItsAPlanApi.layer.pipe(Layer.provide(Layer.merge(http, host)))),
  );
  return { tracker, requests };
}

const target = { cwd: "/w/web", host: "itsaplan.cloud", scope: "acme.MKT" };
const listInput = {
  ...target,
  state: "open",
  involvement: "all",
  limit: 30,
  sort: "updated",
} as const;

const base = {
  "GET /me": () => ({ authenticated: true, user: { ...JULIUS, isAgent: false } }),
  "GET /projects/acme.MKT": () => PROJECT,
};

describe("ItsAPlanIssueTracker", () => {
  it.effect("finds the API from the site's page and vets the key before it is stored", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan(
        {
          ...base,
          "GET /projects": () => [
            { ref: "acme.MKT", key: "MKT", name: "Marketing", archivedAt: null },
            { ref: "acme.OLD", key: "OLD", name: "Old", archivedAt: "2026-01-01T00:00:00.000Z" },
          ],
        },
        null,
      );
      const api = yield* tracker;
      const probe = yield* api.probeCredential({
        token: "key_new",
        fields: { site: "https://plan.acme.test/acme/MKT" },
      });
      expect(probe).toEqual({
        account: "Julius",
        workspace: "plan.acme.test",
        scopes: [{ key: "acme.MKT", name: "Marketing" }],
      });
      expect(requests.map((seen) => [seen.origin, seen.apiKey])).toEqual([
        [SITE, "key_new"],
        [SITE, "key_new"],
      ]);
    }),
  );

  it.effect("refuses an API address that would send the key over plain http", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan(
        base,
        STORED,
        LOGIN_PAGE.replace(API, "http://plan.acme.test/api"),
      );
      const error = yield* (yield* tracker).getViewer(target).pipe(Effect.flip);
      expect(error.reason).toBe("unauthenticated");
      expect(requests).toEqual([]);
    }),
  );

  it.effect("lists open issues it narrows itself, newest first, a page at a time", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan({
        ...base,
        "GET /projects/acme.MKT/issues": () => [
          row(1),
          row(2, { columnId: 3 }),
          row(3, { columnId: 2 }),
          row(4, { labelIds: [11] }),
        ],
      });
      const api = yield* tracker;
      const first = yield* api.listIssues({
        ...listInput,
        involvement: "assigned",
        viewer: "julius",
        assignee: "theo",
        labels: ["BUG"],
        limit: 1,
      });
      expect(first.items.map((item) => item.key)).toEqual([]);
      const theirs = yield* api.listIssues({ ...listInput, labels: ["bug"], limit: 1 });
      expect(theirs.items.map((item) => [item.key, item.state.name])).toEqual([["MKT-3", "Doing"]]);
      expect(theirs.items[0]).toMatchObject({
        url: `${SITE}/acme/issue/MKT-3`,
        assignees: [{ login: "theo", name: "Theo" }],
        labels: [{ name: "bug", color: "#ef4444" }],
      });
      const next = yield* api.listIssues({
        ...listInput,
        labels: ["bug"],
        limit: 1,
        cursor: theirs.nextCursor ?? undefined,
      });
      expect(next.items.map((item) => item.key)).toEqual(["MKT-1"]);
      expect(next.nextCursor).toBeNull();
      const listed = requests.find((seen) => seen.path === "/projects/acme.MKT/issues");
      expect(Object.fromEntries(listed?.query ?? [])).toEqual({
        labelIds: "10",
        sort: "updated",
        dir: "desc",
        limit: "500",
      });
    }),
  );

  it.effect("finds the issues the viewer filed and the ones mentioning them on the board", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlan({
        ...base,
        "GET /projects/acme.MKT/issues/board": () => ({
          issues: [
            row(1, { createdByUserId: JULIUS.id, description: "" }),
            row(2, { createdByUserId: THEO.id, description: "Ask @julius first" }),
            row(3, { createdByUserId: THEO.id, description: "mail julius@acme.test" }),
          ],
        }),
      });
      const api = yield* tracker;
      const authored = yield* api.listIssues({
        ...listInput,
        involvement: "authored",
        viewer: "julius",
      });
      expect(authored.items.map((item) => [item.key, item.author?.login])).toEqual([
        ["MKT-1", "julius"],
      ]);
      const mentioned = yield* api.listIssues({
        ...listInput,
        involvement: "mentioned",
        viewer: "julius",
      });
      expect(mentioned.items.map((item) => item.key)).toEqual(["MKT-2"]);
    }),
  );

  it.effect("reads an issue with its comments, history, columns and pull requests", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan({
        ...base,
        "GET /projects/acme.MKT/issues/1": () => ({
          ...row(1),
          projectId: 7,
          description: "The body",
          createdByUserId: THEO.id,
          development: [
            {
              kind: "pull_request",
              repository: "acme/web",
              number: 9,
              title: "Fix it",
              url: "https://github.com/acme/web/pull/9",
              state: "open",
              draft: true,
            },
            {
              kind: "branch",
              repository: "acme/web",
              number: null,
              title: "fix",
              url: null,
              state: "open",
              draft: false,
            },
          ],
        }),
        "GET /issues/101/feed": (seen) =>
          seen.query.get("filter") === "comments"
            ? {
                items: [
                  comment(51, {
                    reactions: [
                      { emoji: "👍", users: [{ id: JULIUS.id, name: "Julius" }, THEO] },
                      { emoji: "🦄", users: [{ id: THEO.id, name: "Theo" }] },
                    ],
                  }),
                ],
                nextCursor: { ts: "2026-07-03T10:00:00.000Z", id: 51 },
              }
            : {
                items: [
                  comment(60, {
                    kind: "activity",
                    action: "status",
                    actorUserId: THEO.id,
                    body: null,
                    payload: {
                      from: { value: "Todo", stateType: "unstarted" },
                      to: { value: "Done", stateType: "completed" },
                    },
                  }),
                  comment(61, {
                    kind: "activity",
                    action: "assignee",
                    body: null,
                    payload: { from: { value: "Julius" }, to: { value: "Theo" } },
                  }),
                ],
                nextCursor: null,
              },
      });
      const detail = yield* (yield* tracker).getIssue({ ...target, key: "mkt-1" });
      expect(detail).toMatchObject({
        key: "MKT-1",
        body: "The body",
        author: { login: "theo" },
        viewer: "julius",
        viewerPermissions: { setState: true, comment: true, edit: true },
        states: [
          { category: "open", name: "Todo" },
          { category: "open", name: "Doing" },
          { category: "closed", name: "Done", closeReason: "completed" },
          { category: "closed", name: "Won't do", closeReason: "canceled" },
        ],
        comments: [
          {
            id: "51",
            author: { login: "julius", avatarUrl: `${API}/avatars/j/raw` },
            url: `${SITE}/acme/issue/MKT-1#comment-51`,
            reactions: [
              { content: "thumbs-up", count: 2, actors: ["Theo"], viewerHasReacted: true },
            ],
          },
        ],
        events: [
          { id: "60:status", kind: "closed", detail: "Done" },
          { id: "61:unassigned", kind: "unassigned", detail: "Julius" },
          { id: "61:assigned", kind: "assigned", detail: "Theo" },
        ],
        linkedPullRequests: [
          {
            repository: "acme/web",
            number: 9,
            state: "open",
            isDraft: true,
            closesIssue: false,
          },
        ],
      });
      expect(detail.reactions).toBeUndefined();
      expect(detail.linkedPullRequests).toHaveLength(1);
      expect(detail.commentsCursor).toBe(`101 {"ts":"2026-07-03T10:00:00.000Z","id":51}`);
      expect(requests.filter((seen) => seen.path === "/issues/101/feed")).toHaveLength(2);
    }),
  );

  it.effect("moves an issue to a column by name, and only within the bound project", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan({
        ...base,
        "GET /projects/acme.MKT/issues/1": () => ({ ...row(1), projectId: 7, description: "" }),
        "PATCH /issues/101": () => ({}),
      });
      const api = yield* tracker;
      yield* api.setState({ ...target, key: "MKT-1", state: "Done" });
      expect(requests.at(-1)).toMatchObject({ method: "PATCH", body: { columnId: 3 } });
      const missing = yield* api
        .setState({ ...target, key: "MKT-1", state: "Shipped" })
        .pipe(Effect.flip);
      expect(missing.detail).toContain('no "Shipped" column');
      const foreign = yield* api
        .setState({ ...target, key: "OPS-1", state: "Done" })
        .pipe(Effect.flip);
      expect(foreign.detail).toContain("does not belong to It's a Plan project MKT");
    }),
  );

  it.effect("files an issue in the first open column with label and assignee ids", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan({
        ...base,
        "POST /projects/acme.MKT/issues": () => ({ ...row(8), projectId: 7, description: "" }),
      });
      const created = yield* (yield* tracker).create({
        ...target,
        title: "New",
        body: "Body",
        labels: ["Docs"],
        assignees: ["Theo"],
      });
      expect(created).toEqual({
        key: "MKT-8",
        displayKey: "MKT-8",
        url: `${SITE}/acme/issue/MKT-8`,
      });
      expect(requests.at(-1)?.body).toEqual({
        title: "New",
        columnId: 1,
        description: "Body",
        labelIds: [11],
        assigneeUserId: THEO.id,
      });
    }),
  );

  it.effect("reacts only to a comment of the named issue", () =>
    Effect.gen(function* () {
      const { tracker, requests } = fakePlan({
        ...base,
        "GET /projects/acme.MKT/issues/1": () => ({ ...row(1), projectId: 7, description: "" }),
        "GET /issues/101/feed": () => ({ items: [comment(51)], nextCursor: null }),
        "DELETE /comments/51/reactions/🚀": () => undefined,
      });
      const api = yield* tracker;
      yield* api.setReaction({
        ...target,
        key: "MKT-1",
        subjectId: "51",
        content: "rocket",
        reacted: false,
      });
      expect(requests.at(-1)?.method).toBe("DELETE");
      const elsewhere = yield* api
        .setReaction({ ...target, key: "MKT-1", subjectId: "77", content: "eyes", reacted: true })
        .pipe(Effect.flip);
      expect(elsewhere.detail).toBe("The comment does not belong to the selected issue.");
      const onIssue = yield* api
        .setReaction({ ...target, key: "MKT-1", content: "eyes", reacted: true })
        .pipe(Effect.flip);
      expect(onIssue.detail).toBe("It's a Plan takes reactions on comments only.");
    }),
  );

  it.effect("offers the project's templates with label names and assignee handles", () =>
    Effect.gen(function* () {
      const { tracker } = fakePlan(base);
      const list = yield* (yield* tracker).listTemplates(target);
      expect(list.templates).toEqual([
        {
          key: "5",
          name: "Bug report",
          about: "Something broke",
          title: "Bug: ",
          body: "## Steps",
          labels: ["bug"],
          assignees: ["theo"],
        },
      ]);
    }),
  );
});

describe("parseItsAPlanIssueUrl", () => {
  it("keeps the site as the workspace and the project ref as the scope", () => {
    expect(parseItsAPlanIssueUrl(new URL("https://acme.itsaplan.cloud/acme/issue/MKT-42"))).toEqual(
      {
        host: "itsaplan.cloud",
        workspace: "acme.itsaplan.cloud",
        scope: "acme.MKT",
        key: "MKT-42",
      },
    );
    expect(
      parseItsAPlanIssueUrl(new URL("http://plan.local:3001/my%20team/issue/OPS-1#comment-3")),
    ).toMatchObject({ workspace: "plan.local:3001", scope: "my team.OPS" });
  });

  it("leaves Linear's lookalike links and other paths alone", () => {
    for (const url of [
      "https://linear.app/acme/issue/ENG-1",
      "https://acme.itsaplan.cloud/acme/MKT",
      "https://acme.itsaplan.cloud/acme/issue/mkt-1",
      "https://acme.itsaplan.cloud/acme/issue/MKT-1/extra",
      "ftp://acme.itsaplan.cloud/acme/issue/MKT-1",
    ]) {
      expect(parseItsAPlanIssueUrl(new URL(url))).toBeNull();
    }
  });
});
