import { useQuery } from "@tanstack/react-query";
import { match } from "ts-pattern";
import { Glass, GlassIsland, ui } from "electron-glasskit/react";
import { useNativeControls, useNativeOcclusion } from "./components/NativeToolbar";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import type { PullRequestDetails, PullRequestTitle } from "../../core/github";
import type { Workspace } from "../../core/workspaces";
import { Button, ToggleButton } from "./components/button";
import {
  GlobeIcon,
  GitPullRequestIcon,
  PanelRightIcon,
  SlidersIcon,
  PanelLeftIcon,
  GitHubIcon,
  githubMark,
} from "./components/icons";
import { cn, divider, noDrag, titleBar } from "./components/styles";
import { core, showApproval } from "./queries";

const workspaceChrome = { sidebar: 32, actions: 168 };
type Props = {
  title: string;
  queueOpen: boolean;
  onToggleQueue: () => void;
  current: Workspace | undefined;
  agentsOpen: boolean;
  onToggleAgents: () => void;
  onSettings: () => void;
  paneOpen: boolean;
  onTogglePane: () => void;
  onShowPr: () => void;
  prOpen: boolean;
  pullRequest: PullRequestDetails | null;
  queuedPull: PullRequestTitle | undefined;
  openedHead: string | undefined;
};

export function WorkspaceBar(props: Props) {
  const {
    current,
    agentsOpen,
    onToggleAgents,
    onSettings,
    paneOpen,
    onTogglePane,
    onShowPr,
    prOpen,
    pullRequest,
  } = props;
  const openPreview = async () => {
    const deployments = pullRequest?.deployments ?? [];
    if (deployments.length === 1) {
      window.open(deployments[0].url);
      return;
    }
    if (!deployments.length) return;
    const picked = await window.coxswain.showPickMenu(
      deployments.map((d) => d.environment || d.url),
      -1,
    );
    if (picked !== null && deployments[picked]) window.open(deployments[picked].url);
  };
  const shown = current?.id;
  useEffect(() => {
    if (shown === undefined) return;
    // Clearing "done" changes the session's state, which the core sends, and so its status (queries.ts).
    const seen = () => window.coxswain.seeAgentSessions(shown);
    void seen();
    return () => void seen();
  }, [shown]);
  // The queue already knows the target before the full conversation and checks arrive.
  const target = pullRequest ?? props.queuedPull;
  const approval = current &&
    target?.state === "open" &&
    current.prNumber === target.number &&
    target.author !== target.viewer && (
      <Approval
        key={`${current.id}:${target.id}:${target.head}:${target.viewer}`}
        workspaceId={current.id}
        pr={target}
        ready={!!props.openedHead && props.openedHead === target.head}
      />
    );
  return (
    <NativeWorkspaceBar {...props} approval={approval}>
      <div className={cn(titleBar, "workspace-bar gap-2 border-b pr-3 pl-24 text-xs", divider)}>
        <ToggleButton
          on={props.queueOpen}
          icon
          title="Toggle PR queue"
          aria-label="Toggle PR queue"
          className={cn("size-8 shrink-0 rounded-full", noDrag)}
          onClick={props.onToggleQueue}
        >
          <GitPullRequestIcon />
        </ToggleButton>
        <ToggleButton
          on={paneOpen}
          icon
          title="Show or hide the file sidebar (⌘B)"
          aria-label="Toggle file sidebar"
          className={cn("workspace-sidebar-toggle size-8 shrink-0 rounded-full", noDrag)}
          onClick={onTogglePane}
        >
          <PanelLeftIcon />
        </ToggleButton>
        <span title={props.title} className="flex-1 truncate text-center font-medium">
          {props.title}
        </span>
        <div className={cn("workspace-actions flex shrink-0 items-center gap-1 p-1", noDrag)}>
          <ToggleButton
            on={prOpen}
            title="Open pull request overview"
            aria-label="Open pull request overview"
            className="min-w-7 text-xs font-semibold"
            disabled={!pullRequest}
            onClick={onShowPr}
          >
            PR
          </ToggleButton>
          <Button
            variant="ghost"
            title="Open pull request on GitHub"
            aria-label="Open on GitHub"
            className="size-7 p-1"
            disabled={!pullRequest}
            onClick={() => pullRequest && window.open(pullRequest.url)}
          >
            <GitHubIcon />
          </Button>
          <Button
            variant="ghost"
            title="Open preview environment"
            aria-label="Open preview environment"
            className="size-7 p-1"
            disabled={!pullRequest?.deployments.length}
            onClick={() => void openPreview()}
          >
            <GlobeIcon />
          </Button>
          <Button
            variant="ghost"
            title="Settings"
            aria-label="Settings"
            className={cn("shrink-0 p-1", noDrag)}
            onClick={onSettings}
          >
            <SlidersIcon />
          </Button>{" "}
          <ToggleButton
            on={agentsOpen}
            icon
            title={agentsOpen ? "Hide the right sidebar" : "Show the right sidebar"}
            aria-label={agentsOpen ? "Hide the right sidebar" : "Show the right sidebar"}
            disabled={!current}
            className={cn("shrink-0", noDrag)}
            onClick={onToggleAgents}
          >
            <PanelRightIcon />
          </ToggleButton>
        </div>
        {approval}
      </div>
    </NativeWorkspaceBar>
  );
}

