import { expect, test, type BrowserContext, type Page } from "./fixtures";
import { mintPlayer, readLobby, sendAsPlayer, type TestPlayer } from "./session";

// A class-sized quiz: ten players, twice as many as the leaderboard's top
// five. Ada plays in a browser; the other nine join and answer straight at
// the relay, as in untrusted-input.spec.ts. That keeps the test as fast as a
// two-player one and puts their answers in a fixed order, so who scores what
// is known in advance. The default quiz on the setup screen has two
// questions, C and B correct; the first three correct answers earn 13, 12
// and 11 points, any later one 10.

const OTHERS = ["Bo", "Cy", "Di", "Ed", "Fy", "Gu", "Hal", "Ina", "Jo"] as const;
type Other = (typeof OTHERS)[number];

const contexts: BrowserContext[] = [];

test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((context) => context.close()));
});

async function answerOption(page: Page, optionIndex: number) {
  await expect(page.locator(".player-answer-grid__option")).toHaveCount(4);
  await page.locator(".player-answer-grid__option").nth(optionIndex).click();
}

test("ten players: the leaderboard shows the top five, and the rest still learn their rank", async ({
  page: host,
  browser,
  request,
}) => {
  // Revealing before 80% have answered asks first. Every question is
  // declined here, so an unexpected one leaves the question open.
  const dialogs: string[] = [];
  host.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    await dialog.dismiss();
  });

  await host.goto("/create");
  await host.getByRole("button", { name: "Quiz erstellen" }).click();
  const lobby = await readLobby(host);

  const adaContext = await browser.newContext();
  contexts.push(adaContext);
  const ada = await adaContext.newPage();
  await ada.goto(lobby.link);
  await ada.getByLabel("Nickname").fill("Ada");
  await ada.getByRole("button", { name: "Beitreten" }).click();
  await expect(ada.getByRole("heading", { name: "Du bist dabei, Ada!" })).toBeVisible();
  // The page says so before the host has the join: wait for the host, so
  // that Ada comes first.
  await expect(host.locator(".host-lobby__count")).toHaveText("1 Spieler:innen beigetreten");

  const others = {} as Record<Other, TestPlayer>;
  for (const name of OTHERS) {
    others[name] = await mintPlayer(request, lobby);
    await sendAsPlayer(request, lobby, others[name], { type: "join", nickname: name });
  }
  await expect(host.locator(".host-lobby__count")).toHaveText("10 Spieler:innen beigetreten");
  await expect(host.locator(".host-lobby__name")).toHaveText(["Ada", ...OTHERS]);

  /** One after the other: the host takes answers in the order they arrive. */
  async function answerAs(names: Other[], question: number, option: number) {
    for (const name of names) {
      const payload = { type: "answer", question_index: question, option_index: option };
      await sendAsPlayer(request, lobby, others[name], payload);
    }
  }

  const revealButton = host.getByRole("button", { name: /Antwort zeigen/ });
  const rows = host.locator(".leaderboard__row");

  // --- Question 1: Bo, Cy, Di, Ed and Fy right, in that order; Gu and Hal wrong. ---
  await host.getByRole("button", { name: "Frage starten" }).click();
  await answerAs(["Bo", "Cy", "Di", "Ed", "Fy"], 0, 2);
  await answerAs(["Gu", "Hal"], 0, 0);
  // The exact label also rules out the connection warning, which would ask
  // a question of its own.
  await expect(revealButton).toHaveText("Antwort zeigen · 7 von 10 beantwortet");
  await revealButton.click();
  await expect.poll(() => dialogs).toEqual(["Erst 7 von 10 haben geantwortet. Trotzdem die Antwort zeigen?"]);
  await expect(revealButton).toBeVisible();

  // Ada makes it 8 of 10, which is 80%: revealing no longer asks.
  await answerOption(ada, 0);
  await expect(revealButton).toHaveText("Antwort zeigen · 8 von 10 beantwortet");
  await revealButton.click();
  await expect(ada.locator(".player-app__reveal-wrong")).toContainText("+0 Punkte");
  expect(dialogs).toHaveLength(1);

  // Only the five who scored are listed, Ed and Fy tied for fourth. Ada,
  // sixth with five others, is told her rank on her own screen.
  await host.getByRole("button", { name: "Rangliste anzeigen" }).click();
  await expect(rows.locator(".leaderboard__nickname")).toHaveText(["Bo", "Cy", "Di", "Ed", "Fy"]);
  await expect(rows.locator(".leaderboard__rank")).toHaveText(["1", "2", "3", "4", "4"]);
  await expect(rows.locator(".leaderboard__score")).toHaveText(["13", "12", "11", "10", "10"]);
  await expect(ada.getByText("Du bist auf Platz 6 mit 0 Punkten")).toBeVisible();
  await host.getByRole("button", { name: "Nächste Frage" }).click();

  // --- Question 2: Ada, Gu, Bo and Cy right, in that order; Di, Hal, Ina and Jo wrong. ---
  await answerOption(ada, 1);
  await expect(revealButton).toHaveText("Antwort zeigen · 1 von 10 beantwortet");
  await answerAs(["Gu", "Bo", "Cy"], 1, 1);
  await answerAs(["Di", "Hal", "Ina", "Jo"], 1, 0);
  await expect(revealButton).toHaveText("Antwort zeigen · 8 von 10 beantwortet");
  await revealButton.click();
  await expect(ada.locator(".player-app__reveal-correct")).toContainText("+13 Punkte");
  expect(dialogs).toHaveLength(1);

  // Ada and Gu climb in from below the top five; Ed and Fy, who did not
  // answer, drop out of it. Once the rows have settled, the list is in rank
  // order again with nobody left over.
  await host.getByRole("button", { name: "Endergebnis anzeigen" }).click();
  await expect(host.getByRole("heading", { name: "Endergebnis" })).toBeVisible();
  await expect(rows.locator(".leaderboard__nickname")).toHaveText(["Bo", "Cy", "Ada", "Gu", "Di"]);
  await expect(rows.locator(".leaderboard__rank")).toHaveText(["1", "2", "3", "4", "5"]);
  await expect(rows.locator(".leaderboard__score")).toHaveText(["24", "22", "13", "12", "11"]);
  await expect(rows.locator(".leaderboard__trend")).toHaveText(["", "", "▲3", "▲2", "▼2"]);
  await expect(host.locator(".leaderboard__gain")).toHaveCount(0);
  await expect(ada.getByText("Du hast auf Platz 3 mit 13 Punkten abgeschlossen")).toBeVisible();
});
