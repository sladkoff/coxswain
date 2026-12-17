import type { CanvasSearch } from "./router";
import { core, queryClient } from "./queries.ts";

// Start the first cards as soon as the pinned file list arrives. The canvas loads entries and
// review state concurrently, and owns errors and retries for these shared queries.
export async function prepareGuide(workspaceId: number, destination: CanvasSearch) {
  if (
    destination.view === "diffs" ||
    destination.view === "files" ||
    destination.pr ||
    destination.commit ||
    destination.scope ||
    destination.viewId === null
  )
    return;
  const guide = (await queryClient.fetchQuery(core("listViews", workspaceId)))[0];
  if (!guide) return;
  const changed = await queryClient.fetchQuery(
    core("listChangedFiles", workspaceId, guide.base, guide.head),
  );
  if (changed.status !== "ok") return;
  const files = new Map(changed.files.map((file) => [file.path, file]));
  const first = guide.sections
    .flatMap((section) => section.parts.filter((part) => part.kind !== "prose"))
    .slice(0, 2);
  await Promise.all(
    first.flatMap((part) => {
      const file = files.get(part.path);
      return [
        ...(part.kind === "diff" && file && file.status !== "added"
          ? [
              queryClient.fetchQuery(
                core("readFileAt", workspaceId, guide.base, file.previousPath ?? part.path),
              ),
            ]
          : []),
        ...(part.kind === "file" || file?.status !== "deleted"
          ? [queryClient.fetchQuery(core("readFileAt", workspaceId, guide.head, part.path))]
          : []),
      ];
    }),
  );
}
