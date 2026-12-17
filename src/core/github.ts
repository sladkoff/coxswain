import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Octokit } from "@octokit/core";
import { match, P } from "ts-pattern";

export type GitHubProblem =
  | { status: "signed-out" }
  | { status: "gh-missing" }
  | { status: "error"; message: string };

export type CurrentUser =
  | { status: "signed-in"; login: string; name: string | null; avatarUrl: string }
  | GitHubProblem;

export type Repo = {
  id: number;
  fullName: string;
  description: string | null;
  private: boolean;
  pushedAt: string | null;
};

export type PullRequest = {
  number: number;
  title: string;
  author: string | null;
  headRef: string;
  draft: boolean;
  updatedAt: string;
};

export type PullRequestList = { status: "ok"; pulls: PullRequest[] } | GitHubProblem;

// Metadata for the PR queue, including closed and merged workspaces.
export type PullRequestTitle = {
  id: string;
  head: string;
  viewer: string;
  viewerApproved: boolean;
  number: number;
  headRef: string;
  title: string;
  author: string | null;
  state: "open" | "merged" | "closed";
  draft: boolean;
  approved: boolean;
  conflicting: boolean;
  failing: boolean;
  requestedAt: string | null;
  mergeState: MergeState;
  pending: boolean;
  reviewDecision: ReviewDecision;
};
type MergeState =
  | "BEHIND"
  | "BLOCKED"
  | "CLEAN"
  | "DIRTY"
  | "DRAFT"
  | "HAS_HOOKS"
  | "UNKNOWN"
  | "UNSTABLE";
type ReviewDecision = "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
export type PullRequestTitles = { status: "ok"; pulls: PullRequestTitle[] } | GitHubProblem;

export type RepoPage = { status: "ok"; repos: Repo[]; hasMore: boolean } | GitHubProblem;

// ADR 0006: the token comes from `gh` each time and is never stored.
// ponytail: relies on PATH, a Finder-launched packaged app won't see Homebrew's gh; fix when we package.
export async function ghToken(): Promise<string | null> {
  try {
    const { stdout } = await promisify(execFile)("gh", [
      "auth",
      "token",
      "--hostname",
      "github.com",
    ]);
    return stdout.trim() || null;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw e;
    return null; // gh exits non-zero when not signed in
  }
}

async function withGitHub<T>(fn: (octokit: Octokit) => Promise<T>): Promise<T | GitHubProblem> {
  let token: string | null;
  try {
    token = await ghToken();
  } catch {
    return { status: "gh-missing" };
  }
  if (!token) return { status: "signed-out" };

  try {
    return await fn(new Octokit({ auth: token }));
  } catch (e) {
    if ((e as { status?: number }).status === 401) return { status: "signed-out" };
    return { status: "error", message: (e as Error).message };
  }
}

export function getCurrentUser(): Promise<CurrentUser> {
  return withGitHub(async (octokit) => {
    const { data } = await octokit.request("GET /user");
    return { status: "signed-in", login: data.login, name: data.name, avatarUrl: data.avatar_url };
  });
}

const PER_PAGE = 100;

// Every repository the user can see (owned, collaborator, organisation member), most recently pushed first.
export function listRepos(page: number): Promise<RepoPage> {
  return withGitHub(async (octokit) => {
    const { data } = await octokit.request("GET /user/repos", {
      sort: "pushed",
      per_page: PER_PAGE,
      page,
    });
    return {
      status: "ok",
      repos: data.map((r) => ({
        id: Number(r.id),
        fullName: r.full_name,
        description: r.description,
        private: r.private,
        pushedAt: r.pushed_at ?? null,
      })),
      hasMore: data.length === PER_PAGE,
    };
  });
}

