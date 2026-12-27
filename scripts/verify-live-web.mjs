import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { chromium } = require("../apps/web/node_modules/@playwright/test");

const LIVE_URL = "https://krikbuzz-live-six-steel.vercel.app";

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  isMobile: true,
  hasTouch: true,
});
const page = await ctx.newPage();
const errs = [];
page.on("console", (m) => {
  if (m.type() === "error") errs.push(m.text());
});

try {
  await page.goto(LIVE_URL, { waitUntil: "networkidle", timeout: 30_000 });
  await page.waitForSelector("text=Krikbuzz Live", { timeout: 15_000 });
  await page.waitForSelector("text=/\\d+\\/\\d+/", { timeout: 15_000 });

  const liveBadge = await page.getByLabel(/Connection status: Live/i).isVisible({ timeout: 10_000 }).catch(() => false);
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > document.documentElement.clientWidth,
  );
  await page.screenshot({ path: "apps/web/test-results/live-vercel-feed.png", fullPage: false });

  // Signup -> logout -> login on live Vercel + Fly.io
  const email = `live-pw-${Date.now()}@example.com`;
  const password = "LiveBrowserPassword!1";
  await page.getByRole("button", { name: "Sign in" }).click();
  let dialog = page.getByRole("dialog");
  await dialog.locator('input[type="text"]').fill("Live PW Fan");
  await dialog.locator('input[type="email"]').fill(email);
  await dialog.locator('input[type="password"]').fill(password);
  await dialog.getByRole("button", { name: "Create Fan Account" }).click();
  await page.waitForSelector('[role="dialog"]', { state: "hidden", timeout: 15_000 });

  // Logout
  await page.getByTitle("Sign out").click();
  await page.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 10_000 });

  // Login
  await page.getByRole("button", { name: "Sign in" }).click();
  dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: /Already have an account/i }).click();
  await dialog.locator('input[type="email"]').fill(email);
  await dialog.locator('input[type="password"]').fill(password);
  await dialog.getByRole("button", { name: "Sign In", exact: true }).click();
  await page.waitForSelector('[role="dialog"]', { state: "hidden", timeout: 15_000 });

  // Ask tab
  await page.getByRole("tab", { name: "Ask" }).click();
  await page.getByRole("button", { name: "What is the current score?" }).click();
  await page.waitForSelector("text=/\\d+\\/\\d+.*overs.*(?:RR|run rate)/i", { timeout: 15_000 });

  // Predict tab
  await page.getByRole("tab", { name: "Predict" }).click();
  await page.getByRole("button", { name: /6-10/i }).click();
  await page.waitForSelector("text=/Locked in 6-10 runs/i", { timeout: 15_000 });

  console.log(JSON.stringify({ ok: true, liveBadge, overflow, consoleErrors: errs }));
  if (!liveBadge || overflow || errs.length > 0) {
    process.exitCode = 1;
  }
} finally {
  await browser.close();
}
