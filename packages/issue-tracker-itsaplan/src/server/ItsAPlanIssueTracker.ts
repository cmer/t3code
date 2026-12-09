/**
 * It's a Plan as an issue tracker. A scope is a project's ref (`acme.MKT`), since keys repeat
 * across teams, and an issue key is its identifier (`MKT-42`). A state is a board column, closed
 * when its state type is completed or canceled. Listings are filtered here: the API narrows by
 * assignee and labels but not by state, and returns one window of at most `MAX_ISSUES`.
 */
import * as Effect from "effect/Effect";
import type {
  IssueActor,
  IssueCapabilities,
  IssueComment,
  IssueEvent,
  IssueLinkedPullRequest,
  IssueReaction,
  IssueReactionContent,
  IssueState,
  IssueTemplate,
  IssueViewerPermissions,
  StandaloneIssueTrackerDescriptor,
} from "@t3tools/contracts";
import type {
  IssueTrackerError,
  StandaloneIssueTrackerApi,
  TrackerIssueSummary,
} from "@t3tools/source-control-core/server/IssueTracker";

import { ITSAPLAN_HOST, parseItsAPlanIssueUrl } from "../shared/issueUrl.ts";
import * as ItsAPlanApi from "./ItsAPlanApi.ts";

const DESCRIPTOR: StandaloneIssueTrackerDescriptor = {
  tracker: ItsAPlanApi.KIND,
  displayName: "It's a Plan",
  host: ITSAPLAN_HOST,
  scopeNoun: "project",
  credential: {
    label: "Personal API key",
    // Keys are minted on the instance itself, under Account settings → API keys.
    helpUrl: null,
    fields: [{ key: "site", label: "Site", placeholder: "acme.itsaplan.cloud" }],
  },
};

/** Reactions are on comments only: It's a Plan has none on the issue itself. */
const CAPABILITIES: IssueCapabilities = {
  create: true,
  edit: true,
  comment: true,
  labels: true,
  assignees: true,
  reactions: true,
  templates: true,
  linkedPullRequests: true,
  events: true,
  search: true,
};

const NOTHING: IssueViewerPermissions = {
  setState: false,
  comment: false,
  edit: false,
  labels: false,
  assignees: false,
};

const COMMENTS_PAGE = 50;
const HISTORY_PAGE = 100;
/** Pages of comments read to prove a comment belongs to the issue a reaction names. */
const MAX_COMMENT_PAGES = 10;
const CLOSED_STATE_TYPES = ["completed", "canceled"];
const STATE_TYPE_ORDER = ["backlog", "unstarted", "started", "completed", "canceled"];

/** It's a Plan reacts with the emoji itself; GitHub's names are the contract's vocabulary. */
const EMOJI_BY_CONTENT: Record<IssueReactionContent, string> = {
  "thumbs-up": "👍",
  "thumbs-down": "👎",
  laugh: "😄",
  hooray: "🎉",
  confused: "😕",
  heart: "❤️",
  rocket: "🚀",
  eyes: "👀",
};
const CONTENT_BY_EMOJI = new Map<string, IssueReactionContent>([
  ...Object.entries(EMOJI_BY_CONTENT).map(
    ([content, emoji]) => [emoji, content as IssueReactionContent] as const,
  ),
  ["❤", "heart"],
]);

interface Setup {
  readonly site: string;
  readonly api: string;
  readonly project: ItsAPlanApi.ItsAPlanProject;
  readonly columns: ReadonlyMap<number, ItsAPlanApi.ItsAPlanColumn>;
  readonly labels: ReadonlyMap<number, ItsAPlanApi.ItsAPlanLabel>;
  readonly people: ReadonlyMap<string, ItsAPlanApi.ItsAPlanMember>;
}

const isClosedColumn = (column: ItsAPlanApi.ItsAPlanColumn | undefined) =>
  column !== undefined && CLOSED_STATE_TYPES.includes(column.stateType);