// Open PRs of one repository, most recently updated first.
export function listPullRequests(owner: string, name: string): Promise<PullRequestList> {
  return withGitHub(async (octokit) => {
    const pulls: PullRequest[] = [];
    for (let page = 1; ; page++) {
      const { data, headers } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
        owner,
        repo: name,
        page,
        state: "open",
        sort: "updated",
        direction: "desc",
        per_page: 100,
      });
      pulls.push(
        ...data.map((p) => ({
          number: p.number,
          title: p.title,
          author: p.user?.login ?? null,
          headRef: p.head.ref,
          draft: p.draft ?? false,
          updatedAt: p.updated_at,
        })),
      );
      if (!headers.link?.includes('rel="next"')) break;
    }
    return { status: "ok", pulls };
  });
}

// Title and state of some PRs of one repository, open or not, in one GraphQL request. A number GitHub doesn't know is
// left out.
export function listPullRequestTitles(
  owner: string,
  name: string,
  numbers: number[],
): Promise<PullRequestTitles> {
  return withGitHub(async (octokit) => {
    if (!numbers.length) return { status: "ok", pulls: [] };
    // ponytail: paginate if a viewer's request predates the last 100 request events on one PR.
    const fields = numbers
      .map(
        (n) =>
          `pr${n}: pullRequest(number: ${Math.trunc(n)}) {
            id number title headRefName headRefOid author { login } state isDraft reviewDecision mergeable mergeStateStatus
            timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT]) {
              nodes { ... on ReviewRequestedEvent { createdAt requestedReviewer { ... on User { id } } } }
            }
            latestReviews(first: 100) { nodes { state author { login } } }
            commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
          }`,
      )
      .join("\n");
    type Found = {
      id: string;
      headRefOid: string;
      number: number;
      headRefName: string;
      title: string;
      author: { login: string } | null;
      state: "OPEN" | "MERGED" | "CLOSED";
      isDraft: boolean;
      reviewDecision: ReviewDecision;
      mergeStateStatus: MergeState;
      timelineItems: { nodes: { createdAt: string; requestedReviewer: { id?: string } | null }[] };
      latestReviews: {
        nodes: {
          author: { login: string } | null;
          state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | "PENDING";
        }[];
      };
      mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
      commits: { nodes: { commit: { statusCheckRollup: { state: StatusState } | null } }[] };
    } | null;
    type Data = { viewer: { id: string; login: string }; repository: Record<string, Found> };
    const query = `query($owner: String!, $name: String!) { viewer { id login } repository(owner: $owner, name: $name) { ${fields} } }`;
    // A number that isn't a PR fails only its own field: GraphQL answers the others next to the error.
    const data = await octokit.graphql<Data>(query, { owner, name }).catch((e: { data?: Data }) => {
      if (e.data?.repository) return e.data;
      throw e;
    });
    return {
      status: "ok",
      pulls: Object.values(data.repository).flatMap((p) =>
        p
          ? [
              {
                id: p.id,
                head: p.headRefOid,
                viewer: data.viewer.login,
                viewerApproved: p.latestReviews.nodes.some(
                  (r) => r.author?.login === data.viewer.login && r.state === "APPROVED",
                ),
                number: p.number,
                headRef: p.headRefName,
                title: p.title,
                author: p.author?.login ?? null,
                state: p.state.toLowerCase() as PullRequestTitle["state"],
                draft: p.isDraft,
                requestedAt:
                  p.timelineItems.nodes.findLast(
                    (event) => event.requestedReviewer?.id === data.viewer.id,
                  )?.createdAt ?? null,
                mergeState: p.mergeStateStatus,
                reviewDecision: p.reviewDecision,
                pending: ["EXPECTED", "PENDING"].includes(
                  p.commits.nodes[0]?.commit.statusCheckRollup?.state ?? "",
                ),
                approved:
                  p.reviewDecision === "APPROVED" ||
                  (p.reviewDecision === null &&
                    p.latestReviews.nodes.some((review) => review.state === "APPROVED") &&
                    !p.latestReviews.nodes.some((review) => review.state === "CHANGES_REQUESTED")),
                conflicting: p.mergeable === "CONFLICTING",
                failing:
                  p.commits.nodes[0]?.commit.statusCheckRollup != null &&
                  statusState(p.commits.nodes[0].commit.statusCheckRollup.state) === "failure",
              },
            ]
          : [],
      ),
    };
  });
}

