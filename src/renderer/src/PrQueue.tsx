import { useQueries, useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useRef } from "react";
import type { PullRequest } from "../../core/github";
import { match } from "ts-pattern";
import type { Workspace } from "../../core/workspaces";
import { queueFilters } from "../../shared/ui-preferences";
import { Button } from "./components/button";
import { Input } from "./components/field";
import {
  CheckIcon,
  ExclamationSquareIcon,
  FilterIcon,
  GitBranchIcon,
  GitMergeIcon,
  GitPullRequestIcon,
  SlidersIcon,
  SortIcon,
  XIcon,
} from "./components/icons";
import { cn, divider, muted, selectable, sidebarMeta, sidebarTitle } from "./components/styles";
import { otherPulls, type queueRows } from "./pr-queue";
import type { useQueuePulls } from "./useQueuePulls";
import { core } from "./queries";
import { useUiPreferences } from "./ui-preferences";
import { workspacePrColor, workspacePrSymbol } from "./workspace-pr-color";

const agents = {
  waiting: ["Agent needs your approval", "bg-amber-500"],
  working: ["Agent working", "animate-pulse bg-blue-500"],
  done: ["Agent done", "bg-green-600 dark:bg-green-500"],
};
const date = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });

export function PrQueue(props: {
  repos: ReturnType<typeof useQueuePulls>["repos"];
  live: ReturnType<typeof useQueuePulls>["live"];
  checking: boolean;
  onOpen: (projectId: number, pull: PullRequest) => Promise<void>;
  rows: ReturnType<typeof queueRows>;
  current?: number;
  search: string;
  onSearch: (value: string) => void;
  onSelect: (w: Workspace) => void;
  onClose: (w: Workspace) => void;
  settingsOpen: boolean;
  settingsActive: boolean;
  onSelectSettings: () => void;
  onCloseSettings: () => void;
}) {
  const preference = useUiPreferences();
  const [sort, setSort] = preference("queueSort");
  const [descending, setDescending] = preference("queueDescending");
  const sortDescription = `${sort}, ${descending ? "descending" : "ascending"}`;
  const [queueFilter, setQueueFilter] = preference("queueFilter");
  const filtered = queueFilter !== "All workspaces";
  const statuses = useQuery(core("listAgentStatuses")).data ?? {};
  const list = useRef<HTMLDivElement>(null);
  const searchRepos = props.search.trim() ? props.repos : [];
  const remote = useQueries({
    queries: searchRepos.map(({ owner, name }) => core("listPullRequests", owner, name)),
  });
  const results = searchRepos.flatMap(({ github, projectId, numbers }, i) => {
    const data = remote[i].data;
    if (data?.status !== "ok") return [];
    return otherPulls(github, data.pulls, numbers, props.search).map((pull) => ({
      github,
      projectId,
      pull,
    }));
  });
  const loading = remote.some((q) => q.isPending);
  const ids = props.rows.map((r) => r.workspace.id).join(",");
  const filter = `${sort}:${descending}:${queueFilter}:${props.checking}:${props.search}`;
  const previous = useRef<{ filter: string; nodes: HTMLElement[] }>(null);
  useLayoutEffect(() => {
    const parent = list.current;
    if (!parent) return;
    const nodes = [...parent.querySelectorAll<HTMLElement>("[data-queued]")];
    const before = previous.current;
    previous.current = { filter, nodes };
    if (
      !before ||
      before.filter !== filter ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    // Animate only membership changes. A departing row is inert and no longer participates in selection.
    const ghosts: HTMLElement[] = [];
    for (const [index, node] of before.nodes.entries()) {
      if (node.isConnected) continue;
      const ghost = node.cloneNode(true) as HTMLElement;
      ghost.inert = true;
      ghost.removeAttribute("data-sidebar-current");
      ghost.removeAttribute("data-queued");
      ghost.querySelector("[role=tab]")?.removeAttribute("role");
      ghost.querySelector("[aria-selected]")?.removeAttribute("aria-selected");
      parent.insertBefore(
        ghost,
        before.nodes.slice(index + 1).find((n) => n.isConnected) ??
          parent.querySelector("[data-other]"),
      );
      ghosts.push(ghost);
    }
    const old = new Set(before.nodes);
    const added = nodes.filter((node) => !old.has(node));
    const collapsed = {
      height: "0px",
      marginBottom: "0px",
      opacity: 0,
    };
    for (const node of [...added, ...ghosts]) {
      const leaving = node.inert;
      const animation = node.animate([collapsed, { opacity: 0, offset: 0.35 }, {}], {
        duration: 180,
        easing: "ease-in-out",
        fill: leaving ? "forwards" : "none",
        direction: leaving ? "reverse" : "normal",
      });
      if (leaving) animation.onfinish = () => node.remove();
    }
    return () => ghosts.forEach((node) => node.remove());
  }, [ids, filter]);
  const active = props.rows.findIndex((r) => r.workspace.id === props.current);
  const selectedId = props.settingsActive ? undefined : props.rows[active]?.workspace.id;
  useEffect(() => {
    const parent = list.current;
    if (!parent || !selectedId) return;
    // The departing row still occupies the space its neighbor will move into.
    if (parent.querySelector("[inert]")) return;
    parent.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [selectedId, sort, descending]);
  return (
    <aside
      aria-label="PR queue"
      className={cn(
        "pr-queue workspace-sidebar flex shrink-0 flex-col border-r pt-[var(--ui-toolbar-height)] text-xs",
        divider,
      )}
    >
      <div className="px-4 py-2">
        <div className="-mr-2 mb-1 flex items-center gap-1">
          <h2 className={cn(sidebarTitle, "whitespace-nowrap")}>PR queue</h2>
          <span className={cn("mr-auto ml-1 tabular-nums", sidebarMeta)}>{props.rows.length}</span>
          <Button
            variant="ghost"
            className={cn("p-1", filtered ? selectable(true) : muted)}
            aria-label="Filter PR queue"
            aria-description={queueFilter}
            aria-haspopup="menu"
            title={`Filter PR queue: ${queueFilter}`}
            onClick={async () => {
              const index = await window.coxswain.showPickMenu(
                [...queueFilters],
                queueFilters.indexOf(queueFilter),
              );
              if (queueFilters[index]) setQueueFilter(queueFilters[index]);
            }}
          >
            <FilterIcon />
          </Button>
          <Button
            variant="ghost"
            className={cn("p-1", muted)}
            aria-label="Sort PR queue"
            aria-description={sortDescription}
            aria-haspopup="menu"
            title={`Sort PR queue: ${sortDescription}`}
            onClick={async () => {
              const choice = await window.coxswain.showQueueSortMenu(sort, descending);
              if (typeof choice === "boolean") setDescending(choice);
              else setSort(choice);
            }}
          >
            <SortIcon descending={descending} />
          </Button>
        </div>
        <Input
          type="search"
          aria-label="Search PR queue"
          className="w-full"
          placeholder="Search across repositories"
          value={props.search}
          onChange={(e) => props.onSearch(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              if (props.rows[0]) props.onSelect(props.rows[0].workspace);
              else if (results[0]) void props.onOpen(results[0].projectId, results[0].pull);
            }
            if (e.key === "ArrowDown")
              list.current?.querySelector<HTMLButtonElement>("[role=tab]")?.focus();
          }}
        />
      </div>
      <div
        ref={list}
        role="tablist"
        aria-orientation="vertical"
        aria-label="Workspaces"
        className="min-h-0 flex-1 overflow-y-auto pr-4 pb-2 pl-2 [scrollbar-gutter:stable]"
        onKeyDown={(e) => {
          const buttons = [...e.currentTarget.querySelectorAll<HTMLButtonElement>("[role=tab]")];
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = match(e.key)
            .with("ArrowDown", () => (i + 1) % buttons.length)
            .with("ArrowUp", () => (i + buttons.length - 1) % buttons.length)
            .with("Home", () => 0)
            .with("End", () => buttons.length - 1)
            .otherwise(() => null);
          if (next === null || !buttons[next]) return;
          e.preventDefault();
          buttons[next].focus();
          // Moving focus through GitHub results must not create workspaces.
          if (buttons[next].classList.contains("queue-row")) buttons[next].click();
        }}
      >
        {props.checking && <p className={cn("p-2", muted)}>Checking PR status…</p>}
        {!props.checking && !props.rows.length && !results.length && !loading && (
          <p className={cn("p-4 text-center", muted)}>
            {props.search.trim() || filtered ? "No matching PRs or branches" : "Queue empty"}
          </p>
        )}
        {props.rows.map(({ workspace: w, pull, title, meta, label }, index) => {
          const selected = index === active && !props.settingsActive;
          const status = statuses[w.id] ?? "idle";
          const agent =
            status !== "idle" && !(selected && status === "done") ? agents[status] : null;
          const requested = pull?.requestedAt ? new Date(pull.requestedAt) : null;
          const icon = match(workspacePrSymbol(pull))
            .with("checkmark.square.fill", () => <CheckIcon boxed filled />)
            .with("exclamationmark.square.fill", () => <ExclamationSquareIcon />)
            .with("arrow.triangle.merge", () => <GitMergeIcon />)
            .otherwise(() => (w.prNumber === null ? <GitBranchIcon /> : <GitPullRequestIcon />));
          return (
            <div
              key={w.id}
              data-queued={w.id}
              data-sidebar-row="true"
              data-sidebar-current={selected}
              className="guide-nav-item group relative mb-1 overflow-hidden"
              onContextMenu={async () => {
                if ((await window.coxswain.showWorkspaceMenu()) === "remove") props.onClose(w);
              }}
            >
              <Button
                variant="ghost"
                role="tab"
                aria-selected={selected}
                tabIndex={index === Math.max(active, 0) ? 0 : -1}
                data-sidebar-nav="open"
                className="queue-row w-full gap-2 p-2 text-left"
                title={[
                  title,
                  meta,
                  pull?.headRef ?? w.branch,
                  pull && props.live.get(w.id) !== pull ? `Last known status: ${label}` : label,
                  requested && `Review requested ${requested.toLocaleString()}`,
                  agent?.[0],
                ]
                  .filter(Boolean)
                  .join("\n")}
                onClick={() => props.onSelect(w)}
              >
                <span
                  className={cn("flex h-5 w-4 shrink-0 items-center self-start", muted)}
                  style={pull ? { color: workspacePrColor(pull) } : undefined}
                >
                  {icon}
                </span>
                <span className="flex min-w-0 flex-1 flex-col leading-relaxed">
                  <span className={cn("line-clamp-2 pr-5 wrap-anywhere", sidebarTitle)}>
                    {title}
                  </span>
                  {meta && <span className={cn("truncate", sidebarMeta)}>{meta}</span>}
                  <span className="flex items-center gap-2 text-[11px]">
                    {label}
                    {agent && (
                      <span
                        className={cn("size-2 shrink-0 rounded-full", agent[1])}
                        title={agent[0]}
                        aria-label={agent[0]}
                      />
                    )}
                    {requested && (
                      <span
                        className={cn("ml-auto shrink-0", sidebarMeta)}
                        title={`Review requested ${requested.toLocaleString()}`}
                      >
                        {date.format(requested)}
                      </span>
                    )}
                  </span>
                </span>
              </Button>
              <Button
                variant="ghost"
                className="absolute top-1 right-0 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100"
                aria-label={`Close ${title}`}
                title="Close workspace"
                tabIndex={-1}
                onClick={() => props.onClose(w)}
              >
                <XIcon />
              </Button>
            </div>
          );
        })}
        <div data-other>
          {results.length > 0 && (
            <h3 className={cn("px-2 pt-3 pb-1", muted)}>Other open PRs · {results.length}</h3>
          )}
          {results.map(({ github, projectId, pull }) => {
            return (
              <Button
                variant="ghost"
                key={`${github}#${pull.number}`}
                role="tab"
                aria-selected={false}
                tabIndex={-1}
                data-sidebar-row="true"
                className="repo-result w-full gap-2 p-2 text-left"
                title={`Open ${github}#${pull.number} · ${pull.headRef}`}
                onClick={() => void props.onOpen(projectId, pull)}
              >
                <span className={cn("flex h-5 w-4 shrink-0 items-center self-start", muted)}>
                  <GitPullRequestIcon />
                </span>
                <span className="min-w-0 flex-1 leading-relaxed">
                  <span className={cn("line-clamp-2 wrap-anywhere", sidebarTitle)}>
                    {pull.title}
                  </span>
                  <span className={cn("block truncate", sidebarMeta)}>
                    #{pull.number} · {github}
                    {pull.author && ` · @${pull.author}`}
                    {pull.draft && " · Draft"}
                  </span>
                </span>
                <span className={muted}>+</span>
              </Button>
            );
          })}
          {loading && <p className={cn("p-2", muted)}>Loading open PRs…</p>}
          {remote.map(
            (q, i) =>
              (q.isError || (q.data && q.data.status !== "ok")) && (
                <div key={props.repos[i].github} className="p-2">
                  Couldn’t load {props.repos[i].github}.{" "}
                  <Button variant="link" onClick={() => void q.refetch()}>
                    Retry
                  </Button>
                </div>
              ),
          )}
        </div>
      </div>
      {props.settingsOpen && (
        <div
          className="guide-nav-item mx-2 my-1 flex items-center"
          data-sidebar-row="true"
          data-sidebar-current={props.settingsActive}
        >
          <Button
            variant="ghost"
            aria-pressed={props.settingsActive}
            data-sidebar-nav="open"
            onClick={props.onSelectSettings}
            className="guide-section-link flex-1 gap-2 p-2"
            style={{ justifyContent: "flex-start" }}
          >
            <SlidersIcon />
            Settings
          </Button>
          <Button variant="ghost" aria-label="Close Settings" onClick={props.onCloseSettings}>
            <XIcon />
          </Button>
        </div>
      )}
    </aside>
  );
}
