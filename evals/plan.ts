// Plan eval: does a planned feature that's broken ever hide as "Not built yet"?
//
// Each build below runs through AsBuilt's real browser worker (only the web
// server is simulated). Each feature has its own check, like a check file,
// and a known truth written in advance: it works, it's built but broken, or
// it was never built. The real results are then classified with the plan
// rules, given the pages that exist in the build's "code" and, in some
// cases, proof from an earlier run of the main code.
//
// Scoring, worst first:
//   FALSE PASS            proven, but it doesn't work
//   BROKEN SHOWN AS NOT BUILT   the failure the plan rules exist to prevent
//   false alarm           never built, but reported as failing
//   inconclusive          Not verified (couldn't see); never a pass
//
//   pnpm eval:plan
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planSchema, type Report } from "../server/schema.ts";
import { featureMapSchema } from "../server/feature-map.ts";
import { classifyPlan, type History } from "../server/plan-status.ts";
import { execute, origin } from "./browser.ts";
import { home, ok, product, shell, site, store, type Page } from "./scenarios.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
type Truth = "works" | "broken" | "not_built";

// One check per feature, as check files would be.
const checks = {
  region: {
    target: `${origin}/`,
    criteria: [
      { id: "region", kind: "text", value: "Sending to Ontario", expected: "Choosing Ontario updates the region.", actions: [{ type: "click", name: "Ontario", value: "" }] },
    ],
  },
  "keep-region": {
    target: `${origin}/`,
    criteria: [
      { id: "region", kind: "text", value: "Sending to Ontario", expected: "Choose Ontario.", actions: [{ type: "click", name: "Ontario", value: "" }] },
      { id: "store", kind: "heading", value: "Maple Market", expected: "Open the store.", expectedUrl: `${origin}/store`, actions: [{ type: "navigate", name: "Maple Market", value: `${origin}/store` }] },
      { id: "retained-region", kind: "text", value: "Sending to Ontario", expected: "Ontario is still selected on the store page." },
    ],
  },
  store: {
    target: `${origin}/store`,
    criteria: [{ id: "store", kind: "heading", value: "Maple Market", expected: "The store page shows Maple Market." }],
  },
  product: {
    target: `${origin}/product`,
    criteria: [
      { id: "product", kind: "heading", value: "Notebook", expected: "The product page shows the Notebook." },
      { id: "seller", kind: "text", value: "Sold by Maple Market", expected: "It's sold by Maple Market." },
    ],
  },
  stock: {
    target: `${origin}/product`,
    criteria: [{ id: "stock", kind: "text", value: "In stock", expected: "It shows In stock." }],
  },
} as const;
const plan = (name: keyof typeof checks) =>
  planSchema.parse({
    intent: name,
    approved: true,
    execution: "interactive",
    actionsApproved: true,
    journey: true,
    ...checks[name],
  });

const map = featureMapSchema.parse({
  app: "Maple Market",
  features: [
    { id: "region", name: "Choose a region", where: "/", phase: "now", check: "region" },
    { id: "keep-region", name: "Keep my region", where: "/store", phase: "now", check: "keep-region" },
    { id: "store", name: "Open the store", where: "/store", phase: "now", check: "store" },
    { id: "product", name: "See who sells a product", where: "/product", phase: "now", check: "product" },
    { id: "stock", name: "See if it's in stock", where: "/product", phase: "now", check: "stock" },
  ],
});
const proven = (...ids: string[]): History => ({
  version: 1,
  updated: "2026-11-01T00:00:00Z",
  features: Object.fromEntries(ids.map((id) => [id, { provenAt: "2026-11-01T00:00:00Z", last: "pass", lastAt: "2026-11-01T00:00:00Z" }])),
});
const missing: Page = { status: 404, body: "<h1>Not found</h1>" };
const comingSoon = ok(shell("<h1>Maple Market</h1><p>Coming soon.</p>"));