type PullRequestHead =
  | { status: "ok"; head: string; mergeBase: string; headRef: string; fromFork: boolean }
  | GitHubProblem;

// Where a PR's head is, and the commits its diff is between: GitHub diffs the head against the merge base,
// not the base branch's tip.
export function getPullRequestHead(
  owner: string,
  name: string,
  prNumber: number,
): Promise<PullRequestHead> {
  return withGitHub(async (octokit) => {
    const { data: pr } = await octokit.request("GET /repos/{owner}/{repo}/pulls/{pull_number}", {
      owner,
      repo: name,
      pull_number: prNumber,
    });
    // Head commits are reachable from the base repository even when the PR comes from a fork.
    const { data: compare } = await octokit.request(
      "GET /repos/{owner}/{repo}/compare/{basehead}",
      {
        owner,
        repo: name,
        basehead: `${pr.base.sha}...${pr.head.sha}`,
        per_page: 1,
      },
    );
    return {
      status: "ok",
      head: pr.head.sha,
      mergeBase: compare.merge_base_commit.sha,
      headRef: pr.head.ref,
      fromFork: pr.head.repo?.full_name !== pr.base.repo.full_name,
    };
  });
}

// The open PR whose head is this branch of the repository, if there is one.
export function findPullRequest(
  owner: string,
  name: string,
  branch: string,
): Promise<{ status: "ok"; number: number | null } | GitHubProblem> {
  return withGitHub(async (octokit) => {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
      owner,
      repo: name,
      head: `${owner}:${branch}`,
      state: "open",
      per_page: 1,
    });
    return { status: "ok", number: data[0]?.number ?? null };
  });
}

export type CreatedPullRequest = { status: "ok"; number: number; url: string } | GitHubProblem;

// Opens a draft PR of a pushed branch; the user finishes its title and description on GitHub.
export function createPullRequest(
  owner: string,
  name: string,
  pr: { head: string; base: string; title: string; body: string },
): Promise<CreatedPullRequest> {
  return withGitHub(async (octokit) => {
    const { data } = await octokit.request("POST /repos/{owner}/{repo}/pulls", {
      owner,
      repo: name,
      ...pr,
      draft: true,
    });
    return { status: "ok", number: data.number, url: data.html_url };
  });
}

// ADR 0037: a PR as its panel shows it, with its review threads (mirrored into entries) and its checks, in one GraphQL
// request. Polled while its workspace shows; GraphQL has no ETags, so each poll counts against the rate limit.
export type CheckState = "success" | "failure" | "pending" | "neutral";
// A check on a commit: a check run (GitHub Actions and other apps) or a commit status. jobId: an Actions job, whose
// log can be read.
export type Check = {
  name: string;
  state: CheckState;
  detail: string | null;
  url: string | null;
  jobId: number | null;
};
export type GitHubComment = {
  authorIsBot?: boolean;
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
};
// A review thread on lines: side and lines as they were where its first comment was written (commit). file: a thread
// on a whole file, which has no lines.
export type ReviewThread = {
  id: string;
  resolved: boolean;
  path: string;
  side: "old" | "new";
  startLine: number | null;
  endLine: number | null;
  commit: string | null;
  comments: GitHubComment[];
  complete: boolean; // every comment of it was read, not only the first 100
};
// One item of the PR's conversation: a comment on the PR, a review's summary (review: its verdict), or a comment on a
// whole file (path).
export type ConversationItem = GitHubComment & { review?: string; path?: string };
export type MergeMethod = "merge" | "squash" | "rebase";
export type PullRequestDetails = {
  status: "ok";
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  state: "open" | "merged" | "closed";
  draft: boolean;
  // Whether it merges cleanly, and what GitHub says of merging it now (blocked by required checks or reviews, …).
  mergeable: "mergeable" | "conflicting" | "unknown";
  mergeState: string;
  author: string | null;
  baseRef: string;
  headRef: string;
  head: string;
  viewer: string;
  viewerId: string;
  canUpdate: boolean;
  assignees: string[];
  reviewers: { login: string; state: string }[]; // state: requested, approved, changes requested, commented, …
  labels: { name: string; color: string }[];
  checks: Check[]; // the head commit's
  checkState: CheckState | null; // all of them at once; null without any
  commitChecks: Record<string, CheckState>; // each commit's, by sha
  // The head commit's live deployments, the newest per environment: those whose latest status succeeded with a URL.
  deployments: { environment: string; url: string }[];
  mergeMethods: MergeMethod[];
  conversation: ConversationItem[];
  threads: ReviewThread[];
  comments: GitHubComment[]; // the conversation's comments, all of them
};
export type PullRequestResult = PullRequestDetails | GitHubProblem;

