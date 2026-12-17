import { match } from "ts-pattern";
import type { PullRequest, PullRequestTitle } from "../../core/github";
import type { Workspace } from "../../core/workspaces";
import type { QueueFilter, QueueSort } from "../../shared/ui-preferences";

// GitHub also reports BLOCKED for a missing review. UNSTABLE can mean optional checks failed.
export function blockedBeyondReview(p: PullRequestTitle | undefined) {
  if (p?.state !== "open") return false;
  if (p.conflicting || p.draft) return true;
  return match(p.mergeState)
    .with("DIRTY", "DRAFT", "BEHIND", () => true)
    .with(
      "BLOCKED",
      () =>
        p.failing ||
        p.pending ||
        (p.reviewDecision !== "REVIEW_REQUIRED" && p.reviewDecision !== "CHANGES_REQUESTED"),
    )
    .with("CLEAN", "HAS_HOOKS", "UNKNOWN", "UNSTABLE", () => false)
    .exhaustive(() => false);
}

// Keep only the merge result. Reviews, checks and PR state may have changed independently.
export function withLastMergeState(
  fresh: PullRequestTitle | undefined,
  last: PullRequestTitle | undefined,
) {
  if (
    fresh?.state === "open" &&
    fresh.mergeState === "UNKNOWN" &&
    last?.state === "open" &&
    last.head === fresh.head &&
    last.id === fresh.id &&
    last.mergeState !== "UNKNOWN"
  ) {
    return {
      ...fresh,
      mergeState: last.mergeState,
      conflicting: fresh.conflicting || last.conflicting,
    };
  }
  return fresh ?? last;
}

export function mergeLabel(p: PullRequestTitle) {
  return match(p)
    .with({ state: "merged" }, () => "Merged")
    .with({ state: "closed" }, () => "Closed")
    .with({ conflicting: true }, { mergeState: "DIRTY" }, () => "Merge conflicts")
    .with({ failing: true }, () => "Checks failed")
    .with({ draft: true }, { mergeState: "DRAFT" }, () => "Draft")
    .with({ mergeState: "BEHIND" }, () => "Update branch")
    .with({ reviewDecision: "CHANGES_REQUESTED" }, () => "Changes requested")
    .with({ pending: true }, () => "Checks pending")
    .with({ reviewDecision: "REVIEW_REQUIRED" }, () => "Review required")
    .with({ mergeState: "UNKNOWN" }, () => (p.approved ? "Approved" : "Checking…"))
    .with({ mergeState: "BLOCKED" }, () => "Merge blocked")
    .with({ mergeState: "CLEAN" }, () => (p.approved ? "Approved · Mergeable" : "Mergeable"))
    .otherwise(() => (p.approved ? "Approved" : "Open"));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
export function queueRows(
  workspaces: Workspace[],
  pullsByWorkspace: Map<number, PullRequestTitle>,
  projectNames: Map<number, string>,
  sort: QueueSort,
  descending: boolean,
  search: string,
  filter: QueueFilter,
  pending?: Set<number>,
) {
  const query = search.trim().toLowerCase();
  return workspaces
    .flatMap((w) => {
      const pull = pullsByWorkspace.get(w.id);
      if (
        filter !== "All workspaces" &&
        blockedBeyondReview(pull) !== (filter === "Blocked PRs only")
      )
        return [];
      const repo = projectNames.get(w.projectId);
      const title = pull?.title ?? w.branch ?? `PR #${w.prNumber}`;
      const fallback = match(w.prNumber)
        .with(null, () => "Branch")
        .when(
          () => pending?.has(w.id) === true,
          () => "Checking…",
        )
        .otherwise(() => "Status unavailable");
      const label = pull ? mergeLabel(pull) : fallback;
      const meta = [
        w.prNumber !== null && `#${w.prNumber}`,
        repo,
        pull?.author && `@${pull.author}`,
      ]
        .filter(Boolean)
        .join(" · ");
      if (
        query &&
        ![title, meta, w.branch, pull?.headRef, label].join(" ").toLowerCase().includes(query)
      )
        return [];
      const key = match(sort)
        .with("Review requested", () => pull?.requestedAt)
        .with("PR number", () => w.prNumber?.toString())
        .with("Title", () => title)
        .with("Author", () => pull?.author)
        .exhaustive();
      return [{ workspace: w, pull, title, meta, label, key }];
    })
    .sort((a, b) => {
      if (!a.key || !b.key) return Number(!!b.key) - Number(!!a.key);
      return collator.compare(a.key, b.key) * (descending ? -1 : 1);
    });
}

export function otherPulls(
  repo: string,
  pulls: PullRequest[],
  queued: Set<number>,
  search: string,
) {
  const query = search.trim().toLowerCase();
  return pulls.filter(
    (p) =>
      !queued.has(p.number) &&
      `${repo}#${p.number} ${p.title} @${p.author ?? ""} ${p.headRef}`
        .toLowerCase()
        .includes(query),
  );
}