function toState(column: ItsAPlanApi.ItsAPlanColumn): IssueState {
  return isClosedColumn(column)
    ? { category: "closed", name: column.name, closeReason: column.stateType }
    : { category: "open", name: column.name };
}

function inWorkflowOrder(
  columns: ReadonlyArray<ItsAPlanApi.ItsAPlanColumn>,
): ReadonlyArray<ItsAPlanApi.ItsAPlanColumn> {
  const rank = (column: ItsAPlanApi.ItsAPlanColumn) => {
    const index = STATE_TYPE_ORDER.indexOf(column.stateType);
    return index === -1 ? STATE_TYPE_ORDER.length : index;
  };
  return columns.toSorted((a, b) => rank(a) - rank(b) || a.position - b.position);
}

/** An uploaded avatar is stored as a path on the API, which the web app prefixes itself. */
const avatarUrl = (image: string | null | undefined, api: string) =>
  !image ? null : image.startsWith("/") ? `${api}${image}` : image;

/**
 * The login is the member's handle, which mentions and pickers use; the user id that filters and
 * writes need stays inside this adapter.
 */
function toActor(member: ItsAPlanApi.ItsAPlanMember, api: string): IssueActor {
  return {
    ...(member.kind === "agent" ? { isBot: true } : {}),
    login: member.username?.trim() || member.userId,
    name: member.name,
    avatarUrl: avatarUrl(member.image, api),
  };
}

/** Someone who left the project keeps the name the record carries. */
function actorOf(
  setup: Setup,
  userId: string | null | undefined,
  name?: string | null,
): IssueActor | null {
  if (userId == null) return null;
  const member = setup.people.get(userId);
  if (member !== undefined) return toActor(member, setup.api);
  return { login: userId, name: name ?? null, avatarUrl: null };
}

function userLogin(user: ItsAPlanApi.ItsAPlanUser): string {
  return user.username?.trim() || user.id;
}

function sameName(member: ItsAPlanApi.ItsAPlanMember, named: string): boolean {
  const wanted = named.trim().toLowerCase();
  return (
    member.userId === named.trim() ||
    member.username?.toLowerCase() === wanted ||
    member.name.toLowerCase() === wanted
  );
}

function teamRefOf(ref: string): string {
  const dot = ref.indexOf(".");
  return dot === -1 ? "" : ref.slice(0, dot);
}

function projectKeyOf(ref: string): string {
  return ref.slice(ref.indexOf(".") + 1).toUpperCase();
}

function issueUrl(site: string, ref: string, identifier: string): string {
  return `${site}/${encodeURIComponent(teamRefOf(ref))}/issue/${identifier}`;
}

function toSummary(setup: Setup, row: ItsAPlanApi.ItsAPlanIssueRow): TrackerIssueSummary {
  const column = setup.columns.get(row.columnId);
  const closed = isClosedColumn(column);
  const assignee = actorOf(setup, row.assigneeUserId);
  return {
    key: row.identifier,
    displayKey: row.identifier,
    title: row.title,
    url: issueUrl(setup.site, setup.project.project.ref, row.identifier),
    author: actorOf(setup, row.createdByUserId),
    // A column deleted since the issue was read; the next read names the one it moved to.
    state: column === undefined ? { category: "open", name: "Unknown" } : toState(column),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    closedAt: closed ? (row.completedAt ?? row.statusSince ?? null) : null,
    assignees: assignee === null ? [] : [assignee],
    labels: row.labelIds.flatMap((id) => {
      const label = setup.labels.get(id);
      return label === undefined ? [] : [{ name: label.name, color: label.color }];
    }),
    commentCount: 0,
  };
}

