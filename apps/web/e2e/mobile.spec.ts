import { expect, test } from "@playwright/test";

test("auth flow: signup, logout, wrong password error, and login work on localhost AND 127.0.0.1", async ({
  page,
}) => {
  const email = `auth-${Date.now()}@example.com`;
  const password = "StrongFanPassword!99";

  // 1. Signup on 127.0.0.1:3000
  await page.goto("http://127.0.0.1:3000/", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Sign in" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.locator('input[type="text"]').fill("Browser Auth Fan");
  await dialog.locator('input[type="email"]').fill(email);
  await dialog.locator('input[type="password"]').fill(password);
  await dialog.getByRole("button", { name: "Create Fan Account" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTitle("Sign out")).toBeVisible();

  // 2. Logout
  await page.getByTitle("Sign out").click();
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();

  // 3. Login with wrong password shows clear error message
  await page.getByRole("button", { name: "Sign in" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Already have an account/i }).click();
  await dialog.locator('input[type="email"]').fill(email);
  await dialog.locator('input[type="password"]').fill("WrongPass!123");
  await dialog.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(dialog.getByText(/Invalid email or password/i)).toBeVisible({ timeout: 10_000 });

  // 4. Login with correct password succeeds
  await dialog.locator('input[type="password"]').fill(password);
  await dialog.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTitle("Sign out")).toBeVisible();

  // 5. Repeat login on http://localhost:3000 to verify paired CORS & dynamic API URL
  await page.goto("http://localhost:3000/", { waitUntil: "networkidle" });
  await page.getByRole("button", { name: "Sign in" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Already have an account/i }).click();
  await dialog.locator('input[type="email"]').fill(email);
  await dialog.locator('input[type="password"]').fill(password);
  await dialog.getByRole("button", { name: "Sign In", exact: true }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });
  await expect(page.getByTitle("Sign out")).toBeVisible();
});

test("mobile 390x844 full user flow: scoreboard, feed, predict, board, chat, ask, reconnect, offline PWA & a11y", async ({
  page,
  context,
}) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("http://127.0.0.1:3000/", { waitUntil: "networkidle" });

  // Wait for initial scoreboard load from API
  await expect(page.getByText("Krikbuzz Live")).toBeVisible();
  await expect(page.getByText("10/1")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("Adithya Bhat to Aarav Deshmukh").first()).toBeVisible();

  // Zero horizontal overflow at 390px mobile width
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);

  // Accessibility checks
  await expect(page.locator('[aria-live="polite"]')).toBeAttached();
  await expect(page.getByLabel(/Wicket alerts/i)).toBeVisible();
  await expect(page.getByLabel(/Connection status: Live/i)).toBeVisible({ timeout: 10_000 });

  // Keyboard tab navigation: Feed -> Predict
  await page.getByRole("tab", { name: "Feed" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Predict" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("How many runs in the next over (including extras)?")).toBeVisible();

  // Signup fan & place prediction
  await page.getByRole("button", { name: "Sign in" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.locator('input[type="text"]').fill("Full Flow Fan");
  await dialog.locator('input[type="email"]').fill(`flow-${Date.now()}@example.com`);
  await dialog.locator('input[type="password"]').fill("FlowFanPass!123");
  await dialog.getByRole("button", { name: "Create Fan Account" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });

  await page.getByRole("button", { name: /6-10/i }).click();
  await expect(page.getByText(/Locked in 6-10 runs for Over 2/i)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Waiting")).toBeVisible();

  // Board tab renders cleanly
  await page.getByRole("tab", { name: "Board" }).click();
  await expect(page.getByRole("heading", { name: /Leaderboard/i })).toBeVisible();

  // Chat tab: clean message posts, abusive Hindi/Hinglish message shows moderation rejection
  await page.getByRole("tab", { name: "Chat" }).click();
  const chatInput = page.getByLabel("Send chat message");
  await chatInput.fill("Brilliant batting display!");
  await page.getByLabel("Send message").click();
  await expect(page.getByText("Brilliant batting display!")).toBeVisible({ timeout: 10_000 });

  await chatInput.fill("chutiya umpire");
  await page.getByLabel("Send message").click();
  await expect(page.getByText(/rejected by moderation/i)).toBeVisible({ timeout: 10_000 });

  // Ask tab: grounded stat + forecast refusal
  await page.getByRole("tab", { name: "Ask" }).click();
  await expect(page.getByLabel(/Voice Ask/i)).toBeVisible();
  await page.getByRole("button", { name: "What is the current score?" }).click();
  await expect(page.getByText(/overs \(RR/i)).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Who will win?" }).click();
  await expect(page.getByText(/can't answer forecasts/i)).toBeVisible({ timeout: 10_000 });

  // Ensure SW is active, then verify Offline PWA reload renders last saved scorecard
  await page.evaluate(async () => {
    if ("serviceWorker" in navigator) {
      await navigator.serviceWorker.ready;
    }
  });

  // Note: ignore the single intentional network error from submitting abusive 422 chat above
  const nonExpectedErrors = consoleErrors.filter((e) => !e.includes("422"));
  expect(nonExpectedErrors).toEqual([]);

  await context.setOffline(true);
  await expect(page.getByText(/last saved scorecard/i)).toBeVisible({ timeout: 5_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("10/1")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/last saved scorecard/i)).toBeVisible({ timeout: 10_000 });
  await page.screenshot({ path: "test-results/mobile-offline.png", fullPage: false });

  // Go back online and confirm live reconnection recovers cleanly
  await context.setOffline(false);
  await expect(page.getByLabel(/Connection status: Live/i)).toBeVisible({ timeout: 12_000 });
});
