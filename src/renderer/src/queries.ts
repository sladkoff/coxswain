import { focusManager, QueryClient, queryOptions } from "@tanstack/react-query";
import type { Changed, CoxswainApi } from "../../preload";
import type { PullRequestTitle, PullRequestTitles } from "../../core/github";
import type { SessionState } from "../../core/session-state";

// Every read from the core goes through TanStack Query (ADR 0017). Core data is stale at once but only refetched
// when a pane mounts or the core says it changed: the core keeps the workspace on screen fresh, GitHub included
// (ADR 0030). The project's lists from GitHub are refetched after a minute, on window focus.
export const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
});

// Focus is the window's: TanStack only listens for the page being hidden, which a window behind another isn't.
focusManager.setEventListener((focused) => {
  const on = () => focused(true);
  const off = () => focused(false);
  window.addEventListener("focus", on);
  window.addEventListener("blur", off);
  return () => {
    window.removeEventListener("focus", on);
    window.removeEventListener("blur", off);
  };
});

type Api = CoxswainApi;
type Reads = {
  [K in keyof Api]: Api[K] extends (...args: never[]) => Promise<unknown> ? K : never;
}[keyof Api];

const github = { staleTime: 60_000, refetchOnWindowFocus: true };
type Extra = { staleTime?: number; refetchOnWindowFocus?: boolean };
const extra: Partial<Record<Reads, Extra>> = {
  // These reads have explicit core events. Remounting an observer is not a reason to repeat local work.
  getUiPreferences: { staleTime: Infinity },
  getAppearance: { staleTime: Infinity },
  getAutoReviewWorkspaces: { staleTime: Infinity },
  getSoftDark: { staleTime: Infinity },
  getCodeTheme: { staleTime: Infinity },
  getGuideSettings: { staleTime: Infinity },
  getGuideRun: { staleTime: Infinity },
  getDefaultPrompts: { staleTime: Infinity },
  listImplementationConnections: { staleTime: Infinity },
  getGuideInstructions: { staleTime: Infinity },
  getPostComments: { staleTime: Infinity },
  getCommentToAgent: { staleTime: Infinity },
  getAgentPaneOpen: { staleTime: Infinity },
  getClosedWorkspaceTabs: { staleTime: Infinity },
  getQueueSnapshot: { staleTime: Infinity },
  listProjects: { staleTime: Infinity },
  listWorkspaces: { staleTime: Infinity },
  listViews: { staleTime: Infinity },
  listReviewed: { staleTime: Infinity },
  listChangedSinceReview: { staleTime: Infinity },
  listEntries: { staleTime: Infinity },
  listChangedFiles: { staleTime: Infinity },
  listWorktreeFiles: { staleTime: Infinity },
  snapshot: { staleTime: Infinity },
  uncommitted: { staleTime: Infinity },
  openWorktree: { staleTime: Infinity },
  readPullRequest: { staleTime: Infinity },
  readAgentState: { staleTime: Infinity },
  listAgentStatuses: { staleTime: Infinity }, // refetched when a status changes (below)
  listJobs: { staleTime: Infinity }, // the core pushes them (below)
  readFileAt: { staleTime: Infinity }, // a file at a commit never changes
  listPullRequests: github,
  listPullRequestTitles: github,
};
// Offline or signed out: a GitHub read keeps what it fetched before. Throwing leaves the query's data as it was.
// The workspace's own (openWorktree, readPullRequest) are kept by the core.
const keepsOk = new Set<Reads>(["listPullRequestTitles"]);

// A core call as a query: its key is the call's name and arguments, so keys live here only.
// Trailing undefined arguments are left out of the key, so an optional head given or not makes the same key.
export function core<K extends Reads>(name: K, ...args: Parameters<Api[K]>) {
  const key = [name, ...args];
  while (key.length > 1 && key.at(-1) === undefined) key.pop();
  return queryOptions({
    queryKey: key,
    queryFn: async (): Promise<Awaited<ReturnType<Api[K]>>> => {
      const started = import.meta.env?.DEV ? performance.now() : 0;
      const result = await (
        window.coxswain[name] as (...a: unknown[]) => Promise<Awaited<ReturnType<Api[K]>>>
      )(...args);
      if (import.meta.env?.DEV) performance.measure(`cx:core:${name}`, { start: started });
      const before = queryClient.getQueryData<{ status?: string }>(key);
      if (
        keepsOk.has(name) &&
        before?.status === "ok" &&
        (result as { status?: string }).status !== "ok"
      )
        throw new Error((result as { message?: string }).message ?? "GitHub is unreachable");
      return result;
    },
    // Also runs when the query commits its response, after any intervening IPC events.
    structuralSharing:
      name === "readAgentState"
        ? (before, after) => {
            const old = before as SessionState | undefined;
            const next = after as SessionState;
            return old && old.revision > next.revision ? old : next;
          }
        : true,
    ...extra[name],
  });
}

