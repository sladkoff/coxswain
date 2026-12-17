import { useGuideSidebar } from "./useGuideSidebar";
import { viewSections, type SectionPart } from "./view-sections";
import { StaleGuideBanner } from "./components/StaleGuideBanner";
import { isGuideStale } from "./stale-guide";
import { PreserveReviewScroll } from "./components/PreserveReviewScroll";
import { reviewSourceDestination, type ReviewSurface } from "./source-destination";
import { scrollToThread } from "./components/scroll-to-thread";
import { useUiPreferences } from "./ui-preferences";
import { setAgentPane } from "./agent-pane";
import { fileCountLabel } from "./remaining-files";
import { createGuideReadingPosition } from "./guide-reading-position";
import { orderChanges } from "./changes-order";
import { Virtualizer } from "@pierre/diffs/react";
import { match, P } from "ts-pattern";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import {
  type UIEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Commit } from "../../core/git";
import type { PullRequest } from "../../core/github";
import type { NewEntry, ReviewEntry } from "../../core/review";
import type { View } from "../../core/views";
import type { Workspace } from "../../core/workspaces";
import type { GuideOverride } from "../../core/guides";
import { GuideRunOptions } from "./components/GuideRunOptions";
import { Agents } from "./Agents";
import { FindBar } from "./FindBar";
import { activateFindPane, closeFind, nextFind, openFind } from "./find";
import { upsert } from "./ChatEntry";
import { HistoryBar, type HistoryTab, PaneBar, type PaneTab } from "./CanvasBar";
import { type Action, CommandPalette } from "./CommandPalette";
import { Commits, Turns } from "./Commits";
import { Button } from "./components/button";
import { TextArea } from "./components/field";
import {
  cancelScrollRestore,
  canvasElement,
  canvasScroller,
  restoreScroll,
  type Scroll,
} from "./components/restore-scroll";
import { ErrorText } from "./components/text";
import {
  Centered,
  Dialog,
  DialogBody,
  DialogFooter,
  Splitter,
  viewerMin,
} from "./components/layout";
import { cn, divider, muted, reviewCard, reviewGutter } from "./components/styles";
import { prepareGuide } from "./prepare-guide";
import { RetainedCanvas } from "./components/RetainedCanvas";
import { RetainedNavigator } from "./Navigator";
import { botLogin } from "../../shared/guide-authors";
import { codeThemeOptions } from "../../shared/code-themes";
import { Sections } from "./Sections";
import { NewWorkspace } from "./NewWorkspace";
import { Onboarding } from "./Onboarding";
import { ProjectBrowser, Projects } from "./Projects";
import {
  defaultViewId,
  reviewFileLocation,
  threadLocation,
  type CanvasSearch,
} from "./canvas-state";
import { core, markReviewed as mark, queryClient } from "./queries";
import { Settings } from "./Settings";
import { projectLabel, workspaceLabel, threadAuthor } from "./format";
import { Setup } from "./Setup";
import { usePullRequest } from "./usePullRequest";
import { SpinnerIcon } from "./components/icons";
import { ProseThreads } from "./ProseThreads";
import { PullRequestPanel } from "./PullRequest";
import { ViewProse, ViewSectionHeader } from "./ViewSection";
import { GuideExplanation } from "./components/GuideExplanation";
import { openedPath, type Opened, type Turn, Viewer } from "./Viewer";
import { WorkspaceBar } from "./WorkspaceBar";
import { PrQueue } from "./PrQueue";
import { queueRows } from "./pr-queue";
import { useQueuePulls } from "./useQueuePulls";
import { FileTabs } from "./FileTabs";
import { closeEditorFile, fileTabsOf, openEditorFile } from "./file-tabs";

// Stable empty lists: a new [] each render would redraw the memoised Viewers.
const noEntries: ReviewEntry[] = [];
const noPaths: string[] = [];
const noViews: View[] = [];