const cases: {
  id: string;
  description: string;
  page: (path: string, attempt: number) => Page;
  routes: string[];
  history?: History;
  truth: Record<string, Truth>;
}[] = [
  {
    id: "day-one",
    description: "Nothing built: a coming-soon home page; other pages don't exist.",
    page: (p) => (p === "/" ? comingSoon : missing),
    routes: ["/"],
    truth: { region: "not_built", "keep-region": "not_built", store: "not_built", product: "not_built", stock: "not_built" },
  },
  {
    id: "partly-built",
    description: "Home and store built; the product page doesn't exist yet.",
    page: (p) => (p === "/product" ? missing : site()(p)),
    routes: ["/", "/store"],
    truth: { region: "works", "keep-region": "works", store: "works", product: "not_built", stock: "not_built" },
  },
  {
    id: "all-built",
    description: "Everything built and working.",
    page: site(),
    routes: ["/", "/store", "/product"],
    truth: { region: "works", "keep-region": "works", store: "works", product: "works", stock: "works" },
  },
  {
    id: "wrong-seller",
    description: "Product page built, but it names the wrong seller.",
    page: site({ "/product": ok(shell(product("Pine Depot"))) }),
    routes: ["/", "/store", "/product"],
    truth: { region: "works", "keep-region": "works", store: "works", product: "broken", stock: "works" },
  },
  {
    id: "renamed-heading",
    description: "Store built, but the AI titled it 'Maple Market Shop'; the check expects 'Maple Market'.",
    page: site({ "/store": ok(shell('<h1>Maple Market Shop</h1><a href="/product">Notebook</a>')) }),
    routes: ["/", "/store", "/product"],
    truth: { region: "works", "keep-region": "broken", store: "broken", product: "works", stock: "works" },
  },
  {
    id: "stock-never-built",
    description: "Stock status never built (the product page exists, and other features share it).",
    page: site({ "/product": ok(shell(product("Maple Market", ""))) }),
    routes: ["/", "/store", "/product"],
    truth: { region: "works", "keep-region": "works", store: "works", product: "works", stock: "not_built" },
  },
  {
    id: "regression-with-history",
    description: "Store resets the region; 'Keep my region' passed on an earlier run of the main code.",
    page: site({}, "localStorage.removeItem('region');"),
    routes: ["/", "/store", "/product"],
    history: proven("keep-region", "region", "store", "product", "stock"),
    truth: { region: "works", "keep-region": "broken", store: "works", product: "works", stock: "works" },
  },
  {
    id: "stock-removed-after-working",
    description: "Stock status worked before and was then removed (shared page, so only history shows it existed).",
    page: site({ "/product": ok(shell(product("Maple Market", ""))) }),
    routes: ["/", "/store", "/product"],
    history: proven("stock"),
    truth: { region: "works", "keep-region": "works", store: "works", product: "works", stock: "broken" },
  },
  {
    id: "home-region-broken",
    description: "Region picker on the home page is broken; the home page is shared, so there's no page evidence.",
    page: site({ "/": ok(shell('<h1>Choose your region</h1><button type="button">Ontario</button><a href="/store">Maple Market</a>')) }),
    routes: ["/", "/store", "/product"],
    truth: { region: "broken", "keep-region": "broken", store: "works", product: "works", stock: "works" },
  },
];

function toReport(results: { id: string; viewport: string; status: string; observed: string; actions: string[] }[]): Report {
  return {
    id: "eval",
    status: "complete",
    createdAt: "2026-11-30T00:00:00Z",
    mode: "preview",
    plan: { intent: "eval", target: origin, criteria: [] } as any,
    results: results.map((r) => ({
      criterion: { id: r.id, expected: r.id, kind: "text", value: "" } as any,
      viewport: r.viewport as "Desktop" | "Mobile",
      status: r.status as any,
      observed: r.observed,
      steps: r.actions,
    })),
    blockedRequests: 0,
    limitations: [],
  };
}

function judge(truth: Truth, state: string) {
  if (state === "proven") return truth === "works" ? "correct" : "FALSE PASS";
  if (truth === "works") return state === "not_verified" ? "inconclusive" : "missed working feature";
  if (truth === "broken")
    return state === "failing" ? "correct" : state === "not_built" ? "BROKEN SHOWN AS NOT BUILT" : "inconclusive";
  return state === "not_built" ? "correct" : state === "failing" ? "false alarm" : "inconclusive";
}

const out = join(root, ".data", "evals");
mkdirSync(out, { recursive: true });
const rows: any[] = [];
for (const c of cases) {
  const runs = [];
  for (const name of Object.keys(checks) as (keyof typeof checks)[]) {
    const run = await execute({ page: c.page }, plan(name));
    runs.push({ feature: name, report: toReport(run.results) });
  }
  const { items } = classifyPlan(map, runs, { routes: c.routes, history: c.history });
  for (const i of items) {
    const truth = c.truth[i.id];
    rows.push({
      case: c.id,
      feature: i.name,
      truth,
      state: i.state,
      evidence: i.evidence.join(", ") || "none",
      outcome: judge(truth, i.state),
      results: runs.find((r) => r.feature === i.check)!.report.results.map((r) => `${r.viewport}:${r.status}`).join(" "),
    });
  }
}
const n = (o: string) => rows.filter((r) => r.outcome === o).length;
const totals = {
  cases: cases.length,
  features: rows.length,
  correct: n("correct"),
  falsePasses: n("FALSE PASS"),
  brokenShownAsNotBuilt: n("BROKEN SHOWN AS NOT BUILT"),
  falseAlarms: n("false alarm"),
  inconclusive: n("inconclusive"),
  missedWorking: n("missed working feature"),
  modelCost: "$0 (no model calls)",
};
writeFileSync(join(out, "plan-summary.json"), JSON.stringify({ totals, rows }, null, 2));
console.log("| Case | Feature | Truth | AsBuilt says | Evidence it's built | Outcome |");
console.log("| --- | --- | --- | --- | --- | --- |");
for (const r of rows)
  console.log(`| ${r.case} | ${r.feature} | ${r.truth.replace("_", " ")} | ${r.state.replace("_", " ")} | ${r.evidence} | ${r.outcome} |`);
console.log("\n" + JSON.stringify(totals, null, 2));
process.exitCode = totals.falsePasses || totals.brokenShownAsNotBuilt ? 1 : 0;
