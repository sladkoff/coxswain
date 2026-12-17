import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequestTitle } from "../../core/github";
import { workspacePrColor, workspacePrSymbol } from "./workspace-pr-color.ts";

test("open PRs keep their approval checkmark independently of mergeability", () => {
  const open: PullRequestTitle = {
    id: "PR1",
    head: "head",
    viewer: "me",
    viewerApproved: false,
    number: 1,
    headRef: "feature",
    title: "PR",
    requestedAt: null,
    mergeState: "CLEAN",
    reviewDecision: null,
    pending: false,
    author: "review-author",
    state: "open",
    draft: false,
    approved: false,
    conflicting: false,
    failing: false,
  };
  assert.equal(workspacePrColor(open), "#22c55e");
  assert.equal(workspacePrSymbol({ ...open, conflicting: true }), "exclamationmark.square.fill");
  assert.equal(workspacePrSymbol(open), "arrow.triangle.branch");
  for (const pull of [
    { ...open, approved: true },
    { ...open, approved: true, mergeState: "UNSTABLE", pending: true },
    { ...open, approved: true, failing: true },
    { ...open, approved: true, conflicting: true },
    { ...open, viewerApproved: true, mergeState: "BLOCKED", reviewDecision: "REVIEW_REQUIRED" },
  ] as const) {
    assert.equal(workspacePrSymbol(pull), "checkmark.square.fill");
    assert.equal(workspacePrColor(pull), "#22c55e");
  }
  assert.equal(
    workspacePrSymbol({ ...open, state: "merged", approved: true }),
    "arrow.triangle.merge",
  );
  assert.equal(workspacePrColor({ ...open, conflicting: true }), "#fb923c");
  assert.equal(workspacePrColor({ ...open, failing: true }), "#fb923c");
  assert.equal(workspacePrColor({ ...open, state: "merged", failing: true }), "#c084fc");
  assert.equal(workspacePrColor({ ...open, state: "closed" }), "#f87171");
});