// Review threads and the conversation's comments are read in full, page by page (morePages), since a read mirrors
// them and takes what it doesn't find for deleted. ponytail: the first 100 comments of a thread (a longer one isn't
// pruned, see ReviewThread.complete), commits and checks; page them if PRs grow past that.
const threadFields = `id isResolved path diffSide subjectType originalLine originalStartLine
  comments(first: 100) { pageInfo { hasNextPage } nodes { id author { login __typename } body createdAt url originalCommit { oid } } }`;
const pullRequestQuery = `query($owner: String!, $name: String!, $number: Int!) {
  viewer { login id }
  repository(owner: $owner, name: $name) {
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    pullRequest(number: $number) {
      id number title body url state isDraft mergeable mergeStateStatus viewerCanUpdate
      author { login __typename } baseRefName headRefName headRefOid
      assignees(first: 20) { nodes { login } }
      labels(first: 20) { nodes { name color } }
      reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } ... on Team { name } ... on Bot { login } } } }
      latestReviews(first: 20) { nodes { author { login __typename } state } }
      comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { id author { login __typename } body createdAt url } }
      reviews(last: 50) { nodes { id author { login __typename } body state submittedAt createdAt url } }
      reviewThreads(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${threadFields} } }
      commits(last: 100) { nodes { commit { oid statusCheckRollup { state } } } }
      headCommit: commits(last: 1) { nodes { commit {
        deployments(last: 20) { nodes { environment latestStatus { state environmentUrl } } }
        statusCheckRollup { state contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl databaseId title checkSuite { app { slug } } }
          ... on StatusContext { context state targetUrl description }
        } } }
      } } }
    }
  }
}`;

type Login = { login: string; __typename?: "User" | "Bot" | "Organization" } | null;
// GitHub's enums for checks, as its GraphQL schema has them: a commit's or rollup's state (StatusState), and a check
// run's status (CheckStatusState) and conclusion (CheckConclusionState).
type StatusState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED";
type CheckStatus = "QUEUED" | "IN_PROGRESS" | "COMPLETED" | "WAITING" | "PENDING" | "REQUESTED";
type CheckConclusion =
  | "SUCCESS"
  | "FAILURE"
  | "NEUTRAL"
  | "CANCELLED"
  | "SKIPPED"
  | "TIMED_OUT"
  | "ACTION_REQUIRED"
  | "STARTUP_FAILURE"
  | "STALE";
type RawComment = { id: string; author: Login; body: string; createdAt: string; url: string };
type RawContext =
  | {
      __typename: "CheckRun";
      name: string;
      status: CheckStatus;
      conclusion: CheckConclusion | null;
      detailsUrl: string | null;
      databaseId: number;
      title: string | null;
      checkSuite: { app: { slug: string } | null } | null;
    }
  | {
      __typename: "StatusContext";
      context: string;
      state: StatusState;
      targetUrl: string | null;
      description: string | null;
    };