function toReactions(
  reactions: ItsAPlanApi.ItsAPlanFeedItem["reactions"],
  viewerId: string | null,
): IssueReaction[] {
  return reactions.flatMap((reaction) => {
    const content = CONTENT_BY_EMOJI.get(reaction.emoji);
    if (content === undefined || reaction.users.length === 0) return [];
    const viewerHasReacted = reaction.users.some((user) => user.id === viewerId);
    return [
      {
        content,
        count: reaction.users.length,
        actors: reaction.users.filter((user) => user.id !== viewerId).map((user) => user.name),
        viewerHasReacted,
      },
    ];
  });
}

function toComment(
  setup: Setup,
  item: ItsAPlanApi.ItsAPlanFeedItem,
  url: string,
  viewerId: string | null,
): IssueComment {
  return {
    id: String(item.id),
    author: actorOf(setup, item.actorUserId, item.actorName),
    body: item.body ?? "",
    createdAt: item.createdAt,
    url: `${url}#comment-${item.id}`,
    reactions: toReactions(item.reactions, viewerId),
  };
}

function toEvents(setup: Setup, items: ReadonlyArray<ItsAPlanApi.ItsAPlanFeedItem>): IssueEvent[] {
  const events: IssueEvent[] = [];
  for (const item of items) {
    const from = item.payload.from;
    const to = item.payload.to;
    const add = (kind: IssueEvent["kind"], detail: string | null | undefined, suffix: string) =>
      events.push({
        id: `${item.id}:${suffix}`,
        kind,
        actor: actorOf(setup, item.actorUserId, item.actorName),
        createdAt: item.createdAt,
        detail: detail?.trim() || null,
      });
    switch (item.action) {
      case "status": {
        const wasClosed = CLOSED_STATE_TYPES.includes(from?.stateType ?? "");
        const isClosed = CLOSED_STATE_TYPES.includes(to?.stateType ?? "");
        add(
          isClosed && !wasClosed ? "closed" : wasClosed && !isClosed ? "reopened" : "state-changed",
          to?.value,
          "status",
        );
        break;
      }
      case "label_add":
        add("labeled", to?.value, "label");
        break;
      case "label_remove":
        add("unlabeled", from?.value, "label");
        break;
      case "assignee":
        if (from?.value) add("unassigned", from.value, "unassigned");
        if (to?.value) add("assigned", to.value, "assigned");
        break;
      case "title":
        add("renamed", to?.value, "title");
        break;
    }
  }
  return events;
}

function toLinkedPullRequests(
  links: ReadonlyArray<ItsAPlanApi.ItsAPlanDevelopmentLink>,
): IssueLinkedPullRequest[] {
  return links.flatMap((link) =>
    link.kind === "pull_request" && link.number !== null && link.number > 0 && link.url !== null
      ? [
          {
            repository: link.repository,
            number: link.number,
            title: link.title.trim() || link.url,
            url: link.url,
            state: link.state,
            isDraft: link.draft,
            closesIssue: false,
          },
        ]
      : [],
  );
}

