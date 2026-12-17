import { useQueries, useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef } from "react";
import type { PullRequestTitle } from "../../core/github";
import type { Project } from "../../core/projects";
import type { Workspace } from "../../core/workspaces";
import { withLastMergeState } from "./pr-queue";
import { core } from "./queries";

// A clone and a local checkout can point to the same GitHub repository.
export function useQueuePulls(projects: Project[], open: Workspace[]) {
  const snapshot = useQuery(core("getQueueSnapshot")).data;
  const repos = [...new Set(projects.flatMap((p) => (p.github ? [p.github] : [])))].map(
    (github) => {
      const [owner, name] = github.split("/");
      const ids = projects.filter((p) => p.github === github).map((p) => p.id);
      const workspaces = open.filter((w) => ids.includes(w.projectId));
      const numbers = new Set(workspaces.flatMap((w) => (w.prNumber === null ? [] : [w.prNumber])));
      return { owner, name, github, projectId: ids[0], workspaces, numbers };
    },
  );
  const titles = useQueries({
    queries: repos.map(({ owner, name, numbers, workspaces }) => ({
      ...core("listPullRequestTitles", owner, name, [...numbers]),
      enabled: numbers.size > 0,
      meta: {
        workspaceIds: new Set(workspaces.filter((w) => w.prNumber !== null).map((w) => w.id)),
      },
    })),
  });
  // One follow-up per response. A late answer belongs only to the batch that requested it.
  const rechecks = useQueries({
    queries: repos.map(({ owner, name }, i) => {
      const { data, dataUpdatedAt } = titles[i];
      const numbers =
        data?.status === "ok"
          ? data.pulls
              .filter((p) => p.state === "open" && p.mergeState === "UNKNOWN")
              .map((p) => p.number)
          : [];
      const query = core("listPullRequestTitles", owner, name, numbers, dataUpdatedAt);
      return { ...query, enabled: numbers.length > 0, staleTime: Infinity, gcTime: 0 };
    }),
  });
  // Membership changes replace the batch key, and a successful GraphQL response can omit a PR.
  const previous = useRef(new Map<number, PullRequestTitle>());
  const pulls = new Map<number, PullRequestTitle>();
  const live = new Map<number, PullRequestTitle>();
  const pending = new Set<number>();
  repos.forEach(({ github, workspaces }, i) => {
    const data = titles[i].data;
    const byNumber = new Map(data?.status === "ok" ? data.pulls.map((p) => [p.number, p]) : []);
    const retry = rechecks[i].data;
    if (retry?.status === "ok")
      for (const p of retry.pulls)
        if (byNumber.get(p.number)?.mergeState === "UNKNOWN") byNumber.set(p.number, p);
    for (const w of workspaces) {
      if (w.prNumber === null) continue;
      const fresh = byNumber.get(w.prNumber);
      if (fresh) live.set(w.id, fresh);
      const saved = snapshot?.[w.id];
      const last = saved?.github === github ? saved.pull : previous.current.get(w.id);
      const pull = withLastMergeState(fresh, last?.number === w.prNumber ? last : undefined);
      if (pull) pulls.set(w.id, pull);
      else if (titles[i].isLoading) pending.add(w.id);
    }
  });
  useLayoutEffect(() => {
    previous.current = pulls;
  });
  return { repos, pulls, live, pending };
}