type Page<T> = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: T[] };
type RawThread = {
  id: string;
  isResolved: boolean;
  path: string;
  diffSide: "LEFT" | "RIGHT";
  subjectType: "LINE" | "FILE";
  originalLine: number | null;
  originalStartLine: number | null;
  comments: {
    pageInfo: { hasNextPage: boolean };
    nodes: (RawComment & { originalCommit: { oid: string } | null })[];
  };
};
type RawPullRequest = {
  viewer: { login: string; id: string };
  repository: {
    mergeCommitAllowed: boolean;
    squashMergeAllowed: boolean;
    rebaseMergeAllowed: boolean;
    pullRequest: {
      id: string;
      number: number;
      title: string;
      body: string;
      url: string;
      state: string;
      isDraft: boolean;
      mergeable: string;
      mergeStateStatus: string;
      viewerCanUpdate: boolean;
      author: Login;
      baseRefName: string;
      headRefName: string;
      headRefOid: string;
      assignees: { nodes: { login: string }[] };
      labels: { nodes: { name: string; color: string }[] };
      reviewRequests: {
        nodes: { requestedReviewer: { login?: string; name?: string } | null }[];
      };
      latestReviews: { nodes: { author: Login; state: string }[] };
      comments: Page<RawComment>;
      reviews: {
        nodes: (RawComment & { state: string; submittedAt: string | null })[];
      };
      reviewThreads: Page<RawThread>;
      commits: {
        nodes: { commit: { oid: string; statusCheckRollup: { state: StatusState } | null } }[];
      };
      headCommit: {
        nodes: {
          commit: {
            deployments: {
              nodes: {
                environment: string | null;
                latestStatus: { state: string; environmentUrl: string | null } | null;
              }[];
            };
            statusCheckRollup: { state: StatusState; contexts: { nodes: RawContext[] } } | null;
          };
        }[];
      };
    } | null;
  };
};

const comment = (c: RawComment): GitHubComment => ({
  id: c.id,
  author: c.author?.login ?? "ghost",
  ...(c.author?.__typename === "Bot" ? { authorIsBot: true } : {}),
  body: c.body,
  createdAt: c.createdAt,
  url: c.url,
});

// A rollup's or a commit status's state, as the panel colours it. Exhaustive over GitHub's enum, so a case it adds to
// the type is a type error here; at runtime an unknown one is neutral.
export const statusState = (state: StatusState): CheckState =>
  match(state)
    .returnType<CheckState>()
    .with("SUCCESS", () => "success")
    .with(P.union("FAILURE", "ERROR"), () => "failure")
    .with(P.union("PENDING", "EXPECTED"), () => "pending")
    .exhaustive(() => "neutral");

// A check run's state: running until completed, then by its conclusion.
export const checkRunState = (
  status: CheckStatus,
  conclusion: CheckConclusion | null,
): CheckState =>
  match({ status, conclusion })
    .returnType<CheckState>()
    .with({ status: P.not("COMPLETED") }, () => "pending")
    .with({ conclusion: "SUCCESS" }, () => "success")
    .with(
      { conclusion: P.union("FAILURE", "TIMED_OUT", "STARTUP_FAILURE", "ACTION_REQUIRED") },
      () => "failure",
    )
    .with(
      { conclusion: P.union("NEUTRAL", "CANCELLED", "SKIPPED", "STALE", null) },
      () => "neutral",
    )
    .exhaustive(() => "neutral");

const words = (s: string) => s.toLowerCase().replaceAll("_", " ");

