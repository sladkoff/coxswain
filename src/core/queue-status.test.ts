import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "./db.ts";
import { onEvent } from "./events.ts";
import type { PullRequestTitle } from "./github.ts";
import { getQueueSnapshot, saveQueueStatus } from "./queue-status.ts";
import { openPullRequestWorkspace, removeWorkspace } from "./workspaces.ts";

test("queue status survives restart, not workspace removal or a different repository", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "coxswain-queue-"));
  const path = join(dir, "queue.db");
  let db = openDatabase(path);
  t.after(async () => {
    await db.destroy();
    rmSync(dir, { recursive: true, force: true });
  });
  const pull: PullRequestTitle = {
    id: "PR7",
    number: 7,
    head: "sha",
    headRef: "topic",
    viewer: "me",
    viewerApproved: false,
    title: "Fix",
    author: "ana",
    state: "open",
    draft: false,
    approved: false,
    conflicting: true,
    failing: false,
    pending: false,
    mergeState: "DIRTY",
    reviewDecision: null,
    requestedAt: null,
  };
  for (const id of [1, 2]) {
    await db
      .insertInto("projects")
      .values({ id, github: `org/repo${id}`, name: `repo${id}`, last_opened_at: "" })
      .execute();
    await openPullRequestWorkspace(db, id, 7, "topic");
  }
  let changes = 0;
  t.after(
    onEvent((e) => {
      if (e.what === "queue-status") changes++;
    }),
  );
  await saveQueueStatus(db, "org/repo1", [pull]);
  await saveQueueStatus(db, "org/repo1", [pull]);
  await saveQueueStatus(db, "org/repo1", [{ ...pull, mergeState: "UNKNOWN", conflicting: false }]);
  assert.equal(changes, 1);
  await db.destroy();
  db = openDatabase(path);
  assert.deepEqual(await getQueueSnapshot(db), { 1: { github: "org/repo1", pull } });
  await removeWorkspace(db, 1);
  await saveQueueStatus(db, "org/repo1", [pull]);
  assert.deepEqual(await getQueueSnapshot(db), {});
});
