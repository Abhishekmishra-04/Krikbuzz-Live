import { expect, test } from "@playwright/test";

test("mobile 390x844 match centre: scoreboard, tabs, a11y, auth, predict, ask, offline PWA reload & zero overflow", async ({
  page,
  context,
}) => {
  const consoleErrors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("/", { waitUntil: "networkidle" });

  // Wait for initial scoreboard load from API
  await expect(page.getByText("Krikbuzz Live")).toBeVisible();
  await expect(page.getByText("10/1")).toBeVisible({ timeout: 15_000 });
  // Fictional player names appear cleanly (no raw IDs, no real-world cricketer names)
  await expect(page.getByText("Adithya Bhat to Aarav Deshmukh").first()).toBeVisible();

  // No horizontal overflow at 390px mobile width
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  expect(overflow).toBe(false);

  // Screen-reader polite announcer + wicket alert button exist
  await expect(page.locator('[aria-live="polite"]')).toBeAttached();
  await expect(page.getByLabel(/Wicket alerts/i)).toBeVisible();

  // Live WebSocket status pill shows Live
  await expect(page.getByLabel(/Connection status: Live/i)).toBeVisible({ timeout: 10_000 });

  await page.screenshot({ path: "test-results/mobile-feed.png", fullPage: false });

  // Keyboard tab navigation: Feed -> Predict
  const feedTab = page.getByRole("tab", { name: "Feed" });
  await feedTab.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Predict" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByText("How many runs in the next over (including extras)?")).toBeVisible();
  await expect(page.getByText("Over 2 · 1st Inn")).toBeVisible();

  // Sign up fan via auth modal
  await page.getByRole("button", { name: "Sign in" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="text"]').fill("Mobile Fan");
  await dialog.locator('input[type="email"]').fill(`mobile-${Date.now()}@example.com`);
  await dialog.locator('input[type="password"]').fill("MobileFanPass!123");
  await dialog.getByRole("button", { name: "Create Fan Account" }).click();
  await expect(dialog).toBeHidden({ timeout: 10_000 });

  // Place prediction and verify fan-friendly wording
  await page.getByRole("button", { name: /6-10/i }).click();
  await expect(page.getByText(/Locked in 6-10 runs for Over 2/i)).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Waiting")).toBeVisible();
  await page.screenshot({ path: "test-results/mobile-predict.png", fullPage: false });

  // Ask tab: grounded query + forecast refusal + voice Ask button check
  await page.getByRole("tab", { name: "Ask" }).click();
  await expect(page.getByLabel(/Voice Ask/i)).toBeVisible();
  await page.getByRole("button", { name: "What is the current score?" }).click();
  await expect(page.getByText(/overs \(RR/i)).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Who will win?" }).click();
  await expect(page.getByText(/can't answer forecasts/i)).toBeVisible({ timeout: 10_000 });
  await page.screenshot({ path: "test-results/mobile-ask.png", fullPage: false });

  // Zero console errors during online flow
  expect(consoleErrors).toEqual([]);

  // Ensure service worker is active & controlling before going offline
  await page.evaluate(async () => {
    if ("serviceWorker" in navigator) {
      await navigator.serviceWorker.ready;
    }
  });

  // Offline PWA test: go offline, confirm banner, AND reload page from service worker + localStorage
  await context.setOffline(true);
  await expect(page.getByText(/last saved scorecard/i)).toBeVisible({ timeout: 5_000 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("10/1")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(/last saved scorecard/i)).toBeVisible({ timeout: 10_000 });
  await page.screenshot({ path: "test-results/mobile-offline.png", fullPage: false });
});