export function parsePullRequest(data: RawPullRequest): PullRequestResult {
  const { viewer, repository: r } = data;
  const pr = r.pullRequest;
  if (!pr) return { status: "error", message: "No such pull request" };
  const rollup = pr.headCommit.nodes[0]?.commit.statusCheckRollup ?? null;
  const checks = (rollup?.contexts.nodes ?? []).map((c): Check =>
    c.__typename === "CheckRun"
      ? {
          name: c.name,
          state: checkRunState(c.status, c.conclusion),
          detail: c.title,
          url: c.detailsUrl,
          jobId: c.checkSuite?.app?.slug === "github-actions" ? c.databaseId : null,
        }
      : {
          name: c.context,
          state: statusState(c.state),
          detail: c.description,
          url: c.targetUrl,
          jobId: null,
        },
  );
  const requested = pr.reviewRequests.nodes.flatMap((n) => {
    const who = n.requestedReviewer?.login ?? n.requestedReviewer?.name;
    return who ? [{ login: who, state: "requested" }] : [];
  });
  const reviewed = pr.latestReviews.nodes.flatMap((n) =>
    n.author ? [{ login: n.author.login, state: words(n.state) }] : [],
  );
  const threads = pr.reviewThreads.nodes.map((t): ReviewThread => ({
    id: t.id,
    resolved: t.isResolved,
    path: t.path,
    side: t.diffSide === "LEFT" ? "old" : "new",
    startLine: t.subjectType === "FILE" ? null : (t.originalStartLine ?? t.originalLine),
    endLine: t.subjectType === "FILE" ? null : t.originalLine,
    commit: t.comments.nodes[0]?.originalCommit?.oid ?? null,
    comments: t.comments.nodes.map(comment),
    complete: !t.comments.pageInfo.hasNextPage,
  }));
  // A thread on a whole file has no lines to stand between: it's part of the conversation.
  const onFiles = threads.flatMap((t) =>
    t.startLine === null ? t.comments.map((c) => ({ ...c, path: t.path })) : [],
  );
  const reviews = pr.reviews.nodes.flatMap((v) =>
    v.body || v.state === "APPROVED" || v.state === "CHANGES_REQUESTED"
      ? [
          {
            ...comment({ ...v, createdAt: v.submittedAt ?? v.createdAt }),
            review: words(v.state),
          },
        ]
      : [],
  );
  return {
    status: "ok",
    id: pr.id,
    number: pr.number,
    title: pr.title,
    body: pr.body,
    url: pr.url,
    state: pr.state.toLowerCase() as PullRequestDetails["state"],
    draft: pr.isDraft,
    mergeable: pr.mergeable.toLowerCase() as PullRequestDetails["mergeable"],
    mergeState: words(pr.mergeStateStatus),
    author: pr.author?.login ?? null,
    baseRef: pr.baseRefName,
    headRef: pr.headRefName,
    head: pr.headRefOid,
    viewer: viewer.login,
    viewerId: viewer.id,
    canUpdate: pr.viewerCanUpdate,
    assignees: pr.assignees.nodes.map((a) => a.login),
    reviewers: [
      ...requested,
      ...reviewed.filter((v) => !requested.some((q) => q.login === v.login)),
    ],
    labels: pr.labels.nodes,
    checks,
    checkState: rollup ? statusState(rollup.state) : null,
    commitChecks: Object.fromEntries(
      pr.commits.nodes.flatMap(({ commit: c }) =>
        c.statusCheckRollup ? [[c.oid, statusState(c.statusCheckRollup.state)]] : [],
      ),
    ),
    deployments: liveDeployments(pr.headCommit.nodes[0]?.commit.deployments.nodes ?? []),
    mergeMethods: [
      ...(r.mergeCommitAllowed ? ["merge" as const] : []),
      ...(r.squashMergeAllowed ? ["squash" as const] : []),
      ...(r.rebaseMergeAllowed ? ["rebase" as const] : []),
    ],
    conversation: [...pr.comments.nodes.map(comment), ...reviews, ...onFiles].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    ),
    threads: threads.filter((t) => t.startLine !== null),
    comments: pr.comments.nodes.map(comment),
  };
}

export function getPullRequest(
  owner: string,
  name: string,
  prNumber: number,
): Promise<PullRequestResult> {
  return withGitHub(async (octokit) => {
    const raw = await octokit.graphql<RawPullRequest>(pullRequestQuery, {
      owner,
      name,
      number: prNumber,
    });
    const pr = raw.repository.pullRequest;
    if (pr) {
      const more = <T>(field: string, fields: string, page: Page<T>) =>
        morePages<T>(octokit, pr.id, field, fields, page);
      pr.reviewThreads.nodes = await more("reviewThreads", threadFields, pr.reviewThreads);
      pr.comments.nodes = await more(
        "comments",
        "id author { login __typename } body createdAt url",
        pr.comments,
      );
    }
    return parsePullRequest(raw);
  });
}

