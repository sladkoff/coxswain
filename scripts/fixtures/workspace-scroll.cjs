// Reuse the synthetic workspaces; no real repositories, accounts or agent processes.
require("./flickering.cjs");
if (process.argv.includes("--long-queue")) {
  const views = window.coxswain.listViews;
  const gate = new Promise((resolve) => {
    window.fixture.releaseGuide = resolve;
  });
  window.coxswain.listViews = async (id) => {
    if (id === 30) await gate;
    return views(id);
  };
  const read = window.coxswain.readFileAt;
  const fileGate = new Promise((resolve) => {
    window.fixture.releaseFile = resolve;
  });
  window.coxswain.readFileAt = async (id, ...args) => {
    if (id === 31) await fileGate;
    return read(id, ...args);
  };
  const list = window.coxswain.listWorkspaces;
  window.coxswain.listProjects = async () => [{ id: 1, name: "queue", github: "fixture/queue" }];
  window.coxswain.listPullRequestTitles = async () => ({
    status: "ok",
    pulls: [31, 32, 33].map((number) => ({
      number,
      title: `workspace-${number}`,
      state: number === 33 ? "closed" : "merged",
    })),
  });
  window.coxswain.readPullRequest = async () => ({ status: "error" });
  window.coxswain.listWorkspaces = async () => {
    const [first, second] = await list();
    return [
      first,
      ...Array.from({ length: 39 }, (_, i) => ({
        ...second,
        id: i + 2,
        prNumber: [31, 32, 33].includes(i + 2) ? i + 2 : null,
        branch: `workspace-${i + 2}`,
      })),
    ].filter((w) => !window.fixture.removed.includes(w.id));
  };
  window.fixture.removed = [];
  window.coxswain.confirm = async () => window.fixture.confirmClose ?? true;
  window.coxswain.removeWorkspace = async (id) => {
    window.fixture.removed.push(id);
    window.fixture.workspacesChanged();
  };
}
const entry = {
  id: 1,
  workspaceId: 1,
  kind: "question",
  body: "Explain this migration",
  parentId: null,
  viewId: null,
  path: "a.ts",
  side: "new",
  startLine: 1,
  endLine: 1,
  code: "const value = 2;",
  base: "base",
  head: "head-1",
  createdAt: "2026-09-28T10:00:00Z",
  resolvedAt: null,
  state: "current",
  shown: true,
};
Object.assign(window.coxswain, {
  onQuestionQueued: () => () => {},
  onJobs: () => () => {},
  watchWorkspace: async () => {},
  prioritizeFileReads: async () => {},
  seeAgentSessions: async () => {},
  getClosedWorkspaceTabs: async () => [],
  listChangedSinceReview: async () => [],
  listAgentStatuses: async () => [],
  getAgentPaneOpen: async () => false,
  getAutoUpdate: async () => false,
  getAutoReviewWorkspaces: async () => false,
  getCommentToAgent: async () => true,
  getPostComments: async () => false,
  getAppearance: async () => "dark",
  getSoftDark: async () => false,
  getCodeTheme: async () => "default",
  getGuideRun: async () => null,
  getUiPreferences: async () => ({
    queueOpen: true,
    queueWidth: 288,
    queueSort: "Review requested",
    queueDescending: false,
    queueFilter: window.fixture.queueFilter ?? "All workspaces",
    autoCloseMerged: window.fixture.autoClose ?? false,
    leftWidth: 336,
    agentsWidth: 416,
    paneOpen: true,
    history: "commits",
    historyOpen: false,
    groupChanges: true,
    guideDescriptionPosition: "beside",
    historyHeight: null,
    guideOptions: {
      showResolved: true,
      onlyFilesWithThreads: false,
      showAgentThreads: true,
      showComments: true,
      hiddenAuthors: [],
      shownAuthors: [],
    },
    viewSettings: { diffStyle: "unified", showReviewed: true, layout: "tree" },
  }),
  currentUser: async () => null,
  uncommitted: async () => ({ status: "ok", head: "head-1", files: [] }),
  listReviewed: async () => [],
  listEntries: async (id) =>
    id === 1
      ? [
          entry,
          {
            ...entry,
            id: 2,
            parentId: 1,
            kind: "answer",
            body: "Previous answer paragraph.\n\n".repeat(150),
          },
        ]
      : [],
});
