import { sql } from "kysely";
import type { Db } from "./db";
import { emit } from "./events.ts";

// A workspace is a unit of work in a project (ADR 0028): a PR, or a branch started in coxswain, which gets a PR once
// one is opened for it. Its worktree's path follows from its project and its branch or PR number (git.ts
// worktreePath), so it isn't stored.
// branch, baseBranch: set for a workspace started on a branch, kept once it has a PR. A PR's branch comes from GitHub.
export type Workspace = {
  id: number;
  projectId: number;
  prNumber: number | null;
  branch: string | null;
  baseBranch: string | null;
  lastOpenedAt: string;
};

const columns = [
  "id",
  "project_id as projectId",
  "pr_number as prNumber",
  "branch",
  "base_branch as baseBranch",
  "last_opened_at as lastOpenedAt",
] as const;

// In the order they were added, so icons don't move; the most recently opened one is current.
export function listWorkspaces(db: Db, projectId: number): Promise<Workspace[]> {
  return db
    .selectFrom("workspaces")
    .select(columns)
    .where("project_id", "=", projectId)
    .orderBy("id")
    .execute();
}

const now = () => new Date().toISOString();

// SQLite can reuse a deleted rowid. Router history and outstanding agent work still carry that ID.
export const nextWorkspaceId = sql<number>`(select max(coalesce(max(id), 0),
  coalesce((select cast(value as integer) from settings where key = 'workspace.last-removed'), 0)) + 1 from workspaces)`;

// Makes a workspace the current one.
export async function openWorkspace(db: Db, workspaceId: number): Promise<void> {
  // A workspace hidden by an earlier version can still be opened from the palette.
  await db.deleteFrom("settings").where("key", "=", tabKey(workspaceId)).execute();
  await db
    .updateTable("workspaces")
    .set({ last_opened_at: now() })
    .where("id", "=", workspaceId)
    .execute();
  emit({ what: "workspaces" });
}

// Adds the PR's workspace if it's new, and makes it the current one. A workspace on the PR's head branch becomes the
// PR's, so its worktree isn't taken from it.
export async function openPullRequestWorkspace(
  db: Db,
  projectId: number,
  prNumber: number,
  headRef: string,
): Promise<Workspace> {
  await db
    .deleteFrom("settings")
    .where("key", "=", dismissedPullRequestKey(projectId, prNumber))
    .execute();
  const onBranch = await db
    .updateTable("workspaces")
    .set({ pr_number: prNumber, last_opened_at: now() })
    .where("project_id", "=", projectId)
    .where("branch", "=", headRef)
    .where("pr_number", "is", null)
    .returning(columns)
    .executeTakeFirst();
  const workspace =
    onBranch ??
    (await db
      .insertInto("workspaces")
      .values({
        id: nextWorkspaceId,
        project_id: projectId,
        pr_number: prNumber,
        last_opened_at: now(),
      })
      .onConflict((oc) =>
        oc
          .columns(["project_id", "pr_number"])
          .doUpdateSet((eb) => ({ last_opened_at: eb.ref("excluded.last_opened_at") })),
      )
      .returning(columns)
      .executeTakeFirstOrThrow());
  emit({ what: "workspaces" });
  return workspace;
}

