import { getDefaultPrompts } from "./prompt-settings.ts";
import { match, P } from "ts-pattern";
import type { Db } from "./db";
import { emit } from "./events.ts";
import { columns, type ReviewEntry, type Row } from "./entries.ts";
import { startJob } from "./jobs.ts";
import { nothingToSay, summaryInstructions, summaryPrompt } from "./thread-context.ts";
const linesOf = (e: ReviewEntry) =>
  match(e)
    .with({ section: P.number.select() }, (section) => `§ ${section + 1}`)
    .when(
      (e) => e.startLine === e.endLine,
      () => `${e.startLine}`,
    )
    .otherwise(() => `${e.startLine}–${e.endLine}`);

// An agent thread's Summarize as Comment: the comment it comes to, from the summary model, for the user to edit. A job
// (ADR 0038) of one item, so it is tracked and retried; the user waits on it.
export async function summarizeThread(db: Db, threadId: number): Promise<string> {
  const thread = await db
    .selectFrom("entries")
    .select(columns)
    .where((eb) => eb.or([eb("id", "=", threadId), eb("parent_id", "=", threadId)]))
    .orderBy("id")
    .execute();
  const root = thread[0];
  if (!root) throw new Error("The thread is gone");
  const prompts = await getDefaultPrompts(db);
  let comment: string | null = null;
  const done = new Promise<void>((resolve) =>
    startJob<Row>(db, {
      kind: "conclusions",
      workspaceId: root.workspaceId,
      why: "comment",
      base: "",
      head: "",
      total: 1,
      reused: 0,
      items: [root],
      name: (e) =>
        `${e.path ?? "View"}:${linesOf({ ...e, state: "current", shown: true, now: null })}`,
      batches: (items) => [items],
      ask: async (items, ask) => {
        const text = (
          await ask(summaryPrompt(root, thread, prompts.review.value), summaryInstructions, items)
        ).trim();
        // "" saves as nothing to say, distinct from no answer, which is asked again.
        return new Map(text ? [[root, text === nothingToSay ? "" : text]] : []);
      },
      save: async (_, text) => void (comment = text),
      settled: () => resolve(),
    }).catch(() => resolve()),
  );
  await done;
  if (comment === null)
    throw new Error("The summary model wrote nothing. Try summarizing the thread again.");
  // "": the thread leaves nothing for the PR's author.
  return comment;
}

// A new comment thread on the lines or passage of another thread: what Summarize as Comment adds. Resolves with its id.
export async function addCommentAt(db: Db, threadId: number, body: string): Promise<number> {
  if (!body.trim()) throw new Error("A comment needs text");
  const root = await db
    .selectFrom("entries")
    .selectAll()
    .where("id", "=", threadId)
    .executeTakeFirstOrThrow();
  const added = await db
    .insertInto("entries")
    .values({
      workspace_id: root.workspace_id,
      kind: "note",
      body: body.trim(),
      parent_id: null,
      view_id: root.view_id,
      path: root.path,
      side: root.side,
      start_line: root.start_line,
      end_line: root.end_line,
      code: root.code,
      base: root.base,
      head: root.head,
      revision: root.revision,
      section: root.section,
      quote_at: root.quote_at,
      created_at: new Date().toISOString(),
    })
    .returning("id")
    .executeTakeFirstOrThrow();
  emit({ workspaceId: root.workspace_id, what: "entries" });
  return added.id;
}
