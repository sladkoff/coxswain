export type GuideOptions = {
  showResolved: boolean;
  onlyFilesWithThreads: boolean;
  showAgentThreads: boolean;
  showComments: boolean;
  hiddenAuthors: string[];
  shownAuthors: string[];
};
export type GuideDescriptionPosition = "beside" | "above";
export type ViewSettings = {
  diffStyle: "unified" | "split";
  showReviewed: boolean;
  layout: "tree" | "list";
};

export const queueSorts = ["Review requested", "PR number", "Title", "Author"] as const;
export type QueueSort = (typeof queueSorts)[number];
export const queueFilters = ["All workspaces", "Hide blocked PRs", "Blocked PRs only"] as const;
export type QueueFilter = (typeof queueFilters)[number];

export const defaultUiPreferences = {
  queueOpen: true,
  queueWidth: 288,
  queueSort: "Review requested" as QueueSort,
  queueDescending: false,
  queueFilter: "All workspaces" as QueueFilter,
  autoCloseMerged: false,
  leftWidth: 336,
  agentsWidth: 416,
  paneOpen: true,
  history: "commits" as "commits" | "turns",
  historyOpen: false,
  groupChanges: true,
  guideDescriptionPosition: "beside" as GuideDescriptionPosition,
  historyHeight: null as number | null,
  guideOptions: {
    showResolved: true,
    onlyFilesWithThreads: false,
    showAgentThreads: true,
    showComments: true,
    hiddenAuthors: [],
    shownAuthors: [],
  } as GuideOptions,
  viewSettings: { diffStyle: "unified", showReviewed: true, layout: "tree" } as ViewSettings,
};
export type UiPreferences = typeof defaultUiPreferences;
