import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  featureRow,
  readLogo,
  renderStatusReport,
  statusModel,
} from "../server/status-report.ts";
import { settingsSchema } from "../server/feature-map.ts";
import { commentBody } from "../server/pr-comment.ts";
import { statusReportLine } from "../server/action.ts";

const source = {
  sha: "d855cddfddc6997b6d8e2db2e3be9a960cb98b34",
  repository: "mmeek87/shop",
  pr: 4,
};
const report = (results: any[], status = "complete") =>
  ({
    id: "r1",
    status,
    createdAt: "2026-11-29T11:40:00Z",
    finishedAt: "2026-11-29T11:52:00Z",
    mode: "preview",
    plan: { target: "https://staging.example.com/buyer", source, criteria: [] },
    results,
    blockedRequests: 0,
    limitations: [],
  }) as any;
const r = (id: string, viewport: string, status: string, observed = "ok", screenshot?: string) => ({
  criterion: { id, expected: `Expected ${id}`, kind: "text", value: "" },
  viewport,
  status,
  observed,
  steps: [],
  screenshot,
});

test("a feature passes only when every check passed on every viewport", () => {
  assert.equal(featureRow("A", report([r("c1", "Desktop", "pass"), r("c1", "Mobile", "pass")])).status, "pass");
  assert.equal(featureRow("A", report([r("c1", "Desktop", "pass"), r("c1", "Mobile", "not_verified")])).status, "not_verified");
  assert.equal(featureRow("A", report([r("c1", "Desktop", "not_verified"), r("c2", "Mobile", "fail")])).status, "fail");
  assert.equal(featureRow("A", report([])).status, "not_verified");
  const cut = featureRow("A", report([r("c1", "Desktop", "pass")], "interrupted"));
  assert.equal(cut.status, "not_verified", "an unfinished run never proves a feature");
  assert.match(cut.note!, /stopped/);
  const grouped = featureRow("A", report([r("c1", "Desktop", "pass"), r("c1", "Mobile", "pass"), r("c2", "Desktop", "pass")]));
  assert.equal(grouped.checks.length, 2);
  assert.equal(grouped.checks[0].results.length, 2);
});

