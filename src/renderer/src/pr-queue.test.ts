import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestTitle } from "../../core/github";
import { mergeLabel, otherPulls, queueRows, withLastMergeState } from "./pr-queue.ts";

const open: PullRequestTitle = {
  id: "PR10",
  head: "head",
  viewer: "me",
  viewerApproved: false,
  number: 10,
  headRef: "cache-fix",
  title: "Fix caching",
  author: "Lee",
  state: "open",
  draft: false,
  approved: true,
  conflicting: false,
  failing: false,
  pending: false,
  mergeState: "CLEAN",
  reviewDecision: "APPROVED",
  requestedAt: "2026-12-15T07:30:00Z",
};
test("queue uses personal request order, keeps undated rows last and filters without closing", () => {
  const workspaces = [null, 2, 10, 9].map((prNumber, id) => ({
    id,
    prNumber,
    projectId: 1,
    branch: `topic-${id}`,
    baseBranch: null,
    lastOpenedAt: "",
  }));
  const pulls = new Map<number, PullRequestTitle>([
    [2, open],
    [1, { ...open, number: 2, title: "Tests", author: null, requestedAt: "2026-12-15T08:30:00Z" }],
    [3, { ...open, number: 9, state: "merged", requestedAt: null }],
  ]);
  const numbers = (...args: ["Review requested" | "PR number", boolean, string]) =>
    queueRows(workspaces, pulls, new Map([[1, "org/app"]]), ...args, "All workspaces").map(
      (r) => r.workspace.prNumber,
    );
  assert.deepEqual(numbers("Review requested", false, ""), [10, 2, null, 9]);
  assert.deepEqual(numbers("Review requested", true, ""), [2, 10, null, 9]);
  assert.deepEqual(numbers("PR number", false, ""), [2, 9, 10, null]);
  assert.deepEqual(numbers("PR number", true, " @lee "), [10, 9]);
  assert.deepEqual(numbers("PR number", false, "#2"), [2]);
  assert.deepEqual(numbers("PR number", false, "TOPIC-0"), [null]);
  assert.deepEqual(numbers("PR number", false, "org/APP"), [2, 9, 10, null]);
});
test("queue separates merge blockers from review-only and unknown states without losing branches", () => {
  const review = {
    ...open,
    approved: false,
    mergeState: "BLOCKED",
    reviewDecision: "REVIEW_REQUIRED",
  } as const;
  const pulls: PullRequestTitle[] = [
    review,
    { ...review, conflicting: true },
    { ...review, pending: true },
    { ...review, failing: true },
    { ...open, mergeState: "BEHIND" },
    { ...open, draft: true },
    { ...open, mergeState: "BLOCKED" },
    { ...open, mergeState: "UNKNOWN" },
    { ...open, mergeState: "UNSTABLE", failing: true },
    { ...open, state: "merged", conflicting: true },
    { ...review, reviewDecision: "CHANGES_REQUESTED" },
    open,
  ];
  const byId = new Map(pulls.map((p, id) => [id, p]));
  const workspaces = [...pulls, undefined].map((p, id) => ({
    id,
    projectId: 1,
    prNumber: p ? id : null,
    branch: "topic",
    baseBranch: null,
    lastOpenedAt: "",
  }));
  const ids = (filter: "Hide blocked PRs" | "Blocked PRs only", search = "") =>
    queueRows(workspaces, byId, new Map(), "PR number", false, search, filter).map(
      (r) => r.workspace.id,
    );
  assert.deepEqual(ids("Blocked PRs only"), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(ids("Hide blocked PRs"), [0, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(ids("Blocked PRs only", "checks failed"), [3]);
});
test("repository results exclude only already queued PRs from that repository", () => {
  const pull = { ...open, updatedAt: "2026-12-15" };
  assert.deepEqual(otherPulls("org/api", [pull], new Set([10]), "#10"), []);
  for (const q of ["org/web#10", "@LEE", "cache-fix", "caching"])
    assert.deepEqual(otherPulls("org/web", [pull], new Set(), q), [pull]);
});
test("approval never implies mergeability with blockers or missing GitHub status", () => {
  assert.equal(mergeLabel(open), "Approved · Mergeable");
  assert.equal(mergeLabel({ ...open, conflicting: true }), "Merge conflicts");
  assert.equal(mergeLabel({ ...open, failing: true }), "Checks failed");
  assert.equal(mergeLabel({ ...open, mergeState: "BLOCKED" }), "Merge blocked");
  assert.equal(mergeLabel({ ...open, mergeState: "UNKNOWN" }), "Approved");
  assert.equal(mergeLabel({ ...open, state: "merged", failing: true }), "Merged");
});

test("a previous merge result applies only to the same open PR and commit", () => {
  const checking = {
    ...open,
    mergeState: "UNKNOWN",
    approved: false,
    reviewDecision: null,
  } as const;
  assert.equal(mergeLabel(checking), "Checking…");
  assert.equal(mergeLabel({ ...checking, reviewDecision: "REVIEW_REQUIRED" }), "Review required");
  assert.deepEqual(withLastMergeState(checking, open), { ...checking, mergeState: "CLEAN" });
  assert.equal(withLastMergeState(checking, { ...open, head: "old" }), checking);
  assert.equal(withLastMergeState(checking, { ...open, id: "other" }), checking);
  assert.equal(withLastMergeState(checking, { ...open, state: "merged" }), checking);
  assert.equal(withLastMergeState({ ...checking, failing: true }, open)?.failing, true);
});
