import { test, expect } from "@playwright/test";
import { requireReachable } from "./helpers";

// senga.afri-soft.com : page « Téléchargez SENGA » + pages légales (fiches des stores).
test.describe("Site SENGA — page d'accueil", () => {
  test.beforeEach(async ({ request, baseURL }) => {
    await requireReachable(
      request,
      baseURL ?? "",
      `Web indisponible sur ${baseURL ?? "?"}. Lancez: cd web && npm run dev`,
    );
  });

  test("propose les apps passager et chauffeur", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("heading", { name: /Téléchargez l’application SENGA/ })).toBeVisible();
    const play = page.getByRole("link", { name: "Google Play" });
    await expect(play).toHaveCount(2);
    await expect(play.first()).toHaveAttribute("href", /id=cd\.mova\.mova\.passenger/);
    await expect(page.getByRole("link", { name: "App Store" }).first()).toHaveAttribute("href", /apps\.apple\.com/);
  });

  test("un lien de parrainage chauffeur transmet le code à Google Play", async ({ page }) => {
    await page.goto("/?ref=sgab12cd&app=driver");
    await expect(page.getByText("SGAB12CD")).toBeVisible();
    await expect(page.getByRole("link", { name: "Google Play" }).first()).toHaveAttribute(
      "href",
      /id=cd\.mova\.mova\.driver&referrer=ref%3DSGAB12CD/,
    );
  });

  for (const path of ["/privacy", "/cgu", "/account-deletion", "/support"]) {
    test(`la page ${path} reste en ligne`, async ({ page }) => {
      const res = await page.goto(path);
      expect(res?.status()).toBe(200);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    });
  }
});