// Git's rules for a branch name (git check-ref-format --branch), the ones a typed name breaks; and a name git can't
// take for an option. Both come from the user, and go to git as arguments.
export function branchNameProblem(name: string): string | null {
  if (!name) return "Give the branch a name";
  const control = [...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  if (control || name === "@" || /[\s~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\.lock$|\/\./.test(name))
    return `“${name}” isn't a valid branch name`;
  return null;
}

// Adds a workspace on a branch, new or already on GitHub, and makes it the current one. Its worktree branches off
// baseBranch when it's opened, unless the branch exists (git.ts openWorktree).
export async function openBranchWorkspace(
  db: Db,
  projectId: number,
  branch: string,
  baseBranch: string,
): Promise<Workspace> {
  const problem =
    branchNameProblem(branch) ??
    branchNameProblem(baseBranch) ??
    (branch === baseBranch ? "The branch must differ from the one it starts from" : null);
  if (problem) throw new Error(problem);
  const workspace = await db
    .insertInto("workspaces")
    .values({
      id: nextWorkspaceId,
      project_id: projectId,
      branch,
      base_branch: baseBranch,
      last_opened_at: now(),
    })
    .onConflict((oc) =>
      oc
        .columns(["project_id", "branch"])
        .doUpdateSet((eb) => ({ last_opened_at: eb.ref("excluded.last_opened_at") })),
    )
    .returning(columns)
    .executeTakeFirstOrThrow();
  emit({ what: "workspaces" });
  return workspace;
}

// A branch workspace's PR, once one is opened for its branch (here or on GitHub).
export async function setWorkspacePullRequest(db: Db, workspaceId: number, prNumber: number) {
  await db
    .updateTable("workspaces")
    .set({ pr_number: prNumber })
    .where("id", "=", workspaceId)
    .execute();
  emit({ what: "workspaces" });
}

// The repository a workspace is about, and its PR or branch.
export async function getWorkspaceRepo(db: Db, workspaceId: number) {
  const row = await db
    .selectFrom("workspaces as w")
    .innerJoin("projects as p", "p.id", "w.project_id")
    .select([
      "p.id as projectId",
      "p.name",
      "p.path",
      "p.github",
      "w.pr_number as prNumber",
      "w.branch",
      "w.base_branch as baseBranch",
    ])
    .where("w.id", "=", workspaceId)
    .executeTakeFirst();
  if (!row) throw new Error(`No workspace ${workspaceId}`);
  return row;
}

// A closed PR must not immediately return through review discovery.
export const dismissedPullRequestKey = (projectId: number, prNumber: number) =>
  `review-request.dismissed.${projectId}.${prNumber}`;

export async function removeWorkspace(db: Db, workspaceId: number): Promise<void> {
  await db.transaction().execute(async (db) => {
    const workspace = await db
      .selectFrom("workspaces")
      .select(["project_id", "pr_number"])
      .where("id", "=", workspaceId)
      .executeTakeFirst();
    if (workspace?.pr_number != null) {
      await db
        .insertInto("settings")
        .values({
          key: dismissedPullRequestKey(workspace.project_id, workspace.pr_number),
          value: "true",
        })
        .onConflict((oc) => oc.column("key").doNothing())
        .execute();
    }
    await db
      .insertInto("settings")
      .values({ key: "workspace.last-removed", value: String(workspaceId) })
      .onConflict((oc) =>
        oc
          .column("key")
          .doUpdateSet({ value: sql<string>`max(cast(value as integer), ${workspaceId})` }),
      )
      .execute();
    await db
      .deleteFrom("settings")
      .where("key", "in", [
        tabKey(workspaceId),
        `queue.status.${workspaceId}`,
        `workspace.auto-update.${workspaceId}`,
        `guides.instructions.${workspaceId}`,
        `review.change-baselines.${workspaceId}`,
      ])
      .execute();
    await db.deleteFrom("workspaces").where("id", "=", workspaceId).execute();
  });
  emit({ what: "workspaces" });
}

// Only earlier versions closed a tab without deleting the workspace.
const tabKey = (id: number) => `workspace-tab.closed.${id}`;
export async function getClosedWorkspaceTabs(db: Db): Promise<number[]> {
  const rows = await db
    .selectFrom("settings")
    .select("key")
    .where("key", "like", "workspace-tab.closed.%")
    .execute();
  return rows.flatMap(({ key }) => {
    const suffix = key.slice("workspace-tab.closed.".length);
    return /^\d+$/.test(suffix) ? [Number(suffix)] : [];
  });
}

// Workspace-specific preferences survive restarts; absence means the default is enabled.
export async function getAutoUpdate(db: Db, workspaceId: number): Promise<boolean> {
  const row = await db
    .selectFrom("settings")
    .select("value")
    .where("key", "=", `workspace.auto-update.${workspaceId}`)
    .executeTakeFirst();
  return row?.value !== "off";
}
export async function setAutoUpdate(db: Db, workspaceId: number, enabled: boolean): Promise<void> {
  await db
    .insertInto("settings")
    .values({ key: `workspace.auto-update.${workspaceId}`, value: enabled ? "on" : "off" })
    .onConflict((c) => c.column("key").doUpdateSet({ value: enabled ? "on" : "off" }))
    .execute();
  emit({ what: "workspaces" });
}
