// Run after pnpm build: pnpm exec electron scripts/check-workspace-scroll.cjs
// The real renderer, router and Pierre components, with synthetic preload data only.
const { app, BrowserWindow } = require("electron");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const temp = mkdtempSync(join(tmpdir(), "coxswain-workspace-scroll-"));
app.setPath("userData", temp);
let window;
const js = (code) => window.webContents.executeJavaScript(code, true);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(code, label) {
  for (let i = 0; i < 120; i++) {
    if (await js(code)) return;
    await pause(50);
  }
  throw new Error(`Timed out: ${label}`);
}
const action = (id) => js(`fixture.action(${JSON.stringify(id)})`);
const file = '[data-sidebar-file="a.ts"] [data-sidebar-nav="open"]';
const canvas = '[data-retained-canvas]:not([aria-hidden="true"]) .review-canvas';
const scroller = `${canvas} > .overflow-auto`;
async function returnToReadingPosition(surface) {
  await js(`(()=>{document.querySelector(${JSON.stringify(canvas)}).dispatchEvent(new WheelEvent('wheel', {bubbles:true}));
    window.readingScroller = document.querySelector(${JSON.stringify(scroller)});
    const file = readingScroller.querySelector('[id="diff:a.ts"]');
    readingScroller.scrollTop += file.getBoundingClientRect().top - readingScroller.getBoundingClientRect().top + 1800;})()`);
  await pause(250);
  const before = await js("readingScroller.scrollTop");
  assert.ok(before >= 1800, "fixture reads deep into the long inline conversation");
  await action("workspace:2");
  await until(
    "document.querySelector('[aria-selected=\"true\"]')?.textContent.includes('workspace-2')",
    "other workspace",
  );
  await action("workspace:1");
  await until(
    `!!document.querySelector(${JSON.stringify(scroller)})?.querySelector('[id="thread:1"]')`,
    "returning conversation",
  );
  const positions = await js(`(async()=>{
    const positions=[];
    for(let i=0;i<150;i++) {
      await new Promise(resolve=>requestAnimationFrame(resolve));
      const s=document.querySelector(${JSON.stringify(scroller)});
      // RetainedCanvas stages a cold canvas while code rows acquire their dimensions.
      if(s && getComputedStyle(s).visibility !== 'hidden') positions.push(s.scrollTop);
    }
    return positions;
  })()`);
  assert.ok(positions.length > 30, "sample the visible destination over multiple restore retries");
  assert.ok(
    positions.every((top) => Math.abs(top - before) < 2),
    `${surface}: expected ${before}, saw ${[...new Set(positions)]}`,
  );
  console.log(`PASS ${surface}: return preserves ${before}px without flicker`);
  // Repeated explicit picks must still leave the saved reading position and reveal the header.
  await js(`document.querySelector(${JSON.stringify(file)}).click()`);
  await until(
    `document.querySelector(${JSON.stringify(scroller)})?.scrollTop < ${before - 1000}`,
    "explicit file pick after restoring",
  );
  const picked = await js(`document.querySelector(${JSON.stringify(scroller)}).scrollTop`);
  await pause(200);
  assert.ok(
    Math.abs((await js(`document.querySelector(${JSON.stringify(scroller)}).scrollTop`)) - picked) <
      2,
  );
  console.log(`PASS ${surface}: explicit file pick takes over`);
}
app
  .whenReady()
  .then(async () => {
    window = new BrowserWindow({
      width: 1440,
      height: 950,
      show: true,
      webPreferences: {
        preload: join(__dirname, "fixtures/workspace-scroll.cjs"),
        additionalArguments: ["--long-queue"],
        contextIsolation: false,
        sandbox: false,
        backgroundThrottling: false,
      },
    });
    const errors = [];
    window.webContents.on("console-message", (event) => {
      if (event.level === "error") {
        errors.push(event.message);
        console.error(event.message);
      }
    });
    await window.loadFile(join(__dirname, "../out/renderer/index.html"));
    await until("!!document.querySelector('[title=\"The changed files\"]')", "workspace");
    await js("document.querySelector('[title=\"The changed files\"]').click()");
    await until(`!!document.querySelector(${JSON.stringify(file)})`, "Changes file");
    await js(`document.querySelector(${JSON.stringify(file)}).click()`);
    await until(
      `!!document.querySelector(${JSON.stringify(scroller)})?.querySelector('textarea')`,
      "inline conversation",
    );
    await pause(200);
    await returnToReadingPosition("Changes");
    await js("document.querySelector('[title=\"The guide’s sections and threads\"]').click()");
    await until(
      `!!document.querySelector('[data-retained-canvas="guide"] [id="diff:a.ts"] textarea')`,
      "Guide conversation",
    );
    await js(`document.querySelector(${JSON.stringify(file)}).click()`);
    await pause(250);
    await returnToReadingPosition("Guide");
    const selection = await js(`(async () => {
      document.querySelector('[data-queued="30"] button').click();
      await new Promise(requestAnimationFrame);
      return document.querySelector('.pr-queue [aria-selected="true"]')?.parentNode.dataset.queued;
    })()`);
    assert.equal(selection, "30", "highlight the destination before its Guide responds");
    assert.ok(
      await js(`!!document.querySelector('.review-canvas [role="status"]')`),
      "show loading in the destination canvas",
    );
    await action("workspace:1");
    await js("fixture.releaseGuide()");
    await pause(300);
    assert.ok(
      await js(`!!document.querySelector('[data-queued="1"] [aria-selected="true"]')`),
      "late Guide cannot override the newer selection",
    );
    await action("workspace:30");
    await until(
      `!!document.querySelector('[data-queued="30"] [aria-selected="true"]')`,
      "deep queue selection",
    );
    for (const id of [15, 30]) {
      const positions = await js(`(async () => {
        const list = document.querySelector('.pr-queue [role=tablist]');
        const row = list.querySelector('[data-queued="${id}"]');
        row.scrollIntoView({block:'end'});
        const positions = new Set([list.scrollTop]);
        row.querySelector('[title="Close workspace"]').click();
        for (let i = 0; i < 60; i++) {
          await new Promise(requestAnimationFrame);
          positions.add(list.scrollTop);
        }
        return [...positions];
      })()`);
      assert.ok(
        positions[0] > 0 && positions.length === 1,
        `closing ${id} moved queue: ${positions}`,
      );
    }
    await until(
      `!!document.querySelector('[data-queued="31"] [aria-selected="true"]')`,
      "next workspace after close",
    );
    console.log("PASS closing inactive and active rows preserves queue scroll");
    await until(
      `!!document.querySelector(${JSON.stringify(canvas)})?.querySelector('[data-diff-pending]')`,
      "first code card pending",
    );
    assert.equal(
      await js(`getComputedStyle(document.querySelector(${JSON.stringify(canvas)})).visibility`),
      "hidden",
      "don't flash a file placeholder on workspace entry",
    );
    await js("fixture.releaseFile()");
    await until(
      `getComputedStyle(document.querySelector(${JSON.stringify(canvas)})).visibility === 'visible' && !!document.querySelector(${JSON.stringify(canvas)})?.querySelector('diffs-container')`,
      "first code card presented",
    );
    console.log("PASS workspace entry waits for visible code");
    await js("fixture.autoClose = true; fixture.settingsChanged()");
    await until(
      `!!document.querySelector('[data-queued="33"] [aria-selected="true"]')`,
      "skip both merged PRs",
    );
    assert.deepEqual(await js("fixture.removed"), [15, 30, 31, 32]);
    await js("fixture.autoClose = false; fixture.settingsChanged()");
    await js(
      `fixture.confirmClose = false; document.querySelector('[data-queued="33"] [title="Close workspace"]').click()`,
    );
    await pause(300);
    assert.deepEqual(await js("fixture.removed"), [15, 30, 31, 32]);
    assert.ok(
      await js(
        `!!document.querySelector('[data-queued="33"] [aria-selected="true"]') && !document.querySelector('[data-queued="32"], [data-queued="31"]')`,
      ),
    );
    console.log(
      "PASS auto-close removes only merged workspaces and manual cancellation keeps the active row",
    );
    await js(`
      fixture.queueFilter = 'Hide blocked PRs';
      fixture.settingsChanged();
      fixture.approvals = [];
      fixture.rechecks = [];
      const detailsReady = new Promise(resolve => fixture.releaseDetails = resolve);
      window.coxswain.readPullRequest = async () => { await detailsReady; return {status:'ok', id:'PR33', number:33,
        head:'head-33', state:'open', viewer:'me', author:'ana', threads:[], deployments:[],
        reviewers:[{login:'someone-else',state:'approved'}]}; };
      window.coxswain.approvePullRequest = async (...args) => {
        fixture.approvals.push(args);
        return {status:'ok'};
      };
      const originalList = window.coxswain.listWorkspaces;
      window.coxswain.listWorkspaces = async () => (await originalList()).map(w =>
        [34,35].includes(w.id) ? {...w, prNumber:w.id} : w);
      fixture.refresh = (status, head = 'head-33') => {
        window.coxswain.listPullRequestTitles = async (_, name, numbers, recheckOf) => {
          if (recheckOf) {
            fixture.rechecks.push(numbers);
            await new Promise(resolve => fixture.finishRecheck = resolve);
            return {status:'ok', pulls:[{number:34,state:'open',mergeState:'CLEAN'}]};
          }
          return {status:'ok', pulls:[
          { id:'PR33', number:33, head, author:'ana', viewer:'me', viewerApproved:false,
            title:'Review target', state:'open', mergeState:'CLEAN', approved:status!=='DIRTY' },
          { number:34, state:'open', mergeState:status },
          ...(status==='UNKNOWN' ? [] : [{ number:35, state:'open', mergeState:'BEHIND' }]),
        ]}; };
        fixture.githubChanged(33);
      };
      fixture.refresh('DIRTY','different-head');
      fixture.workspacesChanged();
    `);
    const blocked = `document.querySelector('[data-queued="34"], [data-queued="35"]')`;
    await until(
      `document.querySelector('[data-queued="33"]')?.innerText.includes('Review target') && !${blocked}`,
      "blocked PRs filtered",
    );
    const approve = `document.querySelector('.approve-pr')`;
    assert.ok(
      await js(`${approve}?.disabled`),
      "Approve visible but disabled for a different head",
    );
    const right = await js(`${approve}.getBoundingClientRect().right`);
    assert.ok(
      right >
        (await js(`document.querySelector('.workspace-actions').getBoundingClientRect().right`)),
    );
    await js(`fixture.refresh('DIRTY')`);
    await until(
      `${approve}?.textContent === 'Approve' && !${approve}.disabled`,
      "approval available before details arrive",
    );
    assert.equal(await js(`${approve}.getBoundingClientRect().right`), right);
    await js(`${approve}.click()`);
    await until(`${approve}.textContent === 'Confirm'`, "in-place confirmation");
    await js("fixture.releaseDetails()");
    await until(
      `!document.querySelector('[aria-label="Open on GitHub"]').disabled`,
      "PR details loaded",
    );
    assert.equal(await js(`${approve}.textContent`), "Confirm");
    assert.deepEqual(await js("fixture.approvals"), []);
    await js(`window.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
    await until(`${approve}.textContent === 'Approve'`, "cancel approval");
    await js(`${approve}.click()`);
    await until(`${approve}.textContent === 'Confirm'`, "confirm again");
    await js(`${approve}.click()`);
    await until(`${approve}.disabled && ${approve}.textContent === 'Approved'`, "approved");
    assert.deepEqual(await js("fixture.approvals"), [[33, "PR33", "head-33"]]);
    await until(
      `!!document.querySelector('[data-queued="33"] .queue-row svg rect[fill="currentColor"]')`,
      "approval icon before refresh",
    );
    await js(`fixture.refresh('UNKNOWN')`);
    await until(
      `document.querySelector('[data-queued="33"]')?.innerText.includes('Approved')`,
      "approval reflected",
    );
    assert.ok(await js(`!${blocked}`), "unknown and missing PRs stay filtered after approval");
    await until(`!!fixture.finishRecheck`, "targeted mergeability recheck");
    assert.deepEqual(await js(`fixture.rechecks`), [[34]]);
    await js(`fixture.finishRecheck()`);
    await until(`!!document.querySelector('[data-queued="34"]')`, "resolved conflict reappears");
    console.log("PASS approval preserves unrelated blockers during a partial refresh");
    await js(`
      window.coxswain.listPullRequests = async () => ({status:'ok', pulls:[
        {number:330, title:'Another match', headRef:'another', state:'open'}
      ]});
      window.coxswain.openPullRequestWorkspace = async () => ({
        ...(await originalList())[0], id:330, prNumber:330, branch:'another'
      });
      const queueInput = document.querySelector('.pr-queue input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(queueInput,'#33');
      queueInput.dispatchEvent(new Event('input',{bubbles:true}));
    `);
    await until(`!!document.querySelector('.repo-result')`, "repository match");
    await js(`document.querySelector('.repo-result').click()`);
    const selected = (id) =>
      `!!document.querySelector('[data-queued="${id}"] [aria-selected="true"]')`;
    await until(selected(330), "opened repository result");
    assert.equal(await js(`document.querySelector('.pr-queue input').value`), "#33");
    await js(`document.querySelector('[data-queued="33"] button').click()`);
    await until(selected(33), "existing workspace match");
    assert.equal(await js(`document.querySelector('.pr-queue input').value`), "#33");
    assert.deepEqual(errors, [], "no renderer errors");
  })
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  );
app.on("quit", () => rmSync(temp, { recursive: true, force: true }));