function Approval({
  workspaceId,
  pr,
  ready,
}: {
  workspaceId: number;
  pr: PullRequestDetails | PullRequestTitle;
  ready: boolean;
}) {
  const native = useNativeControls();
  const occluded = useNativeOcclusion();
  const [state, setState] = useState<"Approve" | "Confirm" | "Approving…" | "Approved">("Approve");
  const [error, setError] = useState("");
  const approved =
    "reviewers" in pr
      ? pr.reviewers.some((r) => r.login === pr.viewer && r.state === "approved")
      : pr.viewerApproved;
  const label = approved ? "Approved" : state;
  const disabled = !ready || occluded || label === "Approving…" || label === "Approved";
  useEffect(() => {
    if (state !== "Confirm") return;
    const cancel = () => setState("Approve");
    if (disabled) return cancel();
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    const timer = window.setTimeout(cancel, 5000);
    window.addEventListener("blur", cancel);
    window.addEventListener("keydown", escape);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("blur", cancel);
      window.removeEventListener("keydown", escape);
    };
  }, [state, disabled]);
  const press = async () => {
    if (disabled) return;
    setError("");
    if (state === "Approve") return setState("Confirm");
    setState("Approving…");
    const result = await window.coxswain
      .approvePullRequest(workspaceId, pr.id, pr.head)
      .catch((e: Error) => ({ status: "error" as const, message: e.message }));
    if (result.status === "ok") {
      showApproval(pr);
      return setState("Approved");
    }
    setError(result.status === "error" ? result.message : "Sign in to GitHub with gh.");
    setState("Approve");
  };
  const help = ready
    ? `${label} PR #${pr.number}`
    : `Waiting for workspace to match PR #${pr.number}`;
  if (native)
    return (
      <>
        {error && (
          <GlassIsland
            className="relative h-8 min-w-0 flex-1"
            zIndex={1}
            content={ui.text(error, { font: { size: 12 }, lineLimit: 2, help: error })}
          />
        )}
        <GlassIsland
          className={cn("relative h-7 w-24 shrink-0", noDrag)}
          zIndex={1}
          onPress={press}
          content={ui.button({
            id: "approve",
            label: ui.text(label, {
              foreground: "#ffffff",
              font: { size: 12, weight: "semibold" },
            }),
            background: { shape: "capsule", color: label === "Confirm" ? "#116329" : "#1a7f37" },
            frame: { width: 96, height: 28 },
            disabled,
            help,
            accessibilityLabel: help,
          })}
        />
      </>
    );
  return (
    <>
      {error && (
        <span
          role="alert"
          title={error}
          className="max-w-[40%] truncate text-red-600 dark:text-red-400"
        >
          {error}
        </span>
      )}
      <Button
        variant="ghost"
        className={cn("approve-pr h-7 w-24 shrink-0 text-xs font-semibold", noDrag)}
        title={help}
        disabled={disabled}
        onClick={press}
      >
        {label}
      </Button>
    </>
  );
}

