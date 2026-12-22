import { expect, type Page, test } from "@playwright/test";
import {
  BASE,
  cutNetwork,
  eventsOf,
  expectedEvents,
  handoffs,
  type Machine,
  onMachine,
  PNG,
  sessionOf,
  signIn,
  until,
} from "./stack.js";

test.describe.configure({ mode: "serial" });

const ids: Partial<Record<Machine, string>> = {};
const idOf = (m: Machine): string => {
  const id = ids[m];
  if (!id) throw new Error(`no session for ${m} yet`);
  return id;
};
const card = (page: Page, user: Machine) =>
  page.locator(".scard").filter({ has: page.locator(".scard-user", { hasText: user }) });

test.beforeAll(async () => {
  for (const m of ["alice", "bob", "grace"] as const) {
    ids[m] = await until(async () => (await sessionOf(m))?.sessionId, `${m}'s session`);
  }
});

test("teammates' sessions appear, labelled, and sessions in one repo are linked", async ({
  page,
}) => {
  await signIn(page);

  for (const m of ["alice", "bob", "grace"] as const) {
    await expect(page.locator(".session-group-name", { hasText: m })).toBeVisible();
  }
  await expect(page.locator(".session-group-name", { hasText: "mallory" })).toHaveCount(0);

  const placed = await page.request.put("/canvas/positions", {
    data: {
      positions: {
        [`session:${idOf("alice")}`]: { x: 0, y: 0 },
        [`session:${idOf("bob")}`]: { x: 420, y: 0 },
        [`session:${idOf("grace")}`]: { x: 0, y: 420 },
      },
    },
  });
  expect(placed.status()).toBe(204);

  await expect(card(page, "alice").locator(".agent-badge")).toHaveText(/Claude Code/);
  await expect(card(page, "grace").locator(".agent-badge")).toHaveText(/Codex/);
  for (const m of ["alice", "bob", "grace"] as const) {
    await expect(card(page, m).locator(".domain-chip")).toBeVisible();
  }

  const shop = page.locator(".repo-group", {
    has: page.locator(".repo-title", { hasText: "shop" }),
  });
  await expect(shop).toBeVisible();
  await expect(shop.locator(".repo-count")).toHaveText("2");
  await expect(page.locator(".react-flow__edge")).toHaveCount(1);
});

test("a sticky note with markdown and an image syncs to a second browser, inertly", async ({
  page,
  browser,
}) => {
  await signIn(page);
  await expect(page.locator("article.note", { hasText: "Kept across the upgrade" })).toBeVisible();
  const before = await page.locator("article.note").count();
  await page.getByRole("button", { name: "Add a sticky note" }).click();
  await expect(page.locator("article.note")).toHaveCount(before + 1);
  const note = page.locator("article.note").nth(before);
  await expect(note).toBeVisible();

  await note.dblclick();
  await note
    .getByLabel("Note text")
    .fill("# Ship list\n\n- **API** done\n- <img src=x onerror=window.__pwned=1>");
  await note.getByLabel("Note text").press("Control+Enter");
  await note.locator('input[type="file"]').setInputFiles({
    name: "shot.png",
    mimeType: "image/png",
    buffer: PNG,
  });
  await expect(note.locator("h1")).toHaveText("Ship list");

  const other = await browser.newContext();
  const teammate = await other.newPage();
  await signIn(teammate);
  const theirs = teammate.locator("article.note", {
    has: teammate.locator("h1", { hasText: "Ship list" }),
  });
  await expect(theirs).toBeVisible();
  await expect(theirs.locator("strong")).toHaveText("API");
  const img = theirs.locator("img.note-thumb");
  await expect(img).toBeVisible();
  await expect
    .poll(() => img.evaluate((el) => (el instanceof HTMLImageElement ? el.naturalWidth : 0)))
    .toBe(4);
  await expect(theirs).toContainText("<img src=x onerror=window.__pwned=1>");
  for (const p of [page, teammate]) {
    expect(await p.evaluate(() => "__pwned" in window)).toBe(false);
  }
  await other.close();
});

