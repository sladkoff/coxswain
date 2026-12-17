import { match } from "ts-pattern";
import type { PullRequestTitle } from "../../core/github";

export function workspacePrColor(pull: PullRequestTitle | undefined): string {
  return match(pull)
    .with({ state: "merged" }, () => "#c084fc")
    .with({ state: "closed" }, () => "#f87171")
    .with({ approved: true }, { viewerApproved: true }, () => "#22c55e")
    .with({ conflicting: true }, { failing: true }, () => "#fb923c")
    .with({ draft: true }, { mergeState: "DRAFT" }, () => "#939393")
    .with({ pending: true }, { mergeState: "UNKNOWN" }, () => "#939393")
    .with(
      { mergeState: "BEHIND" },
      { mergeState: "DIRTY" },
      { reviewDecision: "CHANGES_REQUESTED" },
      () => "#fb923c",
    )
    .with({ reviewDecision: "REVIEW_REQUIRED" }, () => "#22c55e")
    .with({ mergeState: "BLOCKED" }, () => "#fb923c")
    .otherwise(() => "#22c55e");
}

export function workspacePrSymbol(pull: PullRequestTitle | undefined): string {
  return match(pull)
    .with({ state: "merged" }, () => "arrow.triangle.merge")
    .with({ state: "closed" }, () => "arrow.triangle.branch")
    .with({ approved: true }, { viewerApproved: true }, () => "checkmark.square.fill")
    .with({ conflicting: true }, () => "exclamationmark.square.fill")
    .otherwise(() => "arrow.triangle.branch");
}