function permissionsOf(project: ItsAPlanApi.ItsAPlanProject): IssueViewerPermissions {
  if (project.viewer.role === "owner") {
    return { setState: true, comment: true, edit: true, labels: true, assignees: true };
  }
  const edit = project.permissions["work_items"]?.["edit"] === true;
  return edit
    ? { setState: true, comment: true, edit: true, labels: true, assignees: true }
    : NOTHING;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** `@handle` in the text, not inside a longer handle or an email address. */
function mentions(text: string | undefined, handle: string): boolean {
  if (!text || !handle) return false;
  return new RegExp(`(?:^|[^\\w@.])@${escapeRegExp(handle)}(?![\\w-])`, "iu").test(text);
}

function parseKey(key: string): { readonly project: string; readonly number: number } | null {
  const match = /^([A-Z][A-Z0-9]*)-([1-9]\d*)$/u.exec(key.trim().toUpperCase());
  return match === null ? null : { project: match[1]!, number: Number(match[2]) };
}

export const make: Effect.Effect<StandaloneIssueTrackerApi, never, ItsAPlanApi.ItsAPlanApi> =
  Effect.gen(function* () {
    const plan = yield* ItsAPlanApi.ItsAPlanApi;

    const notFound = (operation: string) =>
      ItsAPlanApi.fail(
        operation,
        "not-found",
        "It's a Plan has no issue by that key, or this account cannot see it.",
      );

    const setupOf = Effect.fn("ItsAPlanIssueTracker.setupOf")(function* (ref: string) {
      const [instance, project] = yield* Effect.all([plan.instance, plan.project(ref)], {
        concurrency: 2,
      });
      return {
        site: instance.site,
        api: instance.api,
        project,
        columns: new Map(project.columns.map((column) => [column.id, column])),
        labels: new Map(project.labels.map((label) => [label.id, label])),
        people: new Map(project.assignees.map((member) => [member.userId, member])),
      } satisfies Setup;
    });

    /** The project an identifier lives in: the scope's team, with the identifier's own key. */
    const locate = (operation: string, input: { readonly scope: string; readonly key: string }) => {
      const parsed = parseKey(input.key);
      const team = teamRefOf(input.scope.trim());
      return parsed === null || team === ""
        ? Effect.fail(notFound(operation))
        : Effect.succeed({ ref: `${team}.${parsed.project}`, ...parsed });
    };

    /** The issue a write names, refused unless it is one of the bound project's. */
    const requireProjectIssue = Effect.fn("ItsAPlanIssueTracker.requireProjectIssue")(function* (
      operation: string,
      input: { readonly scope: string; readonly key: string },
    ) {
      const located = yield* locate(operation, input);
      const project = projectKeyOf(input.scope.trim());
      const foreign = (identifier: string) =>
        ItsAPlanApi.fail(
          operation,
          "failed",
          `${identifier} does not belong to It's a Plan project ${project}.`,
        );
      if (located.project !== project) return yield* foreign(input.key.trim().toUpperCase());
      const issue = yield* plan.getIssue(located.ref, located.number);
      // An old number of an issue moved away still resolves, under its new identifier.
      if (parseKey(issue.identifier)?.project !== project) return yield* foreign(issue.identifier);
      return { ref: input.scope.trim(), issue };
    });

    const labelIds = (operation: string, setup: Setup, names: ReadonlyArray<string>) =>
      Effect.forEach(names, (name) => {
        const match = setup.project.labels.find(
          (label) => label.name.toLowerCase() === name.trim().toLowerCase(),
        );
        return match === undefined
          ? Effect.fail(
              ItsAPlanApi.fail(operation, "failed", `This project has no label named "${name}".`),
            )
          : Effect.succeed(match.id);
      });

    /** One assignee at most: an It's a Plan issue has a single assignee. */
    const assigneeId = (
      operation: string,
      setup: Setup,
      assignees: ReadonlyArray<string>,
    ): Effect.Effect<string | null, IssueTrackerError> => {
      const [first, ...rest] = assignees;
      if (first === undefined) return Effect.succeed(null);
      if (rest.length > 0) {
        return Effect.fail(
          ItsAPlanApi.fail(operation, "failed", "An It's a Plan issue has one assignee at most."),
        );
      }
      const member = setup.project.assignees.find(
        (candidate) =>
          candidate.kind === "member" &&
          candidate.canAssign !== false &&
          sameName(candidate, first),
      );
      return member === undefined
        ? Effect.fail(
            ItsAPlanApi.fail(
              operation,
              "failed",
              `"${first}" cannot be assigned issues in this project.`,
            ),
          )
        : Effect.succeed(member.userId);
    };

    const viewerId = plan.me().pipe(
      Effect.map((user) => user.id),
      Effect.orElseSucceed(() => null),
    );

    const api: StandaloneIssueTrackerApi = {
      kind: ItsAPlanApi.KIND,
      capabilities: CAPABILITIES,
      standalone: DESCRIPTOR,
      parseIssueUrl: parseItsAPlanIssueUrl,

      probeCredential: (credential) =>
        Effect.all([plan.me(credential), plan.projects(credential)], { concurrency: 2 }).pipe(
          Effect.map(([me, projects]) => ({
            account: me.name.trim() || userLogin(me),
            workspace: URL.parse(
              ItsAPlanApi.siteOrigin(credential.fields["site"] ?? "") ?? "",
            )?.host.toLowerCase(),
            scopes: projects.flatMap((project) =>
              project.ref.trim() && project.name.trim()
                ? [{ key: project.ref, name: project.name }]
                : [],
            ),
          })),
        ),

      getViewer: () => plan.me().pipe(Effect.map(userLogin)),

      listIssues: Effect.fn("ItsAPlanIssueTracker.listIssues")(function* (input) {
        const ref = input.scope.trim();
        const text = input.query?.trim() || undefined;
        const [setup, me] = yield* Effect.all(
          [setupOf(ref), input.involvement === "all" ? Effect.succeed(null) : plan.me()],
          { concurrency: 2 },
        );
        const empty = { items: [], nextCursor: null };
        const labels = (input.labels ?? []).map(
          (name) =>
            setup.project.labels.find(
              (label) => label.name.toLowerCase() === name.trim().toLowerCase(),
            )?.id,
        );
        if (labels.some((id) => id === undefined)) return empty;
        const labelSet = labels.filter((id) => id !== undefined);
        const named =
          input.assignee === undefined
            ? undefined
            : setup.project.assignees.find((member) => sameName(member, input.assignee!))?.userId;
        if (input.assignee !== undefined && named === undefined) return empty;
        const assignedToMe = input.involvement === "assigned" ? me?.id : undefined;
        if (named !== undefined && assignedToMe !== undefined && named !== assignedToMe)
          return empty;
        const assignee = named ?? assignedToMe;

        // Authorship and mentions are on the board's issues only, which are the active ones.
        const rows =
          text !== undefined
            ? yield* plan.searchIssues(ref, text)
            : input.involvement === "authored" || input.involvement === "mentioned"
              ? yield* plan.boardIssues(ref)
              : yield* plan.listIssues(ref, {
                  assigneeUserId: assignee,
                  labelIds: labelSet,
                  includeArchived: input.state !== "open",
                  sort: input.sort,
                });
        const handle = me === null ? "" : (me.username?.trim() ?? "");
        const kept = rows.filter((row) => {
          const closed = isClosedColumn(setup.columns.get(row.columnId));
          if (input.state === "open" && closed) return false;
          if (input.state === "closed" && !closed) return false;
          if (assignee !== undefined && row.assigneeUserId !== assignee) return false;
          if (!labelSet.every((id) => row.labelIds.includes(id))) return false;
          if (input.involvement === "authored" && row.createdByUserId !== me?.id) return false;
          // Only the description is searched: comments would mean a read per issue.
          if (input.involvement === "mentioned" && !mentions(row.description, handle)) return false;
          return true;
        });
        // A text search keeps its best match first.
        const field = input.sort === "created" ? "createdAt" : "updatedAt";
        const ordered =
          text === undefined ? kept.toSorted((a, b) => b[field].localeCompare(a[field])) : kept;
        const offset = /^\d+$/u.test(input.cursor ?? "") ? Number(input.cursor) : 0;
        const end = offset + input.limit;
        return {
          items: ordered.slice(offset, end).map((row) => toSummary(setup, row)),
          nextCursor: end < ordered.length ? String(end) : null,
        };
      }),

      getIssue: Effect.fn("ItsAPlanIssueTracker.getIssue")(function* (input) {
        const located = yield* locate("getIssue", input);
        const [found, issue, me] = yield* Effect.all(
          [
            setupOf(located.ref),
            plan.getIssue(located.ref, located.number),
            plan.me().pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 3 },
        );
        // An old number of a moved issue resolves to it in the project it is in now.
        const setup =
          issue.projectId === found.project.project.id
            ? found
            : yield* setupOf(
                `${teamRefOf(located.ref)}.${parseKey(issue.identifier)?.project ?? ""}`,
              );
        const [comments, history] = yield* Effect.all(
          [
            plan.feed(issue.id, { filter: "comments", limit: COMMENTS_PAGE }),
            plan.feed(issue.id, { filter: "history", limit: HISTORY_PAGE }),
          ],
          { concurrency: 2 },
        );
        const summary = toSummary(setup, issue);
        const viewer = me?.id ?? null;
        const read = comments.items.filter((item) => item.kind === "comment");
        return {
          ...summary,
          commentCount: read.length,
          body: issue.description,
          viewer: me === null ? null : userLogin(me),
          viewerPermissions: permissionsOf(setup.project),
          states: inWorkflowOrder(setup.project.columns).map(toState),
          comments: read.map((item) => toComment(setup, item, summary.url, viewer)),
          commentsCursor:
            comments.nextCursor === null ? null : `${issue.id} ${comments.nextCursor}`,
          events: toEvents(setup, history.items),
          linkedPullRequests: toLinkedPullRequests(issue.development ?? []),
        };
      }),

      getComments: Effect.fn("ItsAPlanIssueTracker.getComments")(function* (input) {
        const located = yield* locate("getComments", input);
        // The cursor carries the issue's id beside the feed's own, so a page needs no lookup.
        const split = input.cursor.indexOf(" ");
        const issueId = Number(input.cursor.slice(0, split));
        if (split === -1 || !Number.isSafeInteger(issueId)) return yield* notFound("getComments");
        const [setup, page, viewer] = yield* Effect.all(
          [
            setupOf(located.ref),
            plan.feed(issueId, {
              filter: "comments",
              limit: COMMENTS_PAGE,
              cursor: input.cursor.slice(split + 1),
            }),
            viewerId,
          ],
          { concurrency: 3 },
        );
        const url = issueUrl(setup.site, located.ref, input.key.trim().toUpperCase());
        return {
          comments: page.items
            .filter((item) => item.kind === "comment")
            .map((item) => toComment(setup, item, url, viewer)),
          nextCursor: page.nextCursor === null ? null : `${issueId} ${page.nextCursor}`,
        };
      }),

      create: Effect.fn("ItsAPlanIssueTracker.create")(function* (input) {
        const setup = yield* setupOf(input.scope.trim());
        const column = inWorkflowOrder(setup.project.columns).find(
          (candidate) => !isClosedColumn(candidate),
        );
        if (column === undefined) {
          return yield* ItsAPlanApi.fail(
            "create",
            "failed",
            "This It's a Plan project has no open column to file an issue in.",
          );
        }
        const [labels, assignee] = yield* Effect.all([
          labelIds("create", setup, input.labels),
          assigneeId("create", setup, input.assignees),
        ]);
        const created = yield* plan.createIssue(setup.project.project.ref, {
          title: input.title,
          columnId: column.id,
          ...(input.body.trim().length === 0 ? {} : { description: input.body }),
          ...(labels.length === 0 ? {} : { labelIds: labels }),
          ...(assignee === null ? {} : { assigneeUserId: assignee }),
        });
        const key = `${setup.project.project.key}-${created.sequenceNumber}`;
        return {
          key,
          displayKey: key,
          url: issueUrl(setup.site, setup.project.project.ref, key),
        };
      }),

      comment: Effect.fn("ItsAPlanIssueTracker.comment")(function* (input) {
        const { issue } = yield* requireProjectIssue("comment", input);
        yield* plan.addComment(issue.id, input.body);
      }),

      update: Effect.fn("ItsAPlanIssueTracker.update")(function* (input) {
        const { ref, issue } = yield* requireProjectIssue("update", input);
        const setup =
          input.labels !== undefined || input.assignees !== undefined ? yield* setupOf(ref) : null;
        yield* plan.updateIssue(issue.id, {
          ...(input.title === undefined ? {} : { title: input.title }),
          ...(input.body === undefined ? {} : { description: input.body }),
          ...(setup === null || input.labels === undefined
            ? {}
            : { labelIds: yield* labelIds("update", setup, input.labels) }),
          ...(setup === null || input.assignees === undefined
            ? {}
            : { assigneeUserId: yield* assigneeId("update", setup, input.assignees) }),
        });
      }),

      setState: Effect.fn("ItsAPlanIssueTracker.setState")(function* (input) {
        const { ref, issue } = yield* requireProjectIssue("setState", input);
        const setup = yield* setupOf(ref);
        const wanted = inWorkflowOrder(setup.project.columns).find(
          (column) => column.name === input.state,
        );
        if (wanted === undefined) {
          return yield* ItsAPlanApi.fail(
            "setState",
            "failed",
            `This project's board has no "${input.state}" column.`,
          );
        }
        if (issue.columnId === wanted.id) return;
        yield* plan.updateIssue(issue.id, { columnId: wanted.id });
      }),

      setReaction: Effect.fn("ItsAPlanIssueTracker.setReaction")(function* (input) {
        const commentId = Number(input.subjectId);
        if (input.subjectId === undefined || !Number.isSafeInteger(commentId)) {
          return yield* ItsAPlanApi.fail(
            "setReaction",
            "failed",
            "It's a Plan takes reactions on comments only.",
          );
        }
        const { issue } = yield* requireProjectIssue("setReaction", input);
        // Comment ids are global: prove the comment belongs to this issue before writing.
        let cursor: string | undefined;
        let found = false;
        for (let page = 0; page < MAX_COMMENT_PAGES && !found; page += 1) {
          const read = yield* plan.feed(issue.id, { filter: "comments", limit: 100, cursor });
          found = read.items.some((item) => item.id === commentId && item.kind === "comment");
          if (read.nextCursor === null) break;
          cursor = read.nextCursor;
        }
        if (!found) {
          return yield* ItsAPlanApi.fail(
            "setReaction",
            "failed",
            "The comment does not belong to the selected issue.",
          );
        }
        yield* plan.setReaction({
          commentId,
          emoji: EMOJI_BY_CONTENT[input.content],
          reacted: input.reacted,
        });
      }),

      listTemplates: (input) =>
        setupOf(input.scope.trim()).pipe(
          Effect.map((setup) => ({
            templates: setup.project.issueTemplates.flatMap((template): IssueTemplate[] =>
              template.name.trim()
                ? [
                    {
                      key: String(template.id),
                      name: template.name,
                      about: template.description,
                      title: template.titleTemplate,
                      body: template.descriptionTemplate,
                      labels: template.labelIds.flatMap((id) => {
                        const label = setup.labels.get(id);
                        return label === undefined ? [] : [label.name];
                      }),
                      assignees: [actorOf(setup, template.assigneeUserId)?.login].filter(
                        (login) => login !== undefined,
                      ),
                    },
                  ]
                : [],
            ),
            blankIssuesEnabled: true,
          })),
        ),

      listCandidates: (input) =>
        setupOf(input.scope.trim()).pipe(
          Effect.map((setup) => ({
            labels: setup.project.labels.flatMap((label) =>
              label.name.trim()
                ? [{ name: label.name, color: label.color, description: null }]
                : [],
            ),
            assignees: setup.project.assignees.flatMap((member) =>
              member.kind === "member" && member.canAssign !== false
                ? [{ ...toActor(member, setup.api), id: member.userId }]
                : [],
            ),
            truncated: false,
          })),
        ),
    };
    return api;
  });