test("nothing the run didn't check is dropped or shown as a pass", () => {
  const map = {
    app: "Shop",
    features: [
      { id: "browse", name: "Browse", check: "browse" },
      { id: "pay", name: "Pay", check: "pay" },
      { id: "quote", name: "Quote", check: "quote" },
      { id: "faq", name: "FAQ" },
      { id: "email", name: "Email", why: "Emails can't be checked in a browser" },
      { id: "admin", name: "Admin", check: "admin" },
    ],
  };
  const m = statusModel({
    runs: [
      { feature: "browse", report: report([r("c1", "Desktop", "pass")]) },
      { feature: "pay", report: report([r("c1", "Desktop", "fail", "No confirmation")]) },
      { feature: "extra", report: report([r("c1", "Desktop", "pass")]) },
      { feature: "admin", report: report([r("c1", "Desktop", "fail")]) },
    ],
    broken: ["quote: isn't valid JSON."],
    map,
    settings: { report: { exclude: ["admin"] } },
    unmappedPages: 3,
  });
  assert.equal(m.product, "Shop");
  assert.deepEqual(m.features.map((f) => [f.name, f.status]), [
    ["Pay", "fail"],
    ["Browse", "pass"],
    ["Extra", "pass"],
  ]);
  assert.deepEqual(m.notRun, [{ name: "Quote", why: "isn't valid JSON." }]);
  assert.deepEqual(m.noCheck, [{ name: "FAQ" }, { name: "Email", why: "Emails can't be checked in a browser" }]);
  assert.equal(m.leftOut, 1);
  assert.equal(m.commit, "d855cdd");
  assert.equal(m.target, "https://staging.example.com");

  const html = renderStatusReport(m);
  assert.match(html, /Shop: what works, as of November 29, 2026/);
  assert.match(html, /Needs attention/);
  assert.match(html, /Email<\/span><span class="why">Emails can&#39;t be checked in a browser/);
  assert.equal(statusModel({ runs: [], url: "https://o.github.io/demo/pr-5/?token=x" }).target, "https://o.github.io/demo/pr-5");
  assert.match(html, /No confirmation/);
  assert.match(html, /Didn't run: isn&#39;t valid JSON/);
  assert.match(html, /1 feature was left out of this report on purpose/);
  assert.match(html, /3 pages in the code aren&#39;t in the feature list yet/);
  assert.match(html, /Verified by <a href="https:\/\/mmeek87\.github\.io\/AsBuilt\/">AsBuilt<\/a>/);
  assert.doesNotMatch(html, /Admin/);
});

test("the settings name wins over the feature map and repository name", () => {
  const runs = [{ feature: "a", report: report([r("c1", "Desktop", "pass")]) }];
  assert.equal(statusModel({ runs, settings: { report: { name: "eBarrel" } }, map: { app: "X", features: [{ id: "a", name: "A" }] } }).product, "eBarrel");
  assert.equal(statusModel({ runs, repository: "mmeek87/my-shop" }).product, "My shop");
});

test("page text can't inject markup, scripts or links into the report", () => {
  const evil = `<script>alert(1)</script><img src=x onerror=alert(1)>"'`;
  const m = statusModel({
    runs: [{ feature: "a", report: report([r("c1", "Desktop", "fail", evil)]) }],
    map: { app: `<b>${evil}</b>`, features: [{ id: "a", name: evil, check: "a" }] },
    runUrl: "javascript:alert(1)",
  });
  const html = renderStatusReport(m);
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img src=x/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /Content-Security-Policy" content="default-src 'none'/);
});

test("screenshots go with the feature, failures first", () => {
  const dir = mkdtempSync(join(tmpdir(), "asbuilt-report-"));
  mkdirSync(join(dir, "screenshots", "a"), { recursive: true });
  writeFileSync(join(dir, "screenshots", "a", "desktop.png"), "x");
  writeFileSync(join(dir, "screenshots", "a", "step-2.png"), "x");
  const m = statusModel({
    runs: [
      {
        feature: "a",
        report: report([
          r("c1", "Desktop", "pass", "ok", "/evidence/r1/desktop.png"),
          r("c2", "Desktop", "fail", "no", "/evidence/r1/step-2.png"),
          r("c3", "Desktop", "pass", "ok", "/evidence/r1/missing.png"),
        ]),
      },
    ],
    results: dir,
  });
  assert.equal(m.features[0].shot, join(dir, "screenshots", "a", "step-2.png"));
  const html = renderStatusReport(m, {
    images: new Map([[m.features[0].shot!, "data:image/jpeg;base64,AAAA"]]),
  });
  assert.match(html, /<img src="data:image\/jpeg;base64,AAAA" alt="Desktop screenshot from the A check"/);
});

test("logos must be small images inside the repository", () => {
  const dir = mkdtempSync(join(tmpdir(), "asbuilt-logo-"));
  writeFileSync(join(dir, "logo.png"), "png");
  writeFileSync(join(dir, "logo.html"), "<script>");
  writeFileSync(join(dir, "big.png"), Buffer.alloc(300_001));
  assert.equal(readLogo("logo.png", dir).dataUri, "data:image/png;base64,cG5n");
  assert.match(readLogo("logo.html", dir).problem!, /\.png/);
  assert.match(readLogo("../etc/x.png", dir).problem!, /inside the repository/);
  assert.match(readLogo("big.png", dir).problem!, /300 KB/);
  assert.match(readLogo("none.png", dir).problem!, /wasn't found/);
  assert.deepEqual(readLogo(undefined, dir), {});
});

test("settings accept report name, logo and exclusions, and nothing else", () => {
  assert.ok(settingsSchema.safeParse({ report: { name: "eBarrel", logo: "public/logo.png", exclude: ["admin"] } }).success);
  assert.ok(!settingsSchema.safeParse({ report: { theme: "dark" } }).success);
  assert.ok(!settingsSchema.safeParse({ report: { exclude: ["Bad Id"] } }).success);
});

test("the PR comment says where the report is", () => {
  const line = statusReportLine("https://github.com/o/r/actions/runs/1", true);
  assert.match(line, /asbuilt-status-report/);
  assert.match(line, /PDF/);
  const body = commentBody(report([r("c1", "Desktop", "pass")]), { statusReport: line });
  assert.ok(body.includes(line));
  assert.ok(!commentBody(report([r("c1", "Desktop", "pass")])).includes("Status report"));
});

test("long reports stay short: problems open, working features one line, gaps folded", () => {
  const runs = Array.from({ length: 25 }, (_, i) => ({
    feature: `f${i}`,
    report: report([
      r("c1", "Desktop", i === 0 ? "fail" : "pass", i === 0 ? "Missing button" : "ok"),
      r("c2", "Desktop", "pass"),
    ]),
  }));
  const map = {
    features: [
      ...runs.map((x, i) => ({ id: x.feature, name: `Feature ${i}`, who: i % 2 ? "Stores" : "Shoppers", check: x.feature })),
      ...Array.from({ length: 15 }, (_, i) => ({ id: `g${i}`, name: `Gap ${i}` })),
    ],
  };
  const m = statusModel({ runs, map });
  const html = renderStatusReport(m);
  assert.match(html, /<h2 id="summary-h" class="verdict">24 of 40 features are proven working\. 1 needs attention\.<\/h2>/);
  // The failing feature's passing check is folded; its failure is open.
  assert.match(html, /Missing button[\s\S]*<details class="more"><summary>1 other check passed<\/summary>/);
  // Working features are one line each, grouped by who uses them.
  assert.equal((html.match(/<li><details><summary><span class="tick"/g) ?? []).length, 24);
  assert.match(html, /<h3 class="group">Shoppers <span class="muted">12<\/span><\/h3>/);
  assert.match(html, /<h3 class="group">Stores <span class="muted">12<\/span><\/h3>/);
  // Gaps: 10 shown, the rest folded; the PDF lists them all.
  assert.match(html, /<summary>Show 5 more<\/summary>/);
  const print = renderStatusReport(m, { print: true });
  assert.doesNotMatch(print, /Show \d+ more/);
  assert.equal((print.match(/No check yet/g) ?? []).length, 15);
  // Summary totals link to their sections.
  assert.match(html, /<li class="t fail"><a href="#attention">/);
  assert.match(html, /<li class="t none"><a href="#gaps">/);
});