// A connection of the PR's read to its end, 100 at a time after the first page.
async function morePages<T>(
  octokit: Octokit,
  prId: string,
  field: string,
  fields: string,
  first: Page<T>,
): Promise<T[]> {
  const nodes = [...first.nodes];
  let page = first.pageInfo;
  while (page.hasNextPage) {
    const { node } = await octokit.graphql<{ node: Record<string, Page<T>> }>(
      `query($id: ID!, $after: String) { node(id: $id) { ... on PullRequest {
        ${field}(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${fields} } } } } }`,
      { id: prId, after: page.endCursor },
    );
    nodes.push(...node[field].nodes);
    page = node[field].pageInfo;
  }
  return nodes;
}

// One GraphQL mutation (or query) as the current user; what goes wrong comes back as a problem.
export function githubGraphql<T>(
  query: string,
  variables: Record<string, unknown>,
): Promise<{ status: "ok"; data: T } | GitHubProblem> {
  return withGitHub(async (octokit) => ({
    status: "ok" as const,
    data: await octokit.graphql<T>(query, variables),
  }));
}

// One REST call as the current user, resolving with its response's data; what goes wrong comes back as a problem.
export function githubRequest<T>(
  route: string,
  params: Record<string, unknown>,
): Promise<{ status: "ok"; data: T } | GitHubProblem> {
  return withGitHub(async (octokit) => ({
    status: "ok" as const,
    data: (await octokit.request(route, params)).data as T,
  }));
}

// The last lines of a GitHub Actions job's log, where a failure usually says why. Timestamps are cut off.
export function readJobLog(
  owner: string,
  name: string,
  jobId: number,
  lines = 150,
): Promise<{ status: "ok"; log: string } | GitHubProblem> {
  return withGitHub(async (octokit) => {
    const { data } = await octokit.request("GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs", {
      owner,
      repo: name,
      job_id: jobId,
    });
    const text = typeof data === "string" ? data : new TextDecoder().decode(data as ArrayBuffer);
    const log = text
      .trimEnd()
      .split("\n")
      .slice(-lines)
      .map((l) => l.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""))
      .join("\n");
    return { status: "ok" as const, log };
  });
}

// Oldest first, as GitHub lists them: the newest of an environment replaces those before it, and counts only if live.
function liveDeployments(
  nodes: {
    environment: string | null;
    latestStatus: { state: string; environmentUrl: string | null } | null;
  }[],
): PullRequestDetails["deployments"] {
  const newest = new Map(nodes.map((d) => [d.environment ?? "", d.latestStatus]));
  return [...newest].flatMap(([environment, s]) =>
    s?.state === "SUCCESS" && s.environmentUrl ? [{ environment, url: s.environmentUrl }] : [],
  );
}

// The requested_reviewers field contains individual requests; requested_teams is deliberately ignored.
export function listDirectReviewRequests(owner: string, repo: string): Promise<PullRequestList> {
  return withGitHub(async (octokit) => {
    const { data: user } = await octokit.request("GET /user");
    const pulls: PullRequest[] = [];
    for (let page = 1; ; page++) {
      const { data } = await octokit.request("GET /repos/{owner}/{repo}/pulls", {
        owner,
        repo,
        state: "open",
        per_page: PER_PAGE,
        page,
      });
      for (const p of data) {
        if (
          p.requested_reviewers?.some((r) => r.login.toLowerCase() === user.login.toLowerCase())
        ) {
          pulls.push({
            number: p.number,
            title: p.title,
            author: p.user?.login ?? null,
            headRef: p.head.ref,
            draft: p.draft ?? false,
            updatedAt: p.updated_at,
          });
        }
      }
      if (data.length < PER_PAGE) break;
    }
    return { status: "ok", pulls };
  });
}