test("a handoff between different repos is accepted from the receiver's paired browser", async ({
  page,
  browser,
}) => {
  await signIn(page);
  await card(page, "bob").locator(".scard-user").click();
  const column = page.locator("section.column");
  await expect(column).toBeVisible();
  const event = column.locator(".feed-drag").first();
  await expect(event).toBeVisible();
  await event.dragTo(card(page, "grace"));

  const dialog = page.getByRole("dialog", { name: "Hand off" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Handoff text")).not.toHaveValue("");
  await dialog.getByPlaceholder("shown to the receiver").fill("e2e");
  await dialog.getByRole("button", { name: "Send handoff" }).click();
  await expect(dialog).toBeHidden();

  const sent = await until(
    async () =>
      (await handoffs()).find((h) => h.kind === "snippet" && h.to.sessionId === idOf("grace")),
    "the handoff on the server",
  );
  expect(sent.status).toBe("pending");
  expect(sent.from.repoId).toBe("github.com/acme/shop");
  expect(sent.to.repoId).toBe("github.com/acme/speech");

  await page.goto(`/handoffs/${sent.id}`);
  await expect(page.getByRole("heading", { name: "Waiting for the receiver" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Accept" })).toHaveCount(0);

  const link = pairLink("grace");
  const graces = await browser.newContext({ baseURL: BASE });
  const grace = await graces.newPage();
  await signIn(grace);
  await grace.goto(link);
  await expect(grace.getByRole("heading", { name: "Paired with grace" })).toBeVisible();
  const again = await (await browser.newContext({ baseURL: BASE })).newPage();
  await signIn(again);
  await again.goto(link);
  await expect(again.getByText("already used or has expired")).toBeVisible();

  await grace.goto(`/handoffs/${sent.id}`);
  await expect(grace.getByText("e2e").first()).toBeVisible();
  await grace.screenshot({ path: "test-results/handoff-accept-page.png", fullPage: true });
  await grace.getByRole("button", { name: "Accept" }).click();
  await expect(grace.getByRole("heading", { name: "Saved on grace" })).toBeVisible();
  await expect(grace.getByText(`/work/speech/.baton/handoffs/${sent.id}.md`)).toBeVisible();
  await expect(
    grace.getByText(`cd /work/speech && codex "Read .baton/handoffs/${sent.id}.md`),
  ).toBeVisible();
  await grace.screenshot({ path: "test-results/handoff-accepted-page.png", fullPage: true });

  onMachine("grace", `test -f /work/speech/.baton/handoffs/${sent.id}.md`);
  expect(onMachine("grace", "git -C /work/speech status --porcelain")).toBe("");

  await expect
    .poll(async () => (await handoffs()).find((h) => h.id === sent.id)?.status)
    .toBe("accepted");
  await page.goto("/");
  const tray = page.locator(".handoff-tray");
  if (await tray.evaluate((el) => el.classList.contains("is-closed"))) {
    await tray.locator(".handoff-tray-head").click();
  }
  await expect(tray.locator(".handoff-status.is-accepted").first()).toBeVisible();
  await graces.close();
});

test("a dropped daemon reconnects and its session carries on, exactly once", async ({ page }) => {
  await signIn(page);
  const bob = idOf("bob");
  const want = expectedEvents("bob");
  const before = (await eventsOf(bob)).length;
  test.skip(before >= want, "bob's replay finished before the drop; nothing to resume");

  onMachine("bob", "kill -9 $(cat /data/daemon.pid)");
  await cutNetwork("bob", 10_000);

  await until(async () => (await eventsOf(bob)).length >= want, "bob's whole session", 180_000);
  const events = await eventsOf(bob);
  expect(events).toHaveLength(want);
  expect(events.map((e) => e.event.seq)).toEqual([...Array(want).keys()]);
  await expect(card(page, "bob")).toHaveCount(1);
  const row = page.locator(".session", { hasText: bob.slice(0, 6) });
  await expect(row).toHaveCount(1);
  await expect(row).toContainText(`${want} events`);
});

function pairLink(machine: Machine): string {
  const out = onMachine(
    machine,
    `cd /app && node packages/daemon/dist/index.js pair --server "$BATON_SERVER" --name ${machine} --state-file /data/state.json`,
  );
  const url = out.match(/https?:\/\/\S+\/pair#\S+/)?.[0];
  if (!url) throw new Error(`no pairing link in: ${out}`);
  const link = new URL(url);
  return `${BASE}/pair${link.hash}`;
}
