import { expect, test } from "./fixtures";

// Creating a session can fail after the quiz itself compiled fine; the host
// must say why instead of silently staying on the setup screen.

test("host explains that no pin is free when the relay answers 503", async ({ page }) => {
  await page.route("**/api/v1/session", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 503, contentType: "application/json", body: '{"detail":"No free pin"}' })
      : route.continue(),
  );
  await page.goto("/create");
  await page.getByRole("button", { name: "Quiz erstellen" }).click();

  await expect(page.locator(".host-setup__errors")).toContainText("Gerade laufen zu viele Quiz gleichzeitig");
  await expect(page.getByRole("button", { name: "Quiz erstellen" })).toBeEnabled();
});

test("the editor is read-only while the quiz is being created", async ({ page }) => {
  let answer = () => {};
  await page.route("**/api/v1/session", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    await new Promise<void>((resolve) => (answer = resolve));
    await route.fulfill({ status: 503, contentType: "application/json", body: '{"detail":"No free pin"}' });
  });
  await page.goto("/create");
  const editor = page.locator(".typst-editor__input");
  await expect(editor).toBeEditable();
  await page.getByRole("button", { name: "Quiz erstellen" }).click();

  await expect(page.getByRole("button", { name: /Verbindung zum Server/ })).toBeVisible();
  await expect(editor).not.toBeEditable();
  answer();
  await expect(page.locator(".host-setup__errors")).toContainText("Gerade laufen zu viele Quiz gleichzeitig");
  await expect(editor).toBeEditable();
});

test("host explains the rate limit when the relay answers 429", async ({ page }) => {
  await page.route("**/api/v1/session", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 429,
          contentType: "application/json",
          headers: { "Retry-After": "60" },
          body: '{"detail":"Too many sessions created"}',
        })
      : route.continue(),
  );
  await page.goto("/create");
  await page.getByRole("button", { name: "Quiz erstellen" }).click();

  await expect(page.locator(".host-setup__errors")).toContainText("zu viele Quiz gestartet");
  await expect(page.getByRole("button", { name: "Quiz erstellen" })).toBeEnabled();
});

test("host explains that the relay is unreachable", async ({ page }) => {
  await page.route("**/api/v1/session", (route) =>
    route.request().method() === "POST" ? route.abort("connectionrefused") : route.continue(),
  );
  await page.goto("/create");
  await page.getByRole("button", { name: "Quiz erstellen" }).click();

  await expect(page.locator(".host-setup__errors")).toContainText("Server nicht erreichbar");
});