// Workspace events affect its own reads and batches that include it. Other events apply everywhere (ADR 0017).
const affects: Record<Changed["what"], Reads[]> = {
  entries: ["listEntries"],
  // Entries and Reviewed follow the code they're about (ADR 0014, 0015).
  worktree: [
    "snapshot",
    "uncommitted",
    "listTurns",
    "listCommits",
    "listChangedFiles",
    "listWorktreeFiles",
    "readWorktreeFile",
    "listReviewed",
    "listChangedSinceReview",
    "listEntries",
  ],
  // A turn's session reports its agent's choices of model and effort afresh.
  transcript: ["listAgentSessions", "listAgentPicks"],
  // An agent named a session.
  sessions: ["listAgentSessions"],
  view: ["listViews", "listChangedSinceReview"],
  guide: ["getGuideInstructions"],
  "guide-state": ["getGuideRun"],
  reviewed: ["listReviewed", "listChangedSinceReview"],
  // ADR 0030: its PR or what's pushed moved; the sidebar shows the PR's title and state too.
  github: [
    "openWorktree",
    "readPullRequest",
    "listPullRequestTitles",
    "snapshot",
    "uncommitted",
    "listChangedFiles",
    "listWorktreeFiles",
    "readWorktreeFile",
    "listEntries",
    "listReviewed",
    "listChangedSinceReview",
    "listCommits",
  ],
  projects: ["listProjects"],
  "queue-status": ["getQueueSnapshot"],
  workspaces: ["listWorkspaces", "getQueueSnapshot", "getClosedWorkspaceTabs", "getAutoUpdate"],
  // An agent sent its slash commands for one of its sessions.
  commands: ["agentCommands"],
  settings: [
    "getUiPreferences",
    "getAppearance",
    "getSoftDark",
    "getAutoReviewWorkspaces",
    "getCodeTheme",
    "getGuideSettings",
    "getDefaultPrompts",
    "listImplementationConnections",
    "getCommentToAgent",
    "getPostComments",
    "listAgentPicks",
    "newSessionAgent",
    "getAgentPaneOpen",
  ],
};

// Refetches what's on screen and marks the rest stale. Resolves once what's on screen is in.
// Live agent state arrives separately, including for sessions whose panes are absent.
export const changed = (change: Changed) =>
  queryClient.invalidateQueries({
    predicate: ({ queryKey: [name, id], meta }) => {
      const inScope =
        !("workspaceId" in change) ||
        id === change.workspaceId ||
        (meta?.workspaceIds instanceof Set && meta.workspaceIds.has(change.workspaceId));
      return inScope && affects[change.what].includes(name as Reads);
    },
  });

window.coxswain.onChanged(changed);

// A confirmed approval changes neither CI nor the timestamp that keys the mergeability recheck.
export function showApproval(pr: Pick<PullRequestTitle, "id" | "head" | "viewer">) {
  const batches = queryClient.getQueriesData<PullRequestTitles>({
    queryKey: ["listPullRequestTitles"],
    type: "active",
  });
  for (const [key, data] of batches) {
    if (data?.status !== "ok") continue;
    const target = data.pulls.find(
      (p) => p.id === pr.id && p.head === pr.head && p.viewer === pr.viewer,
    );
    if (!target || target.viewerApproved) continue;
    const pulls = data.pulls.map((p) => (p === target ? { ...p, viewerApproved: true } : p));
    queryClient.setQueryData(
      key,
      { ...data, pulls },
      { updatedAt: queryClient.getQueryState(key)?.dataUpdatedAt },
    );
  }
}

// Marks a file diff reviewed or not at once, and puts it back if the core fails to store it.
// Without head: the live diff; with it, a pinned range (ADR 0014).
export function markReviewed(
  workspaceId: number,
  mergeBase: string,
  path: string,
  on: boolean,
  head?: string,
  kind?: "diff" | "file",
) {
  const { queryKey } = core("listReviewed", workspaceId, mergeBase, head, kind);
  queryClient.setQueryData(queryKey, (v = []) => (on ? [...v, path] : v.filter((p) => p !== path)));
  window.coxswain
    .setReviewed(workspaceId, mergeBase, path, on, head, kind)
    .catch(() => queryClient.invalidateQueries({ queryKey }));
}

// Installed once for the window, independently of the mounted agent pane.
// The rail's statuses are asked for again only when a session's status changes, not at every token.
const statuses = new Map<string, string>();
window.coxswain.onAgentState((id, state) => {
  queryClient.setQueryData(core("readAgentState", id).queryKey, (before) =>
    before && before.revision > state.revision ? before : state,
  );
  const status = [!!state.permission, state.running, state.done].join();
  if (statuses.get(id) === status) return;
  statuses.set(id, status);
  void queryClient.invalidateQueries({ queryKey: core("listAgentStatuses").queryKey });
});

// ADR 0038: the core pushes the job list whenever a background job changes.
// Coverage is counted again when a job starts or ends, not at every step of one.
let runningJobs = "";
window.coxswain.onJobs((jobs) => {
  queryClient.setQueryData(core("listJobs").queryKey, jobs);
  const running = jobs.flatMap((j) => (j.state === "running" ? [j.id] : [])).join();
  if (running === runningJobs) return;
  runningJobs = running;
});
