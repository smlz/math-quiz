import { joinLink } from "../src/api/joinLink";
import { generateSessionKey } from "../src/api/sessionCrypto";
import { expect, test, type Page } from "./fixtures";
import { readLobby } from "./session";

// The join link is the only way into a quiz: it carries the key everything
// crossing the relay is encrypted with (src/api/sessionCrypto.ts).

/** Stands in for the clipboard, so that every browser can be asked what was
 * copied, without a permission prompt. `works: false` refuses, as a browser
 * without clipboard access does. */
async function stubClipboard(page: Page, works: boolean) {
  await page.addInitScript((works) => {
    const copied: string[] = [];
    Object.assign(window, { copied });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text: string) => {
          if (!works) throw new DOMException("refused", "NotAllowedError");
          copied.push(text);
        },
      },
    });
  }, works);
}

test("the teacher copies the join link to send it around", async ({ page: host }) => {
  await stubClipboard(host, true);
  await host.goto("/create");
  await host.getByRole("button", { name: "Quiz erstellen" }).click();
  const lobby = await readLobby(host);

  await host.getByRole("button", { name: "Link kopieren" }).click();
  await expect(host.getByRole("button", { name: "Link kopiert ✓" })).toBeVisible();
  expect(await host.evaluate(() => (window as unknown as { copied: string[] }).copied)).toEqual([lobby.link]);
  // The link itself is never on the projector.
  await expect(host.locator(".host-lobby")).not.toContainText(lobby.key);
});

test("without clipboard access the link is offered for copying by hand", async ({ page: host }) => {
  await stubClipboard(host, false);
  await host.goto("/create");
  await host.getByRole("button", { name: "Quiz erstellen" }).click();
  const lobby = await readLobby(host);

  let offered: { type: string; value: string } | null = null;
  host.once("dialog", async (dialog) => {
    offered = { type: dialog.type(), value: dialog.defaultValue() };
    await dialog.dismiss();
  });
  await host.getByRole("button", { name: "Link kopieren" }).click();
  await expect.poll(() => offered).toEqual({ type: "prompt", value: lobby.link });
});

test("nothing that crosses the relay can be read without the link", async ({ browser }) => {
  const host = await (await browser.newContext()).newPage();
  const ada = await (await browser.newContext()).newPage();
  const bodies: string[] = [];
  for (const page of [host, ada]) {
    page.on("request", (request) => {
      if (request.method() === "POST" && /\/session\/\d{6}\/(state|message)$/.test(request.url())) {
        bodies.push(request.postData() ?? "");
      }
    });
  }

  await host.goto("/create");
  await host.getByRole("button", { name: "Quiz erstellen" }).click();
  const lobby = await readLobby(host);
  await ada.goto(lobby.link);
  await ada.getByLabel("Nickname").fill("Ada");
  await ada.getByRole("button", { name: "Beitreten" }).click();
  await expect(ada.getByRole("heading", { name: "Du bist dabei, Ada!" })).toBeVisible();
  await host.getByRole("button", { name: "Frage starten" }).click();
  await ada.locator(".player-answer-grid__option").nth(2).click();
  await host.getByRole("button", { name: "Alle haben geantwortet — Antwort zeigen" }).click();
  await expect(ada.locator(".player-app__reveal-correct")).toContainText("+13 Punkte");

  expect(bodies.length).toBeGreaterThan(3);
  for (const body of bodies) {
    expect(Object.keys(JSON.parse(body)).sort()).toEqual(["ct", "iv", "v"]);
    for (const secret of ["Ada", "join", "answer", "reveal", "phase", lobby.key]) expect(body).not.toContain(secret);
  }
});

test("the key leaves the address as soon as the link is opened", async ({ browser }) => {
  const host = await (await browser.newContext()).newPage();
  const ada = await (await browser.newContext()).newPage();
  await host.goto("/create");
  await host.getByRole("button", { name: "Quiz erstellen" }).click();
  const lobby = await readLobby(host);

  await ada.goto(lobby.link);
  await expect(ada.getByLabel("Nickname")).toBeVisible();
  await expect(ada).toHaveURL(lobby.address);
  // Storage has it, so even a reload before joining needs no new link.
  await ada.reload();
  await ada.getByLabel("Nickname").fill("Ada");
  await ada.getByRole("button", { name: "Beitreten" }).click();
  await expect(ada.getByRole("heading", { name: "Du bist dabei, Ada!" })).toBeVisible();
  await expect(host.locator(".host-lobby__name")).toHaveText(["Ada"]);

  await host.context().close();
  await ada.context().close();
});

test("a key that cannot be stored stays in the address", async ({ page }) => {
  await page.addInitScript(() => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (key.startsWith("math-quiz-key:")) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, key, value);
    };
  });
  const link = joinLink("/", "123456", generateSessionKey());
  await page.goto(link);
  await expect(page.getByLabel("Nickname")).toBeVisible();
  // Otherwise a reload would find no key at all.
  expect(page.url()).toContain(link.slice(1));
});