export function App() {
  const router = useRouter();
  const navigate = useNavigate();
  const location = useLocation();
  const search = useSearch({ from: "__root__" });
  const workspaceLocations = useRef(new Map<number, CanvasSearch>());
  const [screen, setScreen] = useState<
    "main" | "projects" | "projects-add-local" | "projects-create" | "new-workspace"
  >("main");
  const [settingsTabOpen, setSettingsTabOpen] = useState(false);
  const openAppSettings = () => {
    setSettingsTabOpen(true);
    setScreen("main");
    void navigate({ to: "/", search: (before) => ({ ...before, settings: true }) });
  };
  const closeSettings = () => {
    setSettingsTabOpen(false);
    void navigate({ to: "/", search: (before) => ({ ...before, settings: undefined }) });
  };
  const close = () => setScreen("main");

  const setup = useQuery(core("checkSetup"));
  const projects = useQuery(core("listProjects")).data;
  const projectLists = useQueries({
    queries: (projects ?? []).map((p) => core("listWorkspaces", p.id)),
  });
  const allWorkspaces = projectLists.flatMap((q) => q.data ?? []).sort((a, b) => a.id - b.id);
  const targetProject = allWorkspaces.find((w) => w.id === search.ws)?.projectId ?? search.project;
  const current = projects?.find((p) => p.id === targetProject) ?? projects?.[0];
  const selectProject = (id: number) => {
    tabRequest.current++;
    close();
    return navigate({ to: "/", search: { project: id } });
  };

  const preference = useUiPreferences();
  const [leftWidth, setLeftWidth] = preference("leftWidth");
  const [agentsWidth, setAgentsWidth] = preference("agentsWidth");
  // Chat is secondary to the canvas, collapsed by default; an explicit choice survives restarts.
  const agentsOpen = useQuery(core("getAgentPaneOpen")).data ?? false;
  const setAgentsOpen = (open: boolean) => {
    queryClient.setQueryData(core("getAgentPaneOpen").queryKey, open);
    void window.coxswain.setAgentPaneOpen(open);
  };
  // The pane on the left of the canvas, under its own bar: the Navigator on top, the commits or the agent turns below.
  // Starts open, with history collapsed to its bar at the pane’s bottom.
  const [paneOpen, setPaneOpen] = preference("paneOpen");
  const [history, setHistory] = preference("history");
  const [historyOpen, setHistoryOpen] = preference("historyOpen");
  const [groupChanges, setGroupChanges] = preference("groupChanges");
  const [guideDescriptionPosition, setGuideDescriptionPosition] = preference(
    "guideDescriptionPosition",
  );
  const [historyHeight, setHistoryHeight] = preference("historyHeight");
  const [guideOptions, setGuideOptions] = preference("guideOptions");
  useEffect(() => {
    if (agentsOpen) activateFindPane("chat");
  }, [agentsOpen]);

  const showHistory = (t: HistoryTab) => {
    pickPaneTab("diffs");
    setHistory(t);
    setHistoryOpen(true);
    setPaneOpen(true);
  };
  // ⌘B-like toggle for Commits or Turns: hides the bottom half if it already shows them.
  const toggleHistory = (t: HistoryTab) =>
    paneOpen && historyOpen && history === t ? setHistoryOpen(false) : showHistory(t);

  const [viewSettings, setViewSettings] = preference("viewSettings");
  // Settings the palette toggles; the Settings screen and menus change them too.
  const appearance = useQuery(core("getAppearance")).data;
  const softDark = useQuery(core("getSoftDark")).data;
  const codeTheme = useQuery(core("getCodeTheme")).data;
  const autoReview = useQuery(core("getAutoReviewWorkspaces")).data;
  const commentToAgent = useQuery(core("getCommentToAgent")).data;
  const postComments = useQuery(core("getPostComments")).data;
  const workspaces = allWorkspaces.filter((w) => w.projectId === current?.id);
  const closedTabQuery = useQuery(core("getClosedWorkspaceTabs"));
  const [closing, setClosing] = useState(new Set<number>());
  const closedTabs = new Set([...(closedTabQuery.data ?? []), ...closing]);
  const handledMerges = useRef(new Set<number>());
  const queued = closedTabQuery.data ? allWorkspaces.filter((w) => !closedTabs.has(w.id)) : [];
  const openWorkspaces = queued.filter((w) => w.projectId === current?.id);
  const latestWorkspace = openWorkspaces.reduce<Workspace | undefined>(
    (latest, w) =>
      w.lastOpenedAt === "1970-01-01T00:00:00.000Z"
        ? latest
        : !latest || w.lastOpenedAt > latest.lastOpenedAt
          ? w
          : latest,
    undefined,
  );
  // Closing a row must not select the startup fallback before the router selects its neighbor.
  const currentWorkspace = workspaces.find((w) => w.id === search.ws) ?? latestWorkspace;
  const [queueOpen, setQueueOpen] = preference("queueOpen");
  const [queueWidth, setQueueWidth] = preference("queueWidth");
  const remainingWidth = viewerMin + (paneOpen ? 240 : 0) + (agentsOpen ? 240 : 0);
  const [queueSearch, setQueueSearch] = useState("");
  useEffect(() => setQueueSearch(""), [queueOpen]);
  const { repos, pulls, live, pending } = useQueuePulls(projects ?? [], queued);
  const [autoClose] = preference("autoCloseMerged");
  const merged = new Set<number>();
  if (autoClose) {
    for (const [id, pull] of live)
      if (pull.state === "merged" && !handledMerges.current.has(id)) merged.add(id);
  }
  const projectNames = new Map(projects?.map((p) => [p.id, p.github ?? p.name]));
  const [queueFilter] = preference("queueFilter");
  const checkingQueue = (autoClose || queueFilter !== "All workspaces") && pending.size > 0;
  const rows = queueRows(
    checkingQueue ? queued.filter((w) => !pending.has(w.id)) : queued,
    pulls,
    projectNames,
    preference("queueSort")[0],
    preference("queueDescending")[0],
    queueSearch,
    queueFilter,
    pending,
  );
  const queue = rows.map((row) => row.workspace);
  const selectedPull = currentWorkspace && pulls.get(currentWorkspace.id);
  const workspaceTitle = selectedPull
    ? `#${selectedPull.number} · ${selectedPull.title}`
    : currentWorkspace && workspaceLabel(currentWorkspace);
  const tabRequest = useRef(0);
  const selectWorkspace = (id: number) => {
    tabRequest.current++;
    const destination = {
      ...(workspaceLocations.current.get(id) ?? { ws: id }),
      settings: undefined,
    };
    // Warm the same queries the canvas reads, without holding navigation behind file I/O.
    void prepareGuide(id, destination).catch(() => {});
    close();
    return navigate({ to: "/", search: destination });
  };
  const closeWorkspaces = async (ids: Set<number>, automatic: boolean) => {
    setClosing((before) => new Set([...before, ...ids]));
    if (currentWorkspace && ids.has(currentWorkspace.id)) {
      tabRequest.current++;
      const index = queue.findIndex((tab) => tab.id === currentWorkspace.id);
      const next =
        queue.find((tab, i) => i > index && !ids.has(tab.id)) ??
        queue.findLast((tab) => !ids.has(tab.id));
      if (next) void selectWorkspace(next.id);
      else void navigate({ to: "/", search: {} });
    }
    const errors: string[] = [];
    // Don't start dozens of git processes when enabling auto-close for an existing queue.
    for (const id of ids) {
      if (
        automatic &&
        !queryClient.getQueryData(core("getUiPreferences").queryKey)?.autoCloseMerged
      )
        break;
      try {
        await window.coxswain.removeWorkspace(id);
        // The change event's list refresh can arrive after the IPC reply. Don't flash the row again.
        const workspace = allWorkspaces.find((w) => w.id === id);
        if (workspace)
          queryClient.setQueryData(core("listWorkspaces", workspace.projectId).queryKey, (before) =>
            before?.filter((w) => w.id !== id),
          );
        workspaceLocations.current.delete(id);
      } catch (error) {
        errors.push(String(error));
      }
    }
    setClosing((before) => new Set([...before].filter((id) => !ids.has(id))));
    if (errors.length)
      await window.coxswain.showError({
        message: "Some workspaces couldn’t be closed",
        detail: errors.join("\n"),
      });
  };
  const closeWorkspaceTab = async (w: Workspace) => {
    const ok = await window.coxswain.confirm({
      message: `Close ${workspaceLabel(w)} in ${projectNames.get(w.projectId)}?`,
      detail:
        "This permanently deletes the worktree, Guides, local comments, Reviewed marks and agent sessions. Git branches and GitHub comments are unaffected.",
      action: "Close Workspace",
    });
    if (ok) await closeWorkspaces(new Set([w.id]), false);
  };
  useEffect(() => {
    if (!autoClose) {
      handledMerges.current.clear();
      return;
    }
    for (const id of merged) handledMerges.current.add(id);
    if (merged.size) void closeWorkspaces(merged, true);
  });
  const opening = async (open: Promise<Workspace>) => {
    const request = ++tabRequest.current;
    const workspace = await open;
    if (request !== tabRequest.current) return;
    // In the list at once, so it's selected; the core's change brings the rest.
    queryClient.setQueryData(core("listWorkspaces", workspace.projectId).queryKey, (before = []) =>
      before.some((w) => w.id === workspace.id)
        ? before.map((w) => (w.id === workspace.id ? workspace : w))
        : [...before, workspace],
    );
    await selectWorkspace(workspace.id);
  };
  const newPullWorkspace = async (projectId: number, p: PullRequest) => {
    try {
      await opening(window.coxswain.openPullRequestWorkspace(projectId, p.number, p.headRef));
    } catch (error) {
      await window.coxswain.showError({
        message: `Couldn’t open PR #${p.number}`,
        detail: String(error),
      });
    }
  };
  // ADR 0008: clone as soon as a project is current; opening a workspace waits for it.
  useEffect(() => {
    if (!current) return;
    if (current.id !== projects?.[0]?.id) void window.coxswain.openProject(current.id);
    void window.coxswain.cloneProject(current.id);
  }, [current?.id]);

  // The router chooses the workspace and canvas together; SQLite only supplies the startup default.
  const s: CanvasSearch =
    search.ws === currentWorkspace?.id
      ? search
      : (workspaceLocations.current.get(currentWorkspace?.id ?? 0) ?? {});
  const shown = useRef(s);
  shown.current = { ...s, ws: currentWorkspace?.id };
  // How the location last changed: a line is scrolled to only when the file is opened, not on Back or Forward.
  const lastAction = useRef("PUSH");
  useEffect(
    () => router.history.subscribe(({ action }) => void (lastAction.current = action.type)),
    [router],
  );
  const moved = lastAction.current !== "PUSH" && lastAction.current !== "REPLACE";
  // A new entry with these changes to what the canvas shows. Stable, so the memoised Viewers don't redraw.
  const show = useCallback(
    (changes: CanvasSearch, replace = false) => {
      tabRequest.current++;
      return navigate({
        to: "/",
        search: {
          ...shown.current,
          settings: undefined,
          codeLine: undefined,
          thread: undefined,
          pr: undefined,
          section: undefined,
          ...changes,
        },
        replace,
      });
    },
    [navigate],
  );
  const canBack = location.state.__TSR_index > 0;
  const canForward = location.state.__TSR_index < router.history.length - 1;
  useEffect(() => window.coxswain.setNavigation(canBack, canForward), [canBack, canForward]);
  // Initial project load (or removal of the selected workspace) uses its last opened workspace.
  useEffect(() => {
    if (currentWorkspace && search.ws !== currentWorkspace.id)
      void navigate({
        to: "/",
        search: workspaceLocations.current.get(currentWorkspace.id) ?? { ws: currentWorkspace.id },
        replace: true,
      });
  }, [currentWorkspace?.id, search.ws, moved]);
  useEffect(() => {
    if (search.ws === currentWorkspace?.id && search.ws !== undefined)
      workspaceLocations.current.set(search.ws, search);
  }, [search, currentWorkspace?.id]);
  useEffect(() => {
    if (!currentWorkspace) return;
    void window.coxswain.openWorkspace(currentWorkspace.id);
  }, [currentWorkspace?.id]);

  const view: PaneTab = s.view ?? "sections";
  const viewsQuery = useQuery({
    ...core("listViews", currentWorkspace?.id ?? 0),
    enabled: !!currentWorkspace,
  });
  const views = viewsQuery.data ?? (viewsQuery.isError ? noViews : undefined);
  const pinnedGuide =
    view === "sections" && s.viewId !== null && !s.commit && !s.scope ? views?.[0] : undefined;
  const pr = usePullRequest(currentWorkspace, view, pinnedGuide);

  // The Commits menu: one commit's diff (its parent to it) in place of all changes. Dropped when the PR's head moves.
  const commit = s.commit ?? null;
  const head = useRef<{ ws: number; head: string } | null>(null);
  useEffect(() => {
    if (!currentWorkspace || !pr.commits) return;
    const was = head.current;
    head.current = { ws: currentWorkspace.id, head: pr.commits.head };
    if (was?.ws === currentWorkspace.id && was.head !== pr.commits.head && shown.current.commit)
      void show({ commit: undefined }, true);
  }, [currentWorkspace?.id, pr.commits]);
  // The view shown on the canvas (ADR 0023, 0026), or none. The newest shows when it appears, and on opening a
  // workspace if it isn't stale. A view and a commit are both a pinned range, so picking one drops the other.
  // On opening a workspace the newest shows in place (unless one was chosen); a new view shows as an entry of its own.
  const viewId = defaultViewId(s, views, pr.snapshot, pr.snapshotReady);
  const newest = useRef<{ workspaceId: number; id: number; head?: string } | null>(null);
  useEffect(() => {
    if (!currentWorkspace || !views || !pr.commits || !pr.snapshotReady) return;
    const latest = views[0];
    const now = shown.current;
    if (newest.current?.workspaceId !== currentWorkspace.id) {
      if (now.viewId === undefined)
        void show({ viewId: defaultViewId(now, views, pr.snapshot, pr.snapshotReady) }, true);
    } else if (
      latest &&
      (latest.id !== newest.current.id || latest.head !== newest.current.head) &&
      (now.view ?? "sections") === "sections"
    ) {
      const saved = guideScrolls.current.get(currentWorkspace.id);
      if (saved) pendingGuideScroll.current = { workspaceId: currentWorkspace.id, position: saved };
      void show({ viewId: latest.id, commit: undefined, at: undefined });
    }
    newest.current = { workspaceId: currentWorkspace.id, id: latest?.id ?? 0, head: latest?.head };
  }, [currentWorkspace?.id, views, pr.commits, pr.snapshot, pr.snapshotReady]);
  const canvasView = (viewId != null && views?.find((v) => v.id === viewId)) || null;
  // Without either, the diff: all of it, or one of its layers (glossary: scope), which add up to it: what's on GitHub,
  // the commits not pushed yet, and what isn't committed (ADR 0028). Uncommitted is the live worktree, like all of it;
  // the rest are pinned ranges.
  const scope = s.scope ?? "all";
  // HEAD, and whether anything isn't committed on top of it: the Commits pane's Uncommitted changes.
  const uncommitted = useQuery({
    ...core("uncommitted", currentWorkspace?.id ?? 0),
    enabled:
      !!currentWorkspace &&
      !!pr.commits &&
      (scope === "uncommitted" ||
        scope === "unpushed" ||
        (view === "diffs" && historyOpen && history === "commits")),
  }).data;
  const committed = uncommitted?.status === "ok" ? uncommitted.head : null;
  // The range the diff shows (null: all of it, live), and what a new view is asked to cover: the commit, turn or scope
  // (null for all of the workspace's changes, also while a view shows). head null: the live worktree.
  const shownRange = match({ commit, canvasView, scope, commits: pr.commits, committed })
    .returnType<{ what: string | null; base: string; head: string | null } | null>()
    .with({ commit: P.nonNullable.select() }, (c) => ({
      what: c.turn
        ? `the agent turn "${c.subject}"`
        : `commit ${c.sha.slice(0, 7)} ("${c.subject}")`,
      base: c.parent,
      head: c.sha,
    }))
    .with({ canvasView: P.nonNullable.select() }, (v) => ({
      what: null,
      base: v.base,
      head: v.head,
    }))
    .with({ scope: "pushed", commits: P.nonNullable.select() }, (c) => ({
      what:
        currentWorkspace?.prNumber != null
          ? "the PR's changes on GitHub"
          : current?.github
            ? "the changes on GitHub"
            : "the changes pushed",
      base: c.mergeBase,
      head: c.head,
    }))
    .with({ scope: "unpushed", commits: P.nonNullable, committed: P.string }, (r) => ({
      what: "the commits not pushed yet",
      base: r.commits.head,
      head: r.committed,
    }))
    .with({ scope: "uncommitted", committed: P.string.select() }, (head) => ({
      what: "the uncommitted changes",
      base: head,
      head: null,
    }))
    .otherwise(() => null);
  const range = shownRange && { base: shownRange.base, head: shownRange.head ?? undefined };

  // The workspace's entries, as the canvas shows them (ADR 0015: current or outdated in the live diff, shown or not in
  // the range picked). An explanation or finding shows only with its view.
  const mergeBase = pr.commits?.mergeBase;
  const base = range?.base ?? mergeBase;
  const entriesQuery = useQuery({
    ...core("listEntries", currentWorkspace?.id ?? 0, mergeBase ?? "", base ?? "", range?.head),
    enabled: !!currentWorkspace && !!base && !!mergeBase,
  });
  const allEntries = entriesQuery.data;
  const entries = useMemo(() => {
    if (!allEntries) return noEntries;
    const roots = new Set(
      allEntries
        .filter(
          (entry) =>
            !entry.parentId &&
            (!entry.viewId || entry.viewId === canvasView?.id || (!canvasView && !!entry.path)),
        )
        .map((entry) => entry.id),
    );
    return allEntries.filter((entry) => roots.has(entry.parentId ?? entry.id));
  }, [allEntries, canvasView?.id]);
  const entriesByFile = useMemo(() => {
    const roots = new Map(
      entries.filter((entry) => !entry.parentId).map((entry) => [entry.id, entry.path]),
    );
    return Map.groupBy(
      entries,
      (entry) => entry.path ?? roots.get(entry.parentId ?? entry.id) ?? "",
    );
  }, [entries]);
  // Callbacks handed to the Viewers are stable (useCallback), so a memoised Viewer doesn't redraw its file diff.
  // Paths of the reviewed file diffs: the live diff's, reloaded with the changes, since a file diff that changed is no
  // longer reviewed (ADR 0014); or at a view's head, where they stay as they were.
  const reviewedBase = range?.base ?? mergeBase;
  const reviewedQuery = useQuery({
    ...core("listReviewed", currentWorkspace?.id ?? 0, reviewedBase ?? "", range?.head),
    enabled: !!currentWorkspace && !!reviewedBase && (!!pr.changed || !!canvasView),
  });
  const reviewed = reviewedQuery.data ?? noPaths;
  const changedSinceReview =
    useQuery({
      ...core("listChangedSinceReview", currentWorkspace?.id ?? 0, reviewedBase ?? "", range?.head),
      enabled: !!currentWorkspace && !!reviewedBase && (!!pr.changed || !!canvasView),
    }).data ?? noPaths;

  // Keep the live Changes count warm while Guide reads its pinned review range.
  const liveReviewedQuery = useQuery({
    ...core("listReviewed", currentWorkspace?.id ?? 0, mergeBase ?? "", undefined),
    enabled: !!currentWorkspace && !!mergeBase && !!pr.changed,
  });
  const reviewedFilesQuery = useQuery({
    ...core("listReviewed", currentWorkspace?.id ?? 0, reviewedBase ?? "", range?.head, "file"),
    enabled: !!currentWorkspace && !!canvasView && !!reviewedBase,
  });
  const reviewedFiles = reviewedFilesQuery.data ?? noPaths;
  const isReviewed = (opened: Opened) =>
    (opened.kind === "file" ? reviewedFiles : reviewed).includes(openedPath(opened));
  // Review navigation follows the rendered file order in Changes and Guide.
  const [reviewReveal, setReviewReveal] = useState<string | null>(null);
  const [fileDisclosure, setFileDisclosure] = useState<Record<string, boolean>>({});
  const disclosureKey = (path: string, kind?: "file", guide?: View) =>
    `${currentWorkspace?.id}:${guide?.id ?? viewId ?? reviewedBase}:${guide?.head ?? range?.head ?? "live"}:${kind ?? "diff"}:${path}`;
  const setFileCollapsed = (path: string, collapsed: boolean, kind?: "file", guide?: View) =>
    setFileDisclosure((before) => ({ ...before, [disclosureKey(path, kind, guide)]: collapsed }));
  const markReviewed = useCallback(
    (path: string, on: boolean, kind?: "file") => {
      if (!currentWorkspace || !reviewedBase) return;
      const scroller = canvas.current && canvasScroller(canvas.current);
      const diffs = [...(scroller?.querySelectorAll<HTMLElement>('[id^="diff:"]') ?? [])];
      const i = diffs.findIndex((el) => el.id === `diff:${path}`);
      const next = diffs.slice(i + 1).find((el) => el.dataset.reviewed !== "true");
      setFileCollapsed(path, on, kind);
      mark(currentWorkspace.id, reviewedBase, path, on, range?.head, kind);
      if (!on || i < 0 || !next || !scroller) return;
      const anchor = next;
      reviewScroll.current?.();
      const frame = requestAnimationFrame(() => {
        if (!canvas.current) return;
        reviewScroll.current = restoreScroll(canvas.current, {
          top: 0,
          anchor: anchor.id,
          offset: -(parseFloat(getComputedStyle(scroller).scrollPaddingTop) || 0),
        });
      });
      reviewScroll.current = () => cancelAnimationFrame(frame);
    },
    [currentWorkspace?.id, viewId, reviewedBase, range?.head],
  );
  // Marks all of a view section's files and file diffs, or unmarks them.
  const markSection = (files: Opened[], on: boolean) => {
    if (!currentWorkspace || !reviewedBase) return;
    for (const d of files) {
      setFileCollapsed(openedPath(d), on, d.kind === "file" ? "file" : undefined);
      if (isReviewed(d) === on) continue;
      mark(
        currentWorkspace.id,
        reviewedBase,
        openedPath(d),
        on,
        range?.head,
        d.kind === "file" ? "file" : undefined,
      );
    }
  };
  // Questions' turns by thread, kept here so they outlive the Viewer showing them. The reply streams in as chat
  // entries; once the turn ends it's an answer entry. The streamed reply stays until the next turn, so the thread
  // keeps it until the answer entry is read (#38). A tool use to approve waits in permission until answered.
  const [turns, setTurns] = useState<Record<number, Turn>>({});
  useEffect(() => {
    const offChat = window.coxswain.onQuestionChat((id, c) =>
      setTurns((t) => ({
        ...t,
        [id]: {
          running: true,
          queued: false,
          error: null,
          live: upsert(t[id]?.running ? t[id].live : [], c),
          permission: t[id]?.permission ?? null,
        },
      })),
    );
    const offQueued = window.coxswain.onQuestionQueued((id) =>
      setTurns((t) => ({
        ...t,
        [id]: { running: true, queued: true, error: null, live: [], permission: null },
      })),
    );
    const offPermission = window.coxswain.onQuestionPermission((id, permission) =>
      setTurns((t) => ({
        ...t,
        [id]: { running: true, queued: false, error: null, live: t[id]?.live ?? [], permission },
      })),
    );
    // The answer entry comes with the core's change event, just before this.
    const offEnd = window.coxswain.onQuestionEnd((id, result) =>
      setTurns((t) => ({
        ...t,
        [id]: {
          running: false,
          queued: false,
          error: result.status === "error" ? result.message : null,
          live: t[id]?.live ?? [],
          permission: null,
        },
      })),
    );
    return () => {
      offChat();
      offQueued();
      offPermission();
      offEnd();
    };
  }, []);
  const answerPermission = useCallback((threadId: number, id: string, optionId: string) => {
    window.coxswain.answerPermission(id, optionId);
    setTurns((t) => ({ ...t, [threadId]: { ...t[threadId], permission: null } }));
  }, []);
  // A new question, or a thread sent to the agent (its latest note becomes the question).
  const ask = useCallback(async (q: NewEntry | { workspaceId: number; threadId: number }) => {
    const question =
      "threadId" in q
        ? await window.coxswain.sendThread(q.workspaceId, q.threadId)
        : await window.coxswain.askQuestion(q);
    if (!question) return;
    const id = question.parentId ?? question.id;
    setTurns((t) => ({
      ...t,
      [id]: {
        running: true,
        queued: t[id]?.queued ?? false, // review:queued can come before the question
        error: null,
        live: t[id]?.running ? t[id].live : [],
        permission: t[id]?.permission ?? null,
      },
    }));
  }, []);
  // `opened` is a whole file picked in Files, shown on the canvas in place of the file diffs. Memoised: the Viewer
  // rereads when its Opened changes.
  const line = moved ? undefined : s.line;
  const opened = useMemo<Opened | null>(
    () => (s.file ? { kind: "file", path: s.file, line, commit: s.fileAt } : null),
    [s.file, line, s.fileAt],
  );
  // Each entry keeps where the canvas was scrolled, restored on Back and Forward. For the file diffs also the one at
  // the top: those above it may have been read (and grown) since, so the offset alone would land elsewhere.
  const canvas = useRef<HTMLDivElement>(null);
  const reviewScroll = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => reviewScroll.current?.(), [location.state.__TSR_key]);
  const scrolls = useRef(new Map<string, Scroll>());
  const paneScrolls = useRef(new Map<string, Scroll>());
  const lastPane = useRef<string | undefined>(undefined);
  const restoredCanvas = useRef<HTMLElement | null>(null);
  const guideScrolls = useRef(new Map<number, Scroll>());
  const pendingGuideScroll = useRef<{ workspaceId: number; position: Scroll } | null>(null);
  const scrollWorkspace = useRef<number | undefined>(undefined);
  const entry = () => router.history.location.state.__TSR_key ?? "";
  // Memoised: the Viewer rereads when its Opened changes.
  const diffs = useMemo(
    () => pr.changed?.map((file) => ({ kind: "diff" as const, file })),
    [pr.changed],
  );
  const rangeList = useQuery({
    ...core("listChangedFiles", currentWorkspace?.id ?? 0, range?.base ?? "", range?.head),
    enabled: !!currentWorkspace && !!range,
  }).data;
  // ponytail: a git error shows as no changes; show it like the Navigator's problems if it happens.
  const rangeChanged = useMemo(
    () => (rangeList ? (rangeList.status === "ok" ? rangeList.files : []) : null),
    [rangeList],
  );
  const diffPr = range ? { ...pr, changed: rangeChanged } : pr;
  const diffDiffs = useMemo(() => {
    const files = range ? rangeChanged : pr.changed;
    if (!files) return range ? undefined : diffs;
    const ordered = canvasView ? files : orderChanges(files, viewSettings.layout, groupChanges);
    return ordered.map((file) => ({ kind: "diff" as const, file }));
  }, [!!range, rangeChanged, diffs, pr.changed, !!canvasView, viewSettings.layout, groupChanges]);
  // Explicit sidebar navigation temporarily reveals only the reviewed card requested.
  const isShown = (d: Opened) =>
    viewSettings.showReviewed ||
    (reviewReveal === disclosureKey(openedPath(d), d.kind === "file" ? "file" : undefined) &&
      fileDisclosure[reviewReveal] !== true) ||
    !isReviewed(d);
  const isCollapsed = (d: Opened) =>
    fileDisclosure[disclosureKey(openedPath(d), d.kind === "file" ? "file" : undefined)] ??
    (s.at !== openedPath(d) && isReviewed(d));
  const shownDiffs = useMemo(
    () => diffDiffs?.filter(isShown),
    [diffDiffs, reviewed, viewSettings.showReviewed, reviewReveal, fileDisclosure],
  );
  const sections = useMemo(
    () => (canvasView && diffDiffs ? viewSections(canvasView, diffDiffs) : null),
    [canvasView, diffDiffs],
  );
  const guideSidebar = useGuideSidebar(
    currentWorkspace?.id,
    view === "sections" ? views?.[0] : undefined,
    mergeBase,
  );
  // Workspaces without a saved Guide still list their live/recorded-range threads.
  const guideNavigation = guideSidebar.guide
    ? guideSidebar
    : {
        guide: canvasView ?? undefined,
        sections: views ? (sections ?? []) : null,
        entries,
        changed: diffPr.changed ?? [],
        changedSinceReview,
        isReviewed,
      };
  const canvasFiles = sections?.flatMap((s) => s.files) ?? diffDiffs ?? [];
  const markGuideFile = (file: Opened, on: boolean) => {
    if (canvasView?.id === guideNavigation.guide?.id) {
      markReviewed(openedPath(file), on, file.kind === "file" ? "file" : undefined);
      return;
    }
    const guide = guideNavigation.guide;
    if (!currentWorkspace || !guide) return;
    const kind = file.kind === "file" ? "file" : undefined;
    setFileCollapsed(openedPath(file), on, kind, guide);
    mark(currentWorkspace.id, guide.base, openedPath(file), on, guide.head, kind);
  };
  // Reading position is transient, separate from the router's click destination.
  const [readingPosition] = useState(createGuideReadingPosition);
  const guideReading = useRef(new Map<string, { section: number; file?: string }>());
  const guideTracking = useRef<{ settling: boolean; timer?: ReturnType<typeof setTimeout> }>({
    settling: true,
  });
  useLayoutEffect(() => {
    // The virtualizer and scroll restoration can briefly report the old view's geometry.
    // Restore the last reading marker before paint, then ignore intermediate layout corrections.
    guideTracking.current.settling = true;
    clearTimeout(guideTracking.current.timer);
    const cached = guideReading.current.get(`${currentWorkspace?.id}:${canvasView?.id}`);
    readingPosition.set(cached && canvasView ? { viewId: canvasView.id, ...cached } : undefined);
    return () => clearTimeout(guideTracking.current.timer);
  }, [currentWorkspace?.id, canvasView?.id]);
  const readGuide = (scroller: HTMLElement) => {
    // Unmount/resize callbacks can arrive after PR overview has replaced the review canvas.
    if (
      s.pr ||
      search.settings ||
      !scroller.isConnected ||
      !canvas.current?.isConnected ||
      !canvas.current.contains(scroller)
    )
      return;
    const nodes = canvas.current?.querySelectorAll<HTMLElement>(".guide-section[id]");
    if (!nodes?.length) {
      readingPosition.set(undefined);
      return;
    }
    const styles = getComputedStyle(nodes[0]);
    const viewport = scroller.getBoundingClientRect();
    const top = viewport.top + (parseFloat(styles.scrollMarginTop) || 0) + 1;
    let current = 0;
    nodes.forEach((node, index) => {
      if (node.getBoundingClientRect().top <= top) current = index;
    });
    const cards = [...nodes[current].querySelectorAll<HTMLElement>('[id^="diff:"]')];
    let file: HTMLElement | undefined;
    for (const card of cards) {
      const bounds = card.getBoundingClientRect();
      if (!file && bounds.top < viewport.bottom) file = card;
      if (bounds.top <= top) file = card;
    }
    readingPosition.set(
      canvasView
        ? {
            viewId: canvasView.id,
            section: current,
            file: file?.id.slice("diff:".length),
          }
        : undefined,
    );
    if (currentWorkspace && canvasView) {
      guideReading.current.set(`${currentWorkspace.id}:${canvasView.id}`, {
        section: current,
        file: file?.id.slice("diff:".length),
      });
    }
  };
  const followGuide = (scroller: HTMLElement) => {
    if (s.pr || view !== "sections" || !canvasView || !scroller.isConnected) return;
    if (!guideTracking.current.settling) return readGuide(scroller);
    clearTimeout(guideTracking.current.timer);
    guideTracking.current.timer = setTimeout(() => {
      guideTracking.current.settling = false;
      readGuide(scroller);
    }, 120);
  };
  const paneKey = `${currentWorkspace?.id}:${s.pr ? "pr" : view}:${s.file ?? ""}:${s.fileAt ?? ""}`;
  const scrollFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (scrollFrame.current !== undefined) cancelAnimationFrame(scrollFrame.current);
      scrollFrame.current = undefined;
      clearTimeout(guideTracking.current.timer);
    },
    [paneKey, screen],
  );
  const rememberScroll = (position: Scroll) => {
    paneScrolls.current.set(paneKey, position);
    scrolls.current.set(entry(), position);
    if (
      !s.pr &&
      currentWorkspace &&
      view === "sections" &&
      canvasView &&
      !guideTracking.current.settling
    )
      guideScrolls.current.set(currentWorkspace.id, position);
  };
  // Save the cheap offset immediately, but measure anchors/read markers at most once per display frame.
  const onCanvasScroll = (e: UIEvent<HTMLDivElement>) => {
    if (s.pr) return;
    const scroller = e.target as HTMLElement;
    if (scroller.parentElement !== e.currentTarget) return;
    rememberScroll({ top: scroller.scrollTop, offset: 0 });
    if (scrollFrame.current !== undefined) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = undefined;
      if (!scroller.isConnected) return;
      followGuide(scroller);
      rememberScroll(scrollOf(scroller));
    });
  };
  const [updatingGuide, setUpdatingGuide] = useState<number | null>(null);
  const showView = (id: number | null) =>
    void show({ viewId: id, commit: undefined, file: undefined, fileAt: undefined, at: undefined });
  const pickCommit = (picked: Commit | null) =>
    void show({
      commit: picked ?? undefined,
      viewId: null,
      file: undefined,
      fileAt: undefined,
      at: undefined,
    });
  // The pane's bar: Changes and Files are the Navigator's toggle (a history entry, ADR 0025).
  const pickPaneTab = (t: PaneTab) => {
    if (t === view) return;
    match(t)
      .with("sections", () => {
        const saved = currentWorkspace && guideScrolls.current.get(currentWorkspace.id);
        if (saved && currentWorkspace)
          pendingGuideScroll.current = { workspaceId: currentWorkspace.id, position: saved };
        void show({
          view: "sections",
          file: undefined,
          at: undefined,
          ...(canvasView ? {} : { viewId: views?.[0]?.id, commit: undefined, scope: undefined }),
        });
      })
      .with("files", () => {
        const tab = s.editorFile ?? fileTabsOf(s).at(-1);
        void show(tab ? openEditorFile(s, tab) : { view: "files" });
      })
      .with(
        "diffs",
        () => void show({ view: "diffs", viewId: null, file: undefined, fileAt: undefined }),
      )
      .exhaustive();
  };
  const pickScope = (picked: "all" | "pushed" | "unpushed" | "uncommitted") =>
    void show({
      scope: picked === "all" ? undefined : picked,
      commit: undefined,
      viewId: null,
      file: undefined,
      at: undefined,
    });
  // Push and Open Pull Request… (ADR 0028) go to GitHub, so they ask first. What went wrong shows in the Commits pane.
  const [gitProblem, setGitProblem] = useState<string | null>(null);
  const pushed = async (w: Workspace, result: { status: string; message?: string }) => {
    setGitProblem(result.status === "ok" ? null : (result.message ?? `GitHub: ${result.status}`));
  };
  // ADR 0040: a project not on GitHub pushes to its origin, whatever that is.
  const pushedTo = current?.github ? "GitHub" : "origin";
  const push = async (w: Workspace) => {
    const ok = await window.coxswain.confirm({
      message: `Push ${w.branch ? `“${w.branch}”` : "the PR's branch"} to ${pushedTo}?`,
      detail: `Its commits that aren't pushed yet go to ${pushedTo}. Uncommitted changes stay here.`,
      action: "Push",
    });
    if (ok) await pushed(w, await window.coxswain.push(w.id));
  };
  const openPullRequest = async (w: Workspace) => {
    const ok = await window.coxswain.confirm({
      message: `Open a pull request for “${w.branch}” into “${w.baseBranch}”?`,
      detail:
        "Pushes the branch to GitHub and opens a draft pull request, then shows it in your browser to finish its title and description. Uncommitted changes aren't in it.",
      action: "Open Pull Request",
    });
    if (ok) await pushed(w, await window.coxswain.openPullRequest(w.id));
  };
  // Explicit Files navigation: on the canvas, at `line` if given, with the Navigator on Files and the file
  // revealed there. Files, Open Quickly, Go to Definition and Find Usages all go through it. Stable, so the memoised
  // Viewers don't all redraw.
  const openFile = useCallback(
    (path: string, line?: number, commit?: string) => {
      setPaneOpen(true);
      // The same file again without a line (e.g. the tree selecting the one it revealed) is no new entry.
      const now = shown.current;
      if (!line && now.view === "files" && now.file === path && now.fileAt === commit) return;
      void show(openEditorFile(now, { path, commit }, line));
    },
    [show],
  );
  const reviewSurface = useRef<ReviewSurface>({ visible: [], base: "" });
  reviewSurface.current = {
    visible: canvasFiles.filter(isShown),
    base: range?.base ?? pr.commits?.mergeBase ?? "",
    head: range?.head,
  };
  const expandSourceFile = useRef(setFileCollapsed);
  expandSourceFile.current = setFileCollapsed;
  const openSourceFile = useCallback(
    (path: string, line?: number, commit?: string) => {
      const destination = reviewSourceDestination(
        shown.current,
        reviewSurface.current,
        path,
        line,
        commit,
      );
      if (!destination) return openFile(path, line, commit);
      const file = reviewSurface.current.visible.find(
        (file) => openedPath(file) === destination.at,
      );
      expandSourceFile.current(destination.at, false, file?.kind === "file" ? "file" : undefined);
      void show(destination);
    },
    [openFile, show],
  );
  const [filePicks, setFilePicks] = useState(0);
  // An entry of its own, though the canvas still shows the file diffs.
  const openReviewFile = async (path: string, pane: "sections" | "diffs") => {
    if (canvas.current) cancelScrollRestore(canvas.current);
    const guide = pane === "sections" ? guideNavigation.guide : undefined;
    const files = guide
      ? (guideNavigation.sections?.flatMap((section) => section.files) ?? [])
      : canvasFiles;
    const file = files.find((file) => openedPath(file) === path);
    const reviewed = guide ? guideNavigation.isReviewed : isReviewed;
    setReviewReveal(
      file && reviewed(file)
        ? disclosureKey(path, file.kind === "file" ? "file" : undefined, guide)
        : null,
    );
    setFileCollapsed(path, false, file?.kind === "file" ? "file" : undefined, guide);
    await show({
      ...reviewFileLocation(path, pane),
      ...(guide ? { viewId: guide.id, commit: undefined, scope: undefined } : {}),
    });
    setFilePicks((picks) => picks + 1);
  };
  const showFile = view === "files" && opened;
  const editorTabs = fileTabsOf(s);
  // The command palette, with its first query while it's open: ">" for actions (⌘K), "" for files (Open Quickly, ⌘⇧O).
  // File search reuses a displayed review file before opening Files.
  const [palette, setPalette] = useState<string | null>(null);
  const openQuickly = (path: string) => {
    setPalette(null);
    openSourceFile(path);
  };
  // Revealing a thread must happen before its file/section can mount. Preserve its Reviewed mark.
  // Bumped by each thread picked: picking the one shown again leaves the location as it is, but should scroll again.
  const [threadPicks, setThreadPicks] = useState(0);
  const viewThread = async (threadId: number) => {
    let root = allEntries?.find((e) => e.id === threadId);
    // A chat card can refer to a thread outside the currently filtered view.
    if (!root && currentWorkspace && pr.commits) {
      const all = await queryClient.fetchQuery(
        core("listEntries", currentWorkspace.id, pr.commits.mergeBase, pr.commits.mergeBase),
      );
      root = all.find((e) => e.id === threadId);
    }
    if ((!root?.path && root?.section == null) || root.workspaceId !== shown.current.ws) return;
    if (root.path) setFileCollapsed(root.path, false);
    const revealed = canvasFiles.find((file) => openedPath(file) === root.path);
    setReviewReveal(
      root.path ? disclosureKey(root.path, revealed?.kind === "file" ? "file" : undefined) : null,
    );
    // Already on the canvas (its file shows and its lines are there, e.g. a note written in the view shown): scroll to
    // it in place rather than leave for the range it was written in.
    const here = entries.find((e) => e.id === threadId);
    if (view === "diffs" && root.path && canvasFiles.some((file) => openedPath(file) === root.path))
      await show({
        view: "diffs",
        viewId: null,
        thread: threadId,
        at: root.path,
        file: undefined,
        fileAt: undefined,
      });
    else if (root.section != null && !showFile && canvasView?.id === root.viewId)
      await show({ thread: threadId });
    else if (here?.shown && !showFile && canvasFiles.some((f) => openedPath(f) === root.path))
      await show({ thread: threadId, at: root.path! });
    else await show(threadLocation(root));
    setThreadPicks((n) => n + 1);
  };
  const canvasReady =
    view === "files"
      ? !!pr.commits
      : viewId !== undefined &&
        (viewId === null || !!views) &&
        !!pr.commits &&
        !!diffDiffs &&
        !!shownDiffs &&
        (entriesQuery.data !== undefined || entriesQuery.isError) &&
        (reviewedQuery.data !== undefined || reviewedQuery.isError) &&
        (!canvasView || reviewedFilesQuery.data !== undefined || reviewedFilesQuery.isError);
  const restoredPosition = useRef<{
    key: string | undefined;
    filePicks: number;
    threadPicks: number;
  } | null>(null);
  // Returning to a location restores where it was read, rather than re-playing its original pick.
  // A repeated explicit pick still takes over even when the router keeps the same location.
  const positionWasRestored = () =>
    restoredPosition.current?.key === location.state.__TSR_key &&
    restoredPosition.current?.filePicks === filePicks &&
    restoredPosition.current?.threadPicks === threadPicks;
  const rememberRestoration = () => {
    restoredPosition.current = { key: location.state.__TSR_key, filePicks, threadPicks };
  };
  useEffect(() => {
    if (search.settings || s.pr || !canvasReady || !canvas.current?.isConnected) return;
    const scroller = canvasScroller(canvas.current);
    if (!scroller) return;
    const observer = new ResizeObserver(() => followGuide(scroller));
    observer.observe(scroller);
    followGuide(scroller);
    return () => {
      observer.disconnect();
      clearTimeout(guideTracking.current.timer);
    };
  }, [
    canvasReady,
    currentWorkspace?.id,
    canvasView?.id,
    sections?.length,
    screen,
    search.settings,
    paneKey,
  ]);
  // Restore only the destination's scroll. Retries from an old navigation must never move a new canvas.
  useLayoutEffect(() => {
    if (
      search.settings ||
      s.pr ||
      !canvasReady ||
      !canvas.current?.isConnected ||
      !currentWorkspace
    )
      return;
    const switched = scrollWorkspace.current !== currentWorkspace.id;
    const remounted = restoredCanvas.current !== canvas.current;
    restoredCanvas.current = canvas.current;
    const paneChanged = lastPane.current !== paneKey;
    lastPane.current = paneKey;
    scrollWorkspace.current = currentWorkspace.id;
    const guideReturn = pendingGuideScroll.current;
    if (view === "sections" && canvasView && guideReturn?.workspaceId === currentWorkspace.id) {
      pendingGuideScroll.current = null;
      rememberRestoration();
      return restoreScroll(canvas.current, guideReturn.position);
    }
    const saved = moved
      ? scrolls.current.get(location.state.__TSR_key ?? "")
      : paneChanged || remounted
        ? paneScrolls.current.get(paneKey)
        : undefined;
    if (!remounted && (s.thread || (s.section !== undefined && !moved))) return; // explicit navigation owns its scroll
    if (saved) {
      rememberRestoration();
      return restoreScroll(canvas.current, saved);
    }
    if (switched || paneChanged) {
      const scroller = canvasScroller(canvas.current);
      if (scroller) scroller.scrollTop = 0;
    }
  }, [
    location.state.__TSR_key,
    currentWorkspace?.id,
    canvasReady,
    canvasView?.id,
    paneKey,
    screen,
  ]);
  useEffect(() => {
    if (positionWasRestored()) return;
    if (s.thread || s.section === undefined || !canvasReady || !canvas.current || !sections) return;
    if (moved && scrolls.current.has(location.state.__TSR_key ?? "")) return;
    const target = canvasElement(canvas.current, `view-section-${s.section}`);
    if (!target) return;
    return restoreScroll(canvas.current, {
      top: 0,
      anchor: target.id,
      offset: -(parseFloat(getComputedStyle(target).scrollMarginTop) || 0),
    });
  }, [location.state.__TSR_key, s.thread, s.section, canvasReady, sections?.length]);
  useEffect(() => {
    if (positionWasRestored()) return;
    if (
      !s.at ||
      s.codeLine ||
      s.thread ||
      s.section !== undefined ||
      !canvasReady ||
      !canvas.current ||
      showFile
    )
      return;
    if (moved && scrolls.current.has(location.state.__TSR_key ?? "")) return;
    const target = canvasElement(canvas.current, `diff:${s.at}`);
    if (!target) return;
    return restoreScroll(canvas.current, {
      top: 0,
      anchor: target.id,
      offset: -(parseFloat(getComputedStyle(target).scrollMarginTop) || 0),
    });
  }, [
    location.state.__TSR_key,
    s.at,
    s.thread,
    s.section,
    s.codeLine,
    canvasReady,
    !!showFile,
    filePicks,
  ]);
  // What holds the thread: its file diff, or on a view's prose its section (ADR 0036).
  const threadSection = allEntries?.find((e) => e.id === s.thread)?.section;
  const threadIn = match({ at: s.at, section: threadSection })
    .with({ at: P.string.select() }, (at) => `diff:${at}`)
    .with({ section: P.number.select() }, (section) => `view-section-${section}`)
    .otherwise(() => null);
  useEffect(() => {
    if (positionWasRestored()) return;
    if (!s.thread || !threadIn || !canvasReady || !canvas.current) return;
    return scrollToThread(canvas.current, threadIn, s.thread);
  }, [location.state.__TSR_key, s.thread, threadIn, canvasReady, threadPicks]);
  useEffect(() => {
    if (import.meta.env.DEV)
      performance.mark(
        `cx:canvas:${currentWorkspace?.id}:${view}:${canvasReady ? "ready" : "loading"}`,
      );
  }, [currentWorkspace?.id, view, canvasReady]);

  // The action registry (ADR 0027): everything the command palette lists and the native menu runs, by id. Rebuilt each
  // render, so each action's enabled and run see the current state.
  const onMain = screen === "main" && !search.settings && !!current && palette === null;
  const ready = !!currentWorkspace && !!pr.commits;
  useEffect(() => {
    closeFind(false);
  }, [currentWorkspace?.id, viewId, showFile, range?.base, range?.head, screen]);
  const sidebarThreads = entries.filter((e) => (e.path || e.section != null) && !e.parentId);
  const botAuthors = useMemo(
    () =>
      new Set([
        ...(allEntries ?? []).flatMap((entry) =>
          entry.authorIsBot && entry.author ? [entry.author] : [],
        ),
        ...(pr.details?.threads ?? []).flatMap((thread) =>
          thread.comments.filter((comment) => comment.authorIsBot).map((comment) => comment.author),
        ),
      ]),
    [pr.details, allEntries],
  );
  const guideAuthors = [...new Set(sidebarThreads.map(threadAuthor))]
    .sort()
    .map((name) => ({ name, isBot: botAuthors.has(name) || botLogin(name) }));
  const showThreads = () => {
    setPaneOpen(true);
    pickPaneTab("sections");
  };
  const [updatingRemote, setUpdatingRemote] = useState(false);
  const updateRemote = async () => {
    if (!currentWorkspace || updatingRemote) return;
    setUpdatingRemote(true);
    try {
      await window.coxswain.updateFromRemote(currentWorkspace.id);
    } catch (error) {
      await window.coxswain.showError({
        message: "Couldn’t update from Remote",
        detail: (error as Error).message,
      });
    } finally {
      setUpdatingRemote(false);
    }
  };
  const autoUpdate = useQuery({
    ...core("getAutoUpdate", currentWorkspace?.id ?? 0),
    enabled: !!currentWorkspace,
  }).data;
  // A setting's write, with a native sheet if the core refuses it.
  const changeSetting = (name: string, write: () => unknown) => () =>
    void Promise.resolve()
      .then(write)
      .catch((e: Error) =>
        window.coxswain.showError({ message: `Couldn’t change ${name}`, detail: e.message }),
      );
  // "Turn On/Off <name>", left out while the current value is unknown.
  const toggleSetting = (
    id: string,
    name: string,
    on: boolean | undefined,
    set: (on: boolean) => unknown,
    enabled = true,
  ): Action => ({
    id: `setting:${id}`,
    title: `Turn ${on ? "Off" : "On"} ${name}`,
    enabled: enabled && on !== undefined,
    run: changeSetting(name, () => set(!on)),
  });
  const settingActions: Action[] = [
    ...(
      [
        ["system", "Colour Mode: System"],
        ["light", "Colour Mode: Light"],
        ["dark", "Colour Mode: Dark"],
      ] as const
    ).map(([value, title]) => ({
      id: `setting:appearance:${value}`,
      title,
      enabled: !!appearance && appearance !== value,
      run: changeSetting("Colour Mode", () => window.coxswain.setAppearance(value)),
    })),
    toggleSetting("soft-dark", "Soft Dark", softDark, (on) => window.coxswain.setSoftDark(on)),
    ...codeThemeOptions.map((t) => ({
      id: `setting:code-theme:${t.id}`,
      title: `Code Theme: ${t.label}`,
      enabled: !!codeTheme && codeTheme !== t.id,
      run: changeSetting("Code Theme", () => window.coxswain.setCodeTheme(t.id)),
    })),
    toggleSetting(
      "auto-review-workspaces",
      "Auto-create Workspaces for Review Requests",
      autoReview,
      (on) => window.coxswain.setAutoReviewWorkspaces(on),
    ),
    toggleSetting(
      "auto-update",
      "Auto-update from Remote",
      autoUpdate,
      (on) => window.coxswain.setAutoUpdate(currentWorkspace!.id, on),
      !!currentWorkspace,
    ),
    toggleSetting("comment-to-agent", "Send Comments to the Agent", commentToAgent, (on) =>
      window.coxswain.setCommentToAgent(on),
    ),
    toggleSetting("post-comments", "Post Comments to GitHub at Once", postComments, (on) =>
      window.coxswain.setPostComments(on),
    ),
    toggleSetting("hide-reviewed", "Hide Reviewed Files", !viewSettings.showReviewed, (hide) => {
      if (hide) setReviewReveal(null);
      setViewSettings((v) => ({ ...v, showReviewed: !hide }));
    }),
    ...(["tree", "list"] as const).map((layout) => ({
      id: `setting:layout:${layout}`,
      title: layout === "tree" ? "Show Files as a Tree" : "Show Files as a List",
      enabled: viewSettings.layout !== layout,
      run: () => setViewSettings((v) => ({ ...v, layout })),
    })),
    toggleSetting("group-changes", "Group Changes", groupChanges, setGroupChanges),
    ...(["beside", "above"] as const).map((position) => ({
      id: `setting:description-position:${position}`,
      title: `Section Descriptions ${position === "beside" ? "Beside" : "Above"} Files`,
      enabled: guideDescriptionPosition !== position,
      run: () => setGuideDescriptionPosition(position),
    })),
    ...(
      [
        ["showResolved", "Resolved Threads"],
        ["onlyFilesWithThreads", "Only Files with Threads"],
        ["showAgentThreads", "Agent Threads"],
        ["showComments", "Comments"],
      ] as const
    ).map(([key, name]) =>
      toggleSetting(key, `Show ${name}`, guideOptions[key], (on) =>
        setGuideOptions((o) => ({ ...o, [key]: on })),
      ),
    ),
  ];
  const actions: Action[] = [
    {
      id: "show-threads",
      title: "Show Threads",
      enabled: onMain && !!currentWorkspace,
      run: showThreads,
    },

    {
      id: "close-workspace-tab",
      title: search.settings ? "Close Settings" : "Close Workspace",
      shortcut: "⌘W",
      enabled: !!search.settings || (onMain && !!currentWorkspace),
      run: () => {
        if (search.settings) closeSettings();
        else if (currentWorkspace) closeWorkspaceTab(currentWorkspace);
      },
    },
    ...Array.from({ length: 9 }, (_, i): Action => {
      const w = i === 8 ? queue.at(-1) : queue[i];
      return {
        id: `workspace-${i + 1}`,
        title: i === 8 ? "Last Workspace" : `Workspace ${i + 1}`,
        shortcut: `⌘${i + 1}`,
        enabled: screen === "main" && !!w,
        run: () => {
          if (w) void selectWorkspace(w.id);
        },
      };
    }),
    ...([-1, 1] as const).map((by): Action => ({
      id: by === 1 ? "next-workspace" : "previous-workspace",
      title: by === 1 ? "Next Workspace" : "Previous Workspace",
      shortcut: by === 1 ? "⌃Tab" : "⌃⇧Tab",
      enabled: onMain && queue.some((w) => w.id !== currentWorkspace?.id),
      run: () => {
        const i = queue.findIndex((w) => w.id === currentWorkspace?.id);
        const w = queue[((i < 0 && by < 0 ? 0 : i) + by + queue.length) % queue.length];
        if (w) void selectWorkspace(w.id);
      },
    })),
    {
      id: "show-pull-request",
      title: "Show Pull Request",
      enabled: onMain && !!pr.details,
      run: () => void show({ pr: true }),
    },
    {
      id: "find",
      title: "Find…",
      shortcut: "⌘F",
      enabled: onMain && !!currentWorkspace,
      run: openFind,
    },
    {
      id: "find-next",
      title: "Find Next",
      shortcut: "⌘G",
      enabled: onMain && !!currentWorkspace,
      run: () => nextFind(),
    },
    {
      id: "find-previous",
      title: "Find Previous",
      shortcut: "⇧⌘G",
      enabled: onMain && !!currentWorkspace,
      run: () => nextFind(true),
    },
    {
      id: "command-palette",
      title: "Command Palette",
      shortcut: "⌘K",
      enabled: onMain,
      run: () => setPalette(">"),
    },
    {
      id: "open-quickly",
      title: "Open Quickly…",
      shortcut: "⌘⇧O",
      enabled: onMain,
      run: () => setPalette(""),
    },
    {
      id: "back",
      title: "Back",
      shortcut: "⌥⌘←",
      enabled: canBack,
      run: () => router.history.back(),
    },
    {
      id: "forward",
      title: "Forward",
      shortcut: "⌥⌘→",
      enabled: canForward,
      run: () => router.history.forward(),
    },
    {
      id: "toggle-navigator",
      title: "Show or Hide the Navigator",
      shortcut: "⌘B",
      enabled: !!currentWorkspace,
      run: () => setPaneOpen((o) => !o),
    },
    {
      id: "toggle-agent-pane",
      title: "Show or Hide the Right Sidebar",
      enabled: !!currentWorkspace,
      run: () => setAgentsOpen(!agentsOpen),
    },
    {
      id: "toggle-commits",
      title: "Show or Hide Commits",
      enabled: ready,
      run: () => toggleHistory("commits"),
    },
    {
      id: "toggle-turns",
      title: "Show or Hide Agent Turns",
      enabled: ready,
      run: () => toggleHistory("turns"),
    },
    {
      id: "show-diff",
      title: "Show Changes",
      enabled: ready && !!canvasView,
      run: () => showView(null),
    },
    { id: "show-guide", title: "Show Guide", enabled: ready, run: () => pickPaneTab("sections") },
    {
      id: "update-guide",
      title: "Update Guide…",
      enabled: ready,
      run: () => setUpdatingGuide(currentWorkspace!.id),
    },
    ...(
      [
        ["all", "Show All Changes"],
        [
          "pushed",
          currentWorkspace?.prNumber !== null
            ? "Show Only the PR's Changes"
            : current?.github
              ? "Show Only What's on GitHub"
              : "Show Only What's Pushed",
        ],
        ["unpushed", "Show Only the Commits Not Pushed"],
        ["uncommitted", "Show Only Uncommitted Changes"],
      ] as const
    ).map(([value, title]) => ({
      id: `scope:${value}`,
      title,
      enabled: ready && (scope !== value || !!range),
      run: () => pickScope(value),
    })),
    {
      id: "push",
      title: "Push",
      enabled: ready && (currentWorkspace.prNumber !== null || (!current?.github && pr.remote)),
      run: () => void push(currentWorkspace!),
    },
    {
      id: "open-pull-request",
      title: "Open Pull Request…",
      enabled: ready && currentWorkspace.prNumber === null && !!current?.github,
      run: () => void openPullRequest(currentWorkspace!),
    },
    {
      id: "diff-unified",
      title: "Unified Diffs",
      enabled: viewSettings.diffStyle !== "unified",
      run: () => setViewSettings((v) => ({ ...v, diffStyle: "unified" })),
    },
    {
      id: "diff-split",
      title: "Split Diffs",
      enabled: viewSettings.diffStyle !== "split",
      run: () => setViewSettings((v) => ({ ...v, diffStyle: "split" })),
    },
    ...allWorkspaces
      .filter((w) => !closing.has(w.id))
      .map((w) => ({
        id: `workspace:${w.id}`,
        title: `Open Workspace: ${projectNames.get(w.projectId)} · ${workspaceLabel(w)}`,
        enabled: w.id !== currentWorkspace?.id,
        run: () => void selectWorkspace(w.id),
      })),
    {
      id: "new-workspace",
      title: "New Workspace…",
      enabled: !!current,
      run: () => setScreen("new-workspace"),
    },
    ...(projects ?? []).map((p) => ({
      id: `project:${p.id}`,
      title: `Switch to Project: ${projectLabel(p)}`,
      enabled: p.id !== current?.id,
      run: () => void selectProject(p.id),
    })),
    { id: "add-project", title: "Add Project…", run: () => setScreen("projects") },
    // ADR 0040: straight to the native dialog; what git refuses shows in Open a project.
    {
      id: "add-local-repository",
      title: "Add Local Repository…",
      run: () => setScreen("projects-add-local"),
    },
    { id: "new-project", title: "New Project…", run: () => setScreen("projects-create") },
    { id: "settings", title: "Settings…", shortcut: "⌘,", run: () => openAppSettings() },
    ...settingActions,
  ];
  const latestActions = useRef(actions);
  latestActions.current = actions;
  const run = (id: string) => {
    const action = latestActions.current.find((a) => a.id === id);
    if (action && action.enabled !== false) action.run();
  };
  useEffect(() => window.coxswain.onAction(run), []);

  const viewerProps = (
    workspace: Workspace,
    mergeBase: string,
    head: string | undefined,
    path: string,
  ) => ({
    workspace,
    mergeBase,
    head,
    entries: entriesByFile.get(path) ?? noEntries,
    onReviewedChange: markReviewed,
    turns,
    onAsk: ask,
    onAnswerPermission: answerPermission,
    onOpenFile: openSourceFile,
    codeLine: s.codeLine,
    codeLinePassive: moved,
    codeLineVersion: location.state.__TSR_key,
    diffStyle: viewSettings.diffStyle,
    revealThread: s.thread,
    revealVersion: threadPicks,
    onThreadResolved: (id: number) => {
      if (shown.current.thread === id) void show({ thread: undefined });
    },
    onCollapsedChange: setFileCollapsed,
  });

  if (!setup.data) return null; // local and quick, like the projects below
  if (setup.data.problems.length)
    return <Setup check={setup.data} onRetry={() => void setup.refetch()} />;
  if (!projects) return null; // local and near-instant, so no loading screen
  const settings = (
    <Settings
      embedded={!!current}
      onClose={closeSettings}
      workspaceId={currentWorkspace?.id}
      repositories={
        <ProjectBrowser projects={projects} current={current} onSelect={selectProject} />
      }
    />
  );
  if (search.settings && !current) return settings;
  // Projects and New workspace are dialogs over the screen below them.
  const dialog =
    screen === "projects" || screen === "projects-add-local" || screen === "projects-create" ? (
      <Projects
        projects={projects}
        current={current}
        start={match(screen)
          .with("projects-add-local", () => "add-local" as const)
          .with("projects-create", () => "create" as const)
          .otherwise(() => null)}
        onSelect={selectProject}
        onClose={close}
      />
    ) : screen === "new-workspace" && current ? (
      <NewWorkspace
        projects={projects}
        current={current}
        workspaces={allWorkspaces}
        onSelect={newPullWorkspace}
        onBranch={(id, branch, base) =>
          opening(window.coxswain.openBranchWorkspace(id, branch, base))
        }
        onClose={close}
      />
    ) : null;
  if (!current)
    return (
      <>
        <Onboarding
          onSettings={() => openAppSettings()}
          onChooseProject={() => setScreen("projects")}
        />
        {dialog}
        {updatingGuide !== null && (
          <UpdateGuideDialog workspaceId={updatingGuide} onClose={() => setUpdatingGuide(null)} />
        )}
      </>
    );

  const openSettings = async () => {
    const result = await window.coxswain.showSettingsMenu(
      viewSettings,
      guideDescriptionPosition,
      !!currentWorkspace,
      currentWorkspace?.id ?? null,
      updatingRemote,
    );
    match(result)
      .with({ kind: "app" }, () => openAppSettings())
      .with({ kind: "display" }, ({ settings }) => {
        if (!settings.showReviewed) setReviewReveal(null);
        setViewSettings(settings);
      })
      .with({ kind: "description-position" }, ({ position }) =>
        setGuideDescriptionPosition(position),
      )
      .with({ kind: "auto-update" }, ({ enabled }) => {
        if (currentWorkspace)
          changeSetting("Auto-update from Remote", () =>
            window.coxswain.setAutoUpdate(currentWorkspace.id, enabled),
          )();
      })
      .with({ kind: "update-remote" }, () => void updateRemote())
      .with({ kind: "update-guide" }, () => {
        if (currentWorkspace) setUpdatingGuide(currentWorkspace.id);
      })
      .with({ kind: "dismissed" }, () => {})
      .exhaustive();
  };
  // The PR queue, Navigator and Chat can each collapse independently.
  return (
    // Side panes keep their dragged width but shrink with the window before the Viewer goes below viewerMin.
    <div
      className="workspace-shell relative flex h-full select-none overflow-hidden text-sm"
      data-chat={agentsOpen}
      style={
        {
          "--queue-width": `${queueWidth}px`,
          "--remaining-width": `${remainingWidth}px`,
        } as React.CSSProperties
      }
    >
      {dialog}
      {updatingGuide !== null && (
        <UpdateGuideDialog workspaceId={updatingGuide} onClose={() => setUpdatingGuide(null)} />
      )}
      <WorkspaceBar
        title={
          search.settings
            ? "Settings"
            : [current.github ?? current.name, workspaceTitle].filter(Boolean).join(" · ")
        }
        queueOpen={queueOpen}
        onToggleQueue={() => setQueueOpen(!queueOpen)}
        current={currentWorkspace}
        agentsOpen={agentsOpen}
        onToggleAgents={() => setAgentsOpen(!agentsOpen)}
        onSettings={() => void openSettings()}
        paneOpen={paneOpen}
        onTogglePane={() => setPaneOpen((open) => !open)}
        pullRequest={search.settings ? null : pr.details}
        queuedPull={search.settings ? undefined : selectedPull}
        openedHead={
          pr.details || (currentWorkspace && live.has(currentWorkspace.id))
            ? pr.openedHead
            : undefined
        }
        onShowPr={() => void show({ pr: true })}
        prOpen={!!s.pr}
      />
      {queueOpen && (
        <PrQueue
          repos={repos}
          live={live}
          checking={checkingQueue}
          onOpen={newPullWorkspace}
          rows={rows.filter((row) => !merged.has(row.workspace.id))}
          current={currentWorkspace?.id}
          search={queueSearch}
          onSearch={setQueueSearch}
          onSelect={(w) => void selectWorkspace(w.id)}
          onClose={closeWorkspaceTab}
          settingsOpen={settingsTabOpen || !!search.settings}
          settingsActive={!!search.settings}
          onSelectSettings={openAppSettings}
          onCloseSettings={closeSettings}
        />
      )}

      {queueOpen && (
        <Splitter
          min={220}
          max={560}
          label="Resize PR queue"
          remainingMin={remainingWidth}
          onResize={setQueueWidth}
        />
      )}
      <div className="flex min-w-0 flex-1">
        {palette !== null && (
          <CommandPalette
            workspaceId={currentWorkspace?.id}
            actions={actions}
            initialQuery={palette}
            onOpen={openQuickly}
            onClose={() => setPalette(null)}
          />
        )}
        {(settingsTabOpen || search.settings) && (
          <div
            className="flex min-h-0 min-w-0 flex-1 pt-[var(--ui-toolbar-height)]"
            style={!search.settings ? { display: "none" } : undefined}
          >
            {settings}
          </div>
        )}
        <div
          className="flex min-h-0 min-w-0 flex-1"
          style={search.settings ? { display: "none" } : undefined}
        >
          {/* The canvas: what the agent and the human look at together. For now, the workspace's file diffs. */}
          <div
            style={{ minWidth: viewerMin }}
            className="relative flex min-w-0 flex-1 flex-col"
            onPointerDownCapture={() => activateFindPane("canvas")}
            onFocusCapture={() => activateFindPane("canvas")}
          >
            {!currentWorkspace ? (
              <Centered>Search the PR queue to open a workspace or use ⌘K for branches</Centered>
            ) : (
              <div className="flex min-h-0 flex-1">
                {
                  <>
                    <div
                      style={{ width: leftWidth, display: paneOpen ? undefined : "none" }}
                      className={cn(
                        "workspace-sidebar flex min-w-60 flex-col border-r pt-[var(--ui-toolbar-height)]",
                        divider,
                      )}
                    >
                      <PaneBar
                        tab={view}
                        files={fileCountLabel(
                          view === "diffs" ? diffPr.changed : pr.changed,
                          view === "diffs" ? reviewedQuery.data : liveReviewedQuery.data,
                          viewSettings.showReviewed,
                        )}
                        onTab={pickPaneTab}
                        onHide={() => setPaneOpen(false)}
                        onOptions={() =>
                          match(view)
                            .with("sections", async () => {
                              const picked = await window.coxswain.showGuideMenu(
                                guideOptions,
                                guideAuthors,
                              );
                              if (picked !== null) setGuideOptions(picked);
                            })
                            .with("diffs", async () => {
                              const picked = await window.coxswain.showChangesMenu(
                                guideOptions,
                                guideAuthors,
                                viewSettings.layout,
                                groupChanges,
                              );
                              match(picked)
                                .with({ kind: "grouping" }, ({ enabled }) =>
                                  setGroupChanges(enabled),
                                )
                                .with({ kind: "filters" }, ({ options }) => {
                                  setGuideOptions(options);
                                })
                                .with({ kind: "layout" }, ({ layout }) =>
                                  setViewSettings((settings) => ({ ...settings, layout })),
                                )
                                .with(null, () => {})
                                .exhaustive();
                            })
                            .with("files", async () => {
                              const settings = await window.coxswain.showFilesMenu(viewSettings);
                              if (settings) setViewSettings(settings);
                            })
                            .exhaustive()
                        }
                      />
                      <div className="flex min-h-0 flex-1 flex-col">
                        <div
                          className={cn(
                            "flex flex-1 flex-col",
                            view === "diffs" && historyOpen && pr.commits ? "min-h-24" : "min-h-0",
                          )}
                        >
                          {view === "sections" ? (
                            <>
                              <GuideProgress
                                workspaceId={currentWorkspace.id}
                                hasGuide={!!views?.some((item) => item.guide)}
                              />
                              <Sections
                                follow={!s.pr && canvasView?.id === guideNavigation.guide?.id}
                                sections={guideNavigation.sections}
                                readingPosition={readingPosition}
                                viewId={guideNavigation.guide?.id}
                                entries={guideNavigation.entries}
                                turns={turns}
                                options={guideOptions}
                                showReviewed={viewSettings.showReviewed}
                                authors={guideAuthors}
                                changed={guideNavigation.changed}
                                changedSinceReview={guideNavigation.changedSinceReview}
                                isReviewed={guideNavigation.isReviewed}
                                onOpenFile={(path) => openReviewFile(path, "sections")}
                                onFileReviewedChange={markGuideFile}
                                onViewThread={viewThread}
                                onPick={(section) =>
                                  void show({
                                    view: "sections",
                                    viewId: guideNavigation.guide?.id,
                                    commit: undefined,
                                    scope: undefined,
                                    section,
                                    at: undefined,
                                    file: undefined,
                                  })
                                }
                                onReviewedChange={(index, on) => {
                                  const files = guideNavigation.sections?.[index]?.files ?? [];
                                  if (canvasView?.id === guideNavigation.guide?.id)
                                    markSection(files, on);
                                  else files.forEach((file) => markGuideFile(file, on));
                                }}
                              />
                            </>
                          ) : null}
                          <RetainedNavigator
                            key={currentWorkspace.id}
                            workspace={currentWorkspace}
                            pr={diffPr}
                            livePr={pr}
                            options={guideOptions}
                            authors={guideAuthors}
                            turns={turns}
                            onViewThread={viewThread}
                            view={view}
                            layout={viewSettings.layout}
                            groupChanges={groupChanges}
                            reviewed={reviewed}
                            changedSinceReview={changedSinceReview}
                            showReviewed={viewSettings.showReviewed}
                            entries={entries}
                            local={range ? undefined : (pr.local ?? undefined)}
                            selected={
                              view === "diffs"
                                ? s.at
                                : opened?.kind === "file"
                                  ? opened.path
                                  : undefined
                            }
                            onOpen={(path) => openReviewFile(path, "diffs")}
                            onOpenFile={openFile}
                            onReviewedChange={markReviewed}
                          />
                        </div>
                        {view === "diffs" && historyOpen && pr.commits && (
                          <Splitter
                            axis="y"
                            fromEnd
                            min={96}
                            max={1200}
                            remainingMin={96}
                            label="Resize Commits and Turns"
                            onResize={setHistoryHeight}
                          />
                        )}
                        {view === "diffs" && (
                          <div
                            style={
                              historyOpen && pr.commits
                                ? { height: historyHeight ?? "50%", maxHeight: "calc(100% - 96px)" }
                                : undefined
                            }
                            className="flex shrink-0 flex-col min-h-0"
                          >
                            <HistoryBar
                              tab={history}
                              open={historyOpen && !!pr.commits}
                              ready={!!pr.commits}
                              onTab={showHistory}
                              onToggle={() => setHistoryOpen((o) => !o)}
                            />
                            {historyOpen &&
                              pr.commits &&
                              (history === "turns" ? (
                                <Turns
                                  workspaceId={currentWorkspace.id}
                                  current={commit}
                                  onPick={pickCommit}
                                />
                              ) : (
                                <Commits
                                  workspaceId={currentWorkspace.id}
                                  mergeBase={pr.commits.mergeBase}
                                  head={pr.commits.head}
                                  canOpenPr={currentWorkspace.prNumber === null && !!current.github}
                                  remote={pr.remote}
                                  problem={gitProblem}
                                  current={commit}
                                  onPick={pickCommit}
                                  uncommitted={
                                    uncommitted?.status === "ok" ? uncommitted.size : null
                                  }
                                  uncommittedOn={!commit && !canvasView && scope === "uncommitted"}
                                  onPickUncommitted={() => pickScope("uncommitted")}
                                  onPush={() => void push(currentWorkspace)}
                                  onOpenPullRequest={() => void openPullRequest(currentWorkspace)}
                                  checks={pr.details?.commitChecks ?? {}}
                                />
                              ))}
                          </div>
                        )}
                      </div>
                    </div>
                    {paneOpen && (
                      <Splitter
                        min={240}
                        max={720}
                        onResize={setLeftWidth}
                        label="Resize file sidebar"
                      />
                    )}
                  </>
                }
                <div className="relative flex min-w-0 flex-1 flex-col">
                  <div
                    className={cn(
                      "absolute right-4 left-4 z-40",
                      view === "files"
                        ? "top-[calc(var(--ui-toolbar-height)+48px)]"
                        : "top-[calc(var(--ui-toolbar-height)+8px)]",
                    )}
                  >
                    <FindBar pane="canvas" />
                  </div>
                  {s.pr ? (
                    pr.details ? (
                      <PullRequestPanel
                        key={currentWorkspace.id}
                        workspaceId={currentWorkspace.id}
                        pr={pr.details}
                      />
                    ) : (
                      <WorkspaceLoading />
                    )
                  ) : (
                    <PreserveReviewScroll
                      canvasRef={canvas}
                      identity={`${currentWorkspace.id}:${view}:${viewId ?? "changes"}`}
                      showReviewed={viewSettings.showReviewed}
                    >
                      <RetainedCanvas
                        key={currentWorkspace.id}
                        surface={match(view)
                          .with("files", () => "files" as const)
                          .with("sections", () =>
                            canvasView ? ("guide" as const) : ("changes" as const),
                          )
                          .with("diffs", () => "changes" as const)
                          .exhaustive()}
                        ready={canvasReady}
                        fallback={<WorkspaceLoading />}
                        canvasRef={canvas}
                      >
                        <div
                          style={{ minWidth: viewerMin }}
                          className="review-canvas flex min-w-0 flex-1 flex-col bg-neutral-50 dark:bg-neutral-950"
                          onScrollCapture={onCanvasScroll}
                        >
                          {view === "files" && (
                            <div className="shrink-0 pt-[var(--ui-toolbar-height)]">
                              <FileTabs
                                tabs={editorTabs}
                                active={s.file ? { path: s.file, commit: s.fileAt } : undefined}
                                onSelect={(tab) => openFile(tab.path, undefined, tab.commit)}
                                onClose={(tab) => void show(closeEditorFile(s, tab))}
                              />
                            </div>
                          )}
                          {canvasReady && (
                            <>
                              {showFile && (
                                // One Viewer per file: a reused one would scroll to a line in the file it drew before.
                                <Viewer
                                  editor
                                  key={`${currentWorkspace.id}:${openedPath(opened)}:${s.fileAt ?? "live"}`}
                                  opened={opened}
                                  reviewed={false}
                                  {...viewerProps(
                                    currentWorkspace,
                                    pr.commits!.mergeBase,
                                    s.fileAt,
                                    openedPath(opened),
                                  )}
                                />
                              )}
                              {view === "files" && !showFile && (
                                <Centered>Open a file from the sidebar or with ⇧⌘O</Centered>
                              )}
                              {view !== "files" && canvasView?.writing && !showFile && (
                                <WritingViewNotice />
                              )}
                              {view === "sections" &&
                                !showFile &&
                                isGuideStale(canvasView, pr.commits?.mergeBase, pr.snapshot) && (
                                  <GuideStaleNotice
                                    key={currentWorkspace.id}
                                    workspaceId={currentWorkspace.id}
                                  />
                                )}
                              {!canvasView && view !== "files" && shownDiffs?.length === 0 && (
                                <div
                                  className={cn(
                                    "flex flex-1 flex-col items-center justify-center gap-3 p-4 text-center text-xs",
                                    muted,
                                  )}
                                >
                                  {canvasFiles.length ? (
                                    <>
                                      <span>All {canvasFiles.length} files reviewed</span>
                                    </>
                                  ) : (
                                    "No changes"
                                  )}
                                </div>
                              )}
                              {/* Pierre draws visible review lines; RetainedCanvas keeps each pane's geometry on tab switches. */}
                              {view !== "files" &&
                                diffDiffs &&
                                shownDiffs &&
                                (canvasView || shownDiffs.length > 0) && (
                                  <Virtualizer
                                    style={{ overflowAnchor: "none" }}
                                    key={`${currentWorkspace.id}:${viewId ?? "diff"}:${range?.base ?? pr.commits?.mergeBase}:${range?.head ?? "live"}`}
                                    className={cn(
                                      "min-h-0 flex-1 overflow-auto [scroll-padding-top:var(--review-content-start)] [scroll-padding-bottom:var(--review-content-start)]",
                                    )}
                                    // Keep spacing off the scrollport: its padding also offsets sticky file headers.
                                    contentClassName="pt-[var(--review-content-start)] pb-[var(--review-content-end)]"
                                  >
                                    {canvasView &&
                                      !canvasView.sections.length &&
                                      (!canvasView.guide || !diffDiffs.length) && (
                                        <div className={cn("p-4 text-xs", muted)}>
                                          Nothing in this view yet.
                                        </div>
                                      )}
                                    {(
                                      sections ?? [
                                        {
                                          title: undefined,
                                          muted: false,
                                          files: diffDiffs,
                                          parts: shownDiffs.map((d) => ({
                                            kind: "code",
                                            d,
                                            muted: false,
                                          })),
                                        },
                                      ]
                                    ).map((x, i) => (
                                      <section
                                        key={i}
                                        id={`view-section-${i}`}
                                        className={cn(
                                          x.muted && "opacity-60",
                                          // A guide's explanation and cards share a row, with room between sections.
                                          x.title !== undefined && "guide-section mb-12",
                                          divider,
                                        )}
                                      >
                                        <ProseThreads
                                          revealThread={s.thread}
                                          revealVersion={threadPicks}
                                          onThreadResolved={(id) => {
                                            if (shown.current.thread === id)
                                              void show({ thread: undefined });
                                          }}
                                          workspaceId={currentWorkspace.id}
                                          canPost={currentWorkspace.prNumber !== null}
                                          viewId={canvasView?.id ?? 0}
                                          section={i}
                                          entries={entries}
                                          turns={turns}
                                          onAsk={ask}
                                          onAnswerPermission={answerPermission}
                                        >
                                          <div
                                            className={cn(
                                              x.title !== undefined && "guide-section-layout",
                                              x.title !== undefined &&
                                                x.files.length > 0 &&
                                                guideDescriptionPosition === "beside" &&
                                                "guide-section-with-code",
                                              x.title !== undefined &&
                                                x.files.length === 0 &&
                                                "guide-section-prose-only",
                                            )}
                                          >
                                            {x.title !== undefined && (
                                              <GuideExplanation>
                                                <ViewSectionHeader
                                                  title={x.title}
                                                  position={
                                                    x.title !== null && canvasView
                                                      ? {
                                                          index: i + 1,
                                                          total: canvasView.sections.length,
                                                        }
                                                      : undefined
                                                  }
                                                  files={x.files.length}
                                                  reviewed={x.files.filter(isReviewed).length}
                                                  writing={!!canvasView?.writing}
                                                  onReviewedChange={(on) =>
                                                    markSection(x.files, on)
                                                  }
                                                />
                                                {(x.parts as SectionPart[]).map(
                                                  (p, j) =>
                                                    p.kind === "prose" && (
                                                      <ViewProse key={j} part={j}>
                                                        {p.text}
                                                      </ViewProse>
                                                    ),
                                                )}
                                              </GuideExplanation>
                                            )}
                                            <div className="min-w-0">
                                              {(x.parts as SectionPart[]).map(
                                                (p) =>
                                                  p.kind === "code" &&
                                                  isShown(p.d) && (
                                                    <div
                                                      key={openedPath(p.d)}
                                                      id={`diff:${openedPath(p.d)}`}
                                                      data-reviewed={isReviewed(p.d)}
                                                      className={cn(
                                                        p.muted && !x.muted && "opacity-60",
                                                        reviewCard,
                                                        x.title === undefined && reviewGutter,
                                                        "mb-8 overflow-clip",
                                                      )}
                                                    >
                                                      <Viewer
                                                        stacked
                                                        opened={p.d}
                                                        reviewed={isReviewed(p.d)}
                                                        collapsed={isCollapsed(p.d)}
                                                        {...viewerProps(
                                                          currentWorkspace,
                                                          range?.base ?? pr.commits!.mergeBase,
                                                          range?.head,
                                                          openedPath(p.d),
                                                        )}
                                                      />
                                                    </div>
                                                  ),
                                              )}
                                            </div>
                                          </div>
                                        </ProseThreads>
                                      </section>
                                    ))}
                                  </Virtualizer>
                                )}
                            </>
                          )}
                        </div>
                      </RetainedCanvas>
                    </PreserveReviewScroll>
                  )}
                </div>
              </div>
            )}
          </div>
          {currentWorkspace && agentsOpen && (
            <>
              <Splitter fromEnd min={240} max={800} onResize={setAgentsWidth} />
              <div
                onPointerDownCapture={() => activateFindPane("chat")}
                onFocusCapture={() => activateFindPane("chat")}
                style={{ width: agentsWidth }}
                className={cn(
                  "flex min-w-60 flex-col border-l pt-[var(--ui-toolbar-height)]",
                  divider,
                )}
              >
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <Agents
                    key={currentWorkspace.id}
                    workspace={currentWorkspace}
                    onViewThread={viewThread}
                  />
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// Where the canvas is scrolled: its offset, and the file diff at its top with how far it is scrolled past.
function scrollOf(scroller: HTMLElement): Scroll {
  const box = scroller.getBoundingClientRect();
  const el = document
    .elementFromPoint(box.left + box.width / 2, box.top + 1)
    ?.closest<HTMLElement>('[id^="diff:"]');
  return el && scroller.contains(el)
    ? { top: scroller.scrollTop, anchor: el.id, offset: box.top - el.getBoundingClientRect().top }
    : { top: scroller.scrollTop, offset: 0 };
}

// A stale Guide stays readable; actions use core writes and their normal invalidation events.
function GuideStaleNotice({ workspaceId }: { workspaceId: number }) {
  const automatic = useQuery(core("getAutoUpdate", workspaceId));
  const run = useQuery(core("getGuideRun", workspaceId)).data;
  return (
    <div data-stale-guide-banner className="shrink-0 pt-[var(--ui-toolbar-height)]">
      <StaleGuideBanner
        running={run?.state === "running"}
        automatic={automatic.data !== false}
        onRefresh={() => window.coxswain.regenerateGuide(workspaceId)}
        onEnableAutomatic={() => window.coxswain.setAutoUpdate(workspaceId, true)}
      />
    </div>
  );
}

function WorkspaceLoading() {
  return (
    <div className="review-canvas flex flex-1 bg-neutral-50 dark:bg-neutral-950">
      <Centered>
        <span
          role="status"
          className="flex items-center gap-2 transition-opacity delay-100 duration-75 starting:opacity-0"
        >
          <SpinnerIcon /> Loading workspace…
        </span>
      </Centered>
    </div>
  );
}

// Being written (glossary): a turn that changed the view still runs, so more may come. Above the view, not in its
// scroll, so it stays in sight.
function WritingViewNotice() {
  return (
    <div
      className={cn(
        "flex items-center gap-2 border-b bg-neutral-50 px-4 py-1.5 text-xs dark:bg-neutral-900",
        divider,
        muted,
      )}
    >
      <SpinnerIcon />
      The agent is updating the Guide. Read on; more may come.
    </div>
  );
}

function GuideProgress({ workspaceId, hasGuide }: { workspaceId: number; hasGuide: boolean }) {
  const job = useQuery(core("getGuideRun", workspaceId)).data;
  if (!job || (job.state !== "running" && job.state !== "failed")) return null;
  const label = match({ state: job.state, hasGuide })
    .with({ state: "running", hasGuide: true }, () => "Updating guide…")
    .with({ state: "running", hasGuide: false }, () => "Generating guide…")
    .with({ state: "failed" }, () => "Guide update failed")
    .exhaustive();
  return (
    <div role="status" className={cn("flex shrink-0 items-center gap-2 px-4 py-2 text-xs", muted)}>
      {job.state === "running" && <SpinnerIcon />}
      <span title={job.error ?? undefined}>{label}</span>
      {job.sessionId && (
        <Button
          variant="link"
          onClick={async () => {
            if (!job.sessionId) return;
            setAgentPane(workspaceId, { picked: job.sessionId, newAgent: null });
            await window.coxswain.pickAgentSession(job.sessionId);
            await window.coxswain.setAgentPaneOpen(true);
          }}
        >
          View session
        </Button>
      )}
      {job.state === "failed" && (
        <>
          <span className="min-w-0 flex-1 truncate" title={job.error ?? undefined}>
            {job.error}
          </span>
          <Button variant="link" onClick={() => void window.coxswain.regenerateGuide(workspaceId)}>
            Retry
          </Button>
        </>
      )}
    </div>
  );
}

function UpdateGuideDialog({ workspaceId, onClose }: { workspaceId: number; onClose: () => void }) {
  const query = useQuery(core("getGuideInstructions", workspaceId));
  const settings = useQuery(core("getGuideSettings"));
  const [override, setOverride] = useState<GuideOverride>({});
  const [instructions, setInstructions] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const update = async () => {
    if (!query.isSuccess || !settings.isSuccess || saving) return;
    setSaving(true);
    setError(undefined);
    try {
      await window.coxswain.regenerateGuide(workspaceId, instructions ?? query.data, override);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };
  return (
    <Dialog
      title="Update Guide"
      subtitle="Choose what the guide should focus on."
      onClose={onClose}
    >
      <DialogBody className="flex flex-col gap-3">
        <label htmlFor="guide-instructions" className="text-[13px] font-medium">
          Guide instructions
        </label>
        <TextArea
          autoFocus
          id="guide-instructions"
          long
          rows={5}
          aria-label="Guide instructions"
          placeholder="For example: focus on architecture and data flow, with concise explanations."
          disabled={!query.isSuccess || saving}
          value={instructions ?? query.data ?? ""}
          onChange={(e) => setInstructions(e.target.value)}
          onSubmit={update}
        />
        {(error || query.isError) && (
          <ErrorText>{error ?? "Couldn’t load Guide instructions."}</ErrorText>
        )}
        <p className={cn("text-xs leading-5", muted)}>Saved for future automatic updates too.</p>
        {settings.data && (
          <div className="mt-2 border-t pt-4" style={{ borderColor: "var(--review-file-border)" }}>
            <GuideRunOptions
              workspaceId={workspaceId}
              settings={settings.data}
              value={override}
              override
              disabled={saving}
              onChange={(value) => setOverride((before) => ({ ...before, ...value }))}
            />
            <p className={cn("mt-3 text-xs", muted)}>
              Changing the agent starts a new Guide session. Model and effort overrides apply to
              this update only.
            </p>
          </div>
        )}
        {settings.isError && <ErrorText>Couldn’t load Guide defaults.</ErrorText>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={onClose}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!query.isSuccess || !settings.isSuccess || saving}
          onClick={update}
        >
          {saving ? "Starting…" : "Update Guide"}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
