import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

const root = resolve(__dirname, "..");
const read = (p) => readFileSync(resolve(root, p), "utf-8");

describe("search basics", () => {
  const sitemap = read("public/sitemap.xml");
  const locs = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]);
  const prerender = read("scripts/prerender.mjs");
  const routes = [...prerender.match(/const ROUTES = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  it("lists every prerendered route in the sitemap, plus the home page", () => {
    expect(routes.length).toBeGreaterThan(5);
    for (const r of routes) expect(locs).toContain(`https://briancline.co${r}`);
    expect(locs).toContain("https://briancline.co/");
  });

  it("has no duplicate or malformed sitemap entries", () => {
    expect(new Set(locs).size).toBe(locs.length);
    for (const l of locs) expect(l).toMatch(/^https:\/\/briancline\.co(\/[a-z0-9\-/]*)?$/);
  });

  it("points robots.txt at the sitemap and does not block the site", () => {
    const robots = read("public/robots.txt");
    expect(robots).toMatch(/^Sitemap: https:\/\/briancline\.co\/sitemap\.xml$/m);
    expect(robots).not.toMatch(/^Disallow:\s*\/\s*$/m);
  });

  it("keeps page meta descriptions within 160 characters", () => {
    for (const f of ["Training", "Detailing", "Marine", "Deliveries", "TrainingFAQ", "Terms", "RecurringAuthorization"]) {
      const d = read(`src/services/pages/${f}.jsx`).match(/description="([^"]+)"/);
      expect(d, f).toBeTruthy();
      expect(d[1].length, f).toBeLessThanOrEqual(160);
    }
  });
});