function NativeWorkspaceBar(props: Props & { children: ReactNode; approval: ReactNode }) {
  const appearance = useQuery(core("getAppearance")).data;
  const systemDark = useSyncExternalStore(
    (listener) => {
      const media = matchMedia("(prefers-color-scheme: dark)");
      media.addEventListener("change", listener);
      return () => media.removeEventListener("change", listener);
    },
    () => matchMedia("(prefers-color-scheme: dark)").matches,
  );
  const dark = appearance === "dark" || ((!appearance || appearance === "system") && systemDark);
  const native = useNativeControls();
  const occluded = useNativeOcclusion();
  if (!native) return props.children;
  const iconButton = (id: string, symbol: string, title: string, selected = false) =>
    ui.button({
      id,
      label: ui.symbol(symbol, { size: 15 }),
      frame: { width: 28, height: 28 },
      accessibilityLabel: title,
      help: title,
      background: selected ? { color: "#80808033", shape: "capsule" } : undefined,
      disabled: occluded || (id === "toggle-agents" && !props.current),
    });
  const actionsNode = ui.hstack(
    {
      spacing: 4,
      padding: 4,
      frame: { width: workspaceChrome.actions, height: 32 },
      glass: { shape: "capsule" },
    },
    [
      {
        ...iconButton("pr-overview", "doc.text", "Open pull request overview", props.prOpen),
        label: ui.text("PR", { font: { size: 12, weight: "semibold" } }),
        disabled: occluded || !props.pullRequest,
      },
      {
        ...iconButton("open-github", "arrow.up.right.square", "Open on GitHub"),
        label: ui.shape(
          { type: "path", d: githubMark, viewBox: [16, 16] },
          { frame: { width: 14, height: 14 }, fill: dark ? "#f5f5f5" : "#262626" },
        ),
        disabled: occluded || !props.pullRequest,
      },
      ...(props.pullRequest && props.pullRequest.deployments.length > 1
        ? [
            ui.menu({
              id: "preview-menu",
              label: ui.symbol("globe", { size: 15 }),
              frame: { width: 28, height: 28 },
              accessibilityLabel: "Open preview environment",
              help: "Open preview environment",
              disabled: occluded,
              items: props.pullRequest.deployments.map((d, i) => ({
                id: `preview:${i}`,
                title: d.environment || d.url,
              })),
            }),
          ]
        : [
            {
              ...iconButton("open-preview", "globe", "Open preview environment"),
              disabled: occluded || !props.pullRequest?.deployments.length,
            },
          ]),
      iconButton("settings", "slider.horizontal.3", "Settings"),
      iconButton(
        "toggle-agents",
        "sidebar.right",
        props.agentsOpen ? "Hide the right sidebar" : "Show the right sidebar",
        props.agentsOpen,
      ),
    ],
  );
  const press = ({ node }: { node: string }) => {
    match(node)
      .with("open-github", () => {
        if (props.pullRequest) window.open(props.pullRequest.url);
      })
      .with("open-preview", () => {
        const deployment = props.pullRequest?.deployments[0];
        if (deployment) window.open(deployment.url);
      })
      .when(
        (id) => id.startsWith("preview:"),
        (id) => {
          const deployment = props.pullRequest?.deployments[Number(id.slice(8))];
          if (deployment) window.open(deployment.url);
        },
      )
      .with("toggle-queue", props.onToggleQueue)
      .with("toggle-sidebar", () => props.onTogglePane())
      .with("toggle-agents", () => props.onToggleAgents())
      .with("settings", () => props.onSettings())
      .with("pr-overview", () => props.onShowPr())
      .otherwise(() => {});
  };
  return (
    <div className={cn(titleBar, "workspace-bar workspace-bar-native w-full gap-2 pr-3 pl-24")}>
      <Glass
        className="pointer-events-none absolute inset-0"
        cornerRadius={0}
        passthrough
        zIndex={0}
      />
      <GlassIsland
        className={cn("relative size-8 shrink-0", noDrag)}
        zIndex={1}
        content={{
          ...iconButton("toggle-queue", "list.bullet", "Toggle PR queue", props.queueOpen),
          frame: { width: 32, height: 32 },
          glass: { shape: "circle", interactive: true },
        }}
        onPress={press}
      />
      <GlassIsland
        className={cn("relative h-8 shrink-0", noDrag)}
        style={{ width: workspaceChrome.sidebar }}
        zIndex={1}
        content={ui.button({
          id: "toggle-sidebar",
          disabled: occluded,
          label: ui.symbol("sidebar.left", { size: 16 }),
          frame: { width: 32, height: 32 },
          glass: { shape: "circle", interactive: true },
          background: props.paneOpen ? { color: "#80808033", shape: "circle" } : undefined,
          accessibilityLabel: "Toggle file sidebar",
          help: "Show or hide the file sidebar (⌘B)",
        })}
        onPress={press}
      />
      <GlassIsland
        className="relative h-8 min-w-0 flex-1"
        zIndex={1}
        content={ui.text(props.title, {
          lineLimit: 1,
          font: { size: 12, weight: "medium" },
          frame: { minWidth: 0, maxWidth: "infinity" },
        })}
      />
      <GlassIsland
        className={cn("relative h-8 shrink-0", noDrag)}
        style={{ width: workspaceChrome.actions }}
        zIndex={1}
        content={{ ...actionsNode, disabled: occluded }}
        onPress={press}
      />
      {props.approval}
    </div>
  );
}
