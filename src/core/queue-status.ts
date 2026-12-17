import { setTimeout as delay } from "node:timers/promises";
import { sql } from "kysely";
import type { Db } from "./db";
import { emit } from "./events.ts";
import { listPullRequestTitles, type PullRequestTitle } from "./github.ts";

export async function getQueueSnapshot(
  db: Db,
): Promise<Record<number, { github: string; pull: PullRequestTitle }>> {
  const rows = await db
    .selectFrom("settings")
    .selectAll()
    .where("key", "like", "queue.status.%")
    .execute();
  return Object.fromEntries(
    rows.map((row) => [row.key.slice("queue.status.".length), JSON.parse(row.value)]),
  );
}

export async function saveQueueStatus(db: Db, github: string, pulls: PullRequestTitle[]) {
  const known = new Map(
    pulls.filter((p) => p.state !== "open" || p.mergeState !== "UNKNOWN").map((p) => [p.number, p]),
  );
  if (!known.size) return;
  // Look up membership inside the transaction: closing a workspace during a fetch must not recreate its snapshot.
  const changed = await db.transaction().execute(async (tx) => {
    const rows = await tx
      .selectFrom("workspaces")
      .innerJoin("projects", "projects.id", "workspaces.project_id")
      .select(["workspaces.id", "pr_number"])
      .where("github", "=", github)
      .where("pr_number", "in", [...known.keys()])
      .execute();
    const values = rows.flatMap(({ id, pr_number }) => {
      const pull = pr_number !== null && known.get(pr_number);
      return pull ? [{ key: `queue.status.${id}`, value: JSON.stringify({ github, pull }) }] : [];
    });
    if (!values.length) return false;
    const result = await tx
      .insertInto("settings")
      .values(values)
      .onConflict((oc) =>
        oc
          .column("key")
          .doUpdateSet({ value: sql<string>`excluded.value` })
          .where(sql<boolean>`settings.value <> excluded.value`),
      )
      .executeTakeFirst();
    return !!result.numInsertedOrUpdatedRows;
  });
  if (changed) emit({ what: "queue-status" });
}

export async function readQueueStatus(
  db: Db,
  owner: string,
  name: string,
  numbers: number[],
  recheckOf?: number,
) {
  if (recheckOf) await delay(Math.max(0, recheckOf + 3000 - Date.now()));
  const result = await listPullRequestTitles(owner, name, numbers);
  if (result.status === "ok") await saveQueueStatus(db, `${owner}/${name}`, result.pulls);
  return result;
}
