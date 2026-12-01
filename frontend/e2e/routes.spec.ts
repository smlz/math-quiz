import { joinLink } from "../src/api/joinLink";
import { generateSessionKey } from "../src/api/sessionCrypto";
import { expect, test } from "./fixtures";

// Players get the site root, the host lives at /create (SPEC.md §8).

const LINK = joinLink("/", "123456", generateSessionKey());

test("the join page links to the host page", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Einem Quiz beitreten" })).toBeVisible();
  // Joining takes the link: there is nothing to type a pin into.
  await expect(page.getByText("Scanne den QR-Code")).toBeVisible();
  await expect(page.getByRole("textbox")).toHaveCount(0);

  await page.getByRole("link", { name: "Eigenes Quiz erstellen" }).click();
  await expect(page).toHaveURL("/create");
  await expect(page.getByRole("button", { name: "Quiz erstellen" })).toBeVisible();
});

test("a join link from the QR code hides the way to the host page", async ({ page }) => {
  await page.goto(LINK);
  await expect(page.getByLabel("Nickname")).toBeVisible();
  await expect(page.getByRole("link", { name: "Eigenes Quiz erstellen" })).toHaveCount(0);
});

test("a join link without its key says so instead of joining", async ({ page }) => {
  await page.goto("/?pin=123456");
  await expect(page.getByText("Dieser Link ist unvollständig")).toBeVisible();
  await expect(page.getByLabel("Nickname")).toHaveCount(0);
});

test("the players' privacy link stays on the site and loads nothing from third parties", async ({ page, context }) => {
  await page.goto(LINK);
  const origin = new URL(page.url()).origin;

  const [about] = await Promise.all([
    context.waitForEvent("page"),
    page.getByRole("link", { name: "Datenschutz" }).click(),
  ]);
  const foreign: string[] = [];
  about.on("request", (request) => {
    if (new URL(request.url()).origin !== origin) foreign.push(request.url());
  });
  await about.reload({ waitUntil: "networkidle" });

  await expect(about).toHaveURL("/about");
  await expect(about.getByRole("heading", { name: "Datenschutz" })).toBeVisible();
  expect(foreign).toEqual([]);
});
