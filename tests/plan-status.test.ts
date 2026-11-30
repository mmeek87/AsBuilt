import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyPlan,
  currentStates,
  nextHistory,
  parseHistory,
  planChanges,
  planCounts,
  sinceLast,
  type History,
} from "../server/plan-status.ts";
import { pageExists } from "../server/route-scan.ts";
import { coverage, featureMapSchema } from "../server/feature-map.ts";
import { commentBody, planLines } from "../server/pr-comment.ts";
import { loadHistory, siteLabel } from "../server/action.ts";
import { renderStatusReport, statusModel } from "../server/status-report.ts";

const source = { url: "https://github.com/o/r/pull/7", sha: "d855cddfddc6997b6d8e2db2e3be9a960cb98b34", repository: "o/r", pr: 7 };
const report = (statuses: string[], status = "complete") =>
  ({
    id: "r",
    status,
    createdAt: "2026-11-30T10:00:00Z",
    finishedAt: "2026-11-30T10:01:00Z",
    mode: "preview",
    plan: { target: "https://staging.example.com", intent: "x", criteria: [], source },
    results: statuses.map((s, i) => ({
      criterion: { id: `c${i}`, expected: `Expected ${i}`, kind: "text", value: "" },
      viewport: i % 2 ? "Mobile" : "Desktop",
      status: s,
      observed: s === "pass" ? "ok" : "No match",
      steps: [],
    })),
    blockedRequests: 0,
    limitations: [],
  }) as any;
const map = (features: any[]) => featureMapSchema.parse({ app: "Shop", features });
const one = (f: any, statuses?: string[], ctx: any = {}) => {
  const m = map([f, { id: "other", name: "Other", where: "/" }]);
  const runs = statuses ? [{ feature: f.check ?? "x", report: report(statuses) }] : [];
  return classifyPlan(m, runs, ctx);
};

test("no evidence at all: a failing planned feature is not built yet, kept out of failures", () => {
  const { items, deferred } = one({ id: "track", name: "Track a barrel", phase: "now", check: "track", where: "/track" }, ["fail", "fail"]);
  assert.equal(items[0].state, "not_built");
  assert.deepEqual(items[0].evidence, []);
  assert.ok(deferred.has("track"));
});

test("built but broken never hides as not built yet", () => {
  const f = { id: "track", name: "Track a barrel", phase: "now", check: "track", where: "/track" };
  // 1. Partly works: one check passes, one fails.
  assert.equal(one(f, ["pass", "fail"]).items[0].state, "failing");
  // 2. Worked on an earlier run of the main code: a regression.
  const history: History = { version: 1, updated: "x", features: { track: { provenAt: "2026-11-01", last: "pass", lastAt: "2026-11-01" } } };
  assert.equal(one(f, ["fail", "fail"], { history }).items[0].state, "failing");
  // 3. Its own page exists in the code (for example a renamed button).
  assert.equal(one(f, ["fail", "fail"], { routes: ["/", "/track"] }).items[0].state, "failing");
  // 4. The assistant marked it built.
  assert.equal(one({ ...f, built: true }, ["fail", "fail"]).items[0].state, "failing");
  for (const c of [
    one(f, ["pass", "fail"]),
    one(f, ["fail", "fail"], { history }),
    one(f, ["fail", "fail"], { routes: ["/track"] }),
    one({ ...f, built: true }, ["fail"]),
  ])
    assert.equal(c.deferred.size, 0, "a built feature's failure is always counted");
});

test("a shared page proves nothing about one feature", () => {
  // The home page, and any page another feature also names, don't count.
  const m = map([
    { id: "a", name: "Pay", phase: "now", check: "a", where: "/" },
    { id: "b", name: "Cart", phase: "now", check: "b", where: "/cart" },
    { id: "c", name: "Cart total", phase: "now", check: "c", where: "/cart" },
  ]);
  const runs = ["a", "b", "c"].map((feature) => ({ feature, report: report(["fail"]) }));
  const { items } = classifyPlan(m, runs, { routes: ["/", "/cart"] });
  assert.deepEqual(items.map((i) => i.state), ["not_built", "not_built", "not_built"]);
});

test("passing, not verified, later, dropped, and features without checks", () => {
  const f = { id: "t", name: "T", phase: "now", check: "t", where: "/t" };
  assert.equal(one(f, ["pass", "pass"]).items[0].state, "proven");
  // One check passed and one couldn't be confirmed: not proven, not failing.
  assert.equal(one(f, ["pass", "not_verified"]).items[0].state, "not_verified");
  assert.equal(one(f, ["not_verified", "not_verified"]).items[0].state, "not_verified");
  assert.equal(one(f, ["pass"], {}).items[0].state, "proven");
  // An unfinished run can't prove anything.
  const m = map([f]);
  assert.equal(classifyPlan(m, [{ feature: "t", report: report(["pass"], "interrupted") }]).items[0].state, "not_verified");
  // Later: not counted against now; a passing later feature is proven early.
  assert.equal(one({ ...f, phase: "later" }, ["fail"]).items[0].state, "later");
  assert.ok(one({ ...f, phase: "later" }, ["fail"]).deferred.has("t"));
  assert.equal(one({ ...f, phase: "later" }, ["pass"]).items[0].state, "proven");
  assert.equal(one({ ...f, phase: "dropped", why: "Not for launch" }, ["fail"]).items[0].state, "dropped");
  // No check file: not built, or built and needs a check.
  assert.equal(one({ id: "n", name: "N", phase: "now", where: "/n" }).items[0].state, "not_built");
  assert.equal(one({ id: "n", name: "N", phase: "now", where: "/n" }, undefined, { routes: ["/n"] }).items[0].state, "needs_check");
  // A check file that didn't run is reported as such, not as not built.
  assert.equal(one(f).items[0].state, "not_run");
  // Features without a phase are untouched.
  assert.equal(classifyPlan(map([{ id: "x", name: "X", check: "x" }]), [{ feature: "x", report: report(["fail"]) }]).items.length, 0);
});

test("plan counts cover only features planned for now", () => {
  const m = map([
    { id: "a", name: "A", phase: "now", check: "a" },
    { id: "b", name: "B", phase: "now" },
    { id: "c", name: "C", phase: "later" },
    { id: "d", name: "D", phase: "dropped" },
  ]);
  const { items } = classifyPlan(m, [{ feature: "a", report: report(["pass"]) }]);
  assert.deepEqual(
    { ...planCounts(items) },
    { total: 2, proven: 1, failing: 0, notVerified: 0, notBuilt: 1, needsCheck: 0, notRun: 0, later: 1, dropped: 1 },
  );
});

test("history keeps proof of having worked, and says what changed", () => {
  const m = map([
    { id: "a", name: "Browse", check: "a" },
    { id: "b", name: "Pay", check: "b" },
    { id: "c", name: "Track", phase: "now", check: "c" },
  ]);
  const runs1 = [
    { feature: "a", report: report(["pass"]) },
    { feature: "b", report: report(["fail"]) },
    { feature: "c", report: report(["pass"]) },
  ];
  const p1 = classifyPlan(m, runs1);
  const h1 = nextHistory(undefined, currentStates(m, runs1, p1.items), "2026-11-29T00:00:00Z", source.sha);
  assert.equal(h1.features.a.provenAt, "2026-11-29T00:00:00Z");
  assert.equal(h1.features.b.provenAt, undefined);
  const runs2 = [
    { feature: "a", report: report(["fail"]) },
    { feature: "b", report: report(["pass"]) },
    { feature: "c", report: report(["fail"]) },
  ];
  const p2 = classifyPlan(m, runs2, { history: h1 });
  assert.equal(p2.items[0].state, "failing", "it worked before, so now it's broken");
  const states = currentStates(m, runs2, p2.items);
  const names = new Map(m.features.map((f) => [f.id, f.name]));
  const s = sinceLast(h1, states, names);
  assert.deepEqual(s.newlyBroken.sort(), ["Browse", "Track"]);
  assert.deepEqual(s.newlyProven, ["Pay"]);
  const h2 = nextHistory(h1, states, "2026-11-30T00:00:00Z");
  assert.equal(h2.features.a.provenAt, "2026-11-29T00:00:00Z", "proof is kept after a failure");
  assert.equal(h2.features.a.last, "fail");
  assert.deepEqual(parseHistory(JSON.parse(JSON.stringify(h2)))?.features.a, h2.features.a);
  assert.equal(parseHistory({ version: 2 }), undefined);
  assert.deepEqual(parseHistory({ version: 1, updated: "x", features: { "../x": { last: "pass" } } })?.features, {});
});

test("plan and check edits in a pull request are listed, so done can't be quietly redefined", () => {
  const base = {
    map: map([
      { id: "a", name: "Track", phase: "now", check: "track", promise: "See where my barrel is" },
      { id: "b", name: "Quotes", phase: "now" },
      { id: "c", name: "Refunds", phase: "now" },
      { id: "d", name: "Chat", phase: "now" },
    ]),
    checks: {
      track: { criteria: [{ id: "1", kind: "text", value: "In transit" }, { id: "2", kind: "text", value: "Arrives" }] },
      pay: { criteria: [{ id: "1", kind: "text", value: "Paid" }] },
    },
  };
  const head = {
    map: map([
      { id: "a", name: "Track", phase: "now", check: "track", promise: "See where my barrel is, roughly" },
      { id: "b", name: "Quotes", phase: "later", why: "After launch" },
      { id: "c", name: "Refunds", phase: "dropped", why: "Handled by email" },
      { id: "e", name: "Pickup code", phase: "now", check: "pickup", promise: "Families see a code to collect their barrel" },
    ]),
    checks: {
      track: { criteria: [{ id: "1", kind: "text", value: "Transit" }] },
      pickup: { criteria: [{ id: "1", kind: "text", value: "Code", expected: "A pickup code is shown" }] },
    },
  };
  const changes = planChanges(base, head, [
    { name: "track", status: "modified" },
    { name: "pay", status: "removed" },
    { name: "pickup", status: "added" },
  ]);
  const kinds = changes.map((c) => `${c.kind}:${c.name}`);
  assert.ok(kinds.includes("removed:Chat"));
  assert.ok(kinds.includes("moved_later:Quotes"));
  assert.ok(kinds.includes("dropped:Refunds"));
  assert.ok(kinds.includes("promise_changed:Track"));
  assert.ok(kinds.includes("check_removed:pay"));
  assert.deepEqual(changes.find((c) => c.kind === "check_changed"), {
    kind: "check_changed",
    name: "Track",
    removed: 1,
    changed: 1,
    details: [{ before: "text “In transit”", after: "text “Transit”" }],
  });
  assert.deepEqual(changes.find((c) => c.kind === "check_added"), {
    kind: "check_added",
    name: "Pickup code",
    promise: "Families see a code to collect their barrel",
    expected: ["A pickup code is shown"],
  });
  const lines = planLines({ items: [], changes }).join("\n");
  assert.match(lines, /Removed from the plan: `Chat`/);
  assert.match(lines, /Moved to later: `Quotes` \(`After launch`\)/);
  assert.match(lines, /Check changed: `Track` \(1 removed, 1 changed\)\n  Looked for `text “In transit”`, now looks for `text “Transit”`/);
  assert.match(lines, /Promised: `Families see a code to collect their barrel`\n  The check looks for: `A pickup code is shown`/);
});

test("the comment shows the plan, gaps and history plainly, and stays inert", () => {
  const m = map([
    { id: "a", name: "Browse", phase: "now", check: "a" },
    { id: "b", name: "Track `x` <b>@team</b>", phase: "now" },
    { id: "c", name: "Pickup", phase: "now", where: "/pickup" },
    { id: "d", name: "Chat", phase: "later" },
  ]);
  const { items } = classifyPlan(m, [{ feature: "a", report: report(["pass"]) }], { routes: ["/pickup"] });
  const text = planLines({
    items,
    since: { newlyProven: ["Browse"], newlyBroken: [] },
    historyNote: "AsBuilt couldn't read earlier runs.",
  }).join("\n");
  assert.match(text, /\*\*Your plan: 1 of 3 features planned for now is proven\.\*\* 1 not built yet · 1 built but without a check\./);
  assert.match(text, /Not built yet: `Track x <b>@team<\/b>`/);
  assert.match(text, /Built but without a check: `Pickup`/);
  assert.match(text, /Planned for later: 1\./);
  assert.match(text, /Since the last run on your main code:\*\* newly proven: `Browse`/);
  assert.match(text, /_AsBuilt couldn't read earlier runs\._/);
  const empty = { ...report([]), results: [] };
  assert.match(commentBody(empty, { plan: { items } }), /Nothing was checked in a browser this time/);
  assert.match(commentBody(report(["pass"]), { site: "Test site" }), /Target: Test site · `https:\/\/staging\.example\.com`/);
});

test("coverage leaves planned features to the plan", () => {
  const m = map([
    { id: "a", name: "A", check: "a" },
    { id: "b", name: "B" },
    { id: "c", name: "C", phase: "now" },
  ]);
  const c = coverage(m, new Set(["a"]));
  assert.equal(c.total, 2);
  assert.deepEqual(c.unchecked.map((u) => u.name), ["B"]);
});

test("the status report counts the plan and lists what isn't built", () => {
  const m = map([
    { id: "a", name: "Browse", phase: "now", check: "a" },
    { id: "b", name: "Track", phase: "now", check: "b", promise: "See where my barrel is" },
    { id: "c", name: "Chat", phase: "later", promise: "Message the store" },
    { id: "d", name: "Refunds", phase: "dropped", why: "Handled by email" },
  ]);
  const runs = [
    { feature: "a", report: report(["pass"]) },
    { feature: "b", report: report(["fail"]) },
  ];
  const { items, deferred } = classifyPlan(m, runs);
  const model = statusModel({
    runs,
    map: m,
    plan: { items, since: { newlyProven: [], newlyBroken: ["Browse"] } },
    site: "Test site",
    deferred,
    url: "https://staging.example.com",
  });
  assert.deepEqual(model.features.map((f) => f.name), ["Browse"]);
  assert.deepEqual(model.notBuilt, [{ name: "Track", promise: "See where my barrel is" }]);
  const html = renderStatusReport(model);
  assert.match(html, /1 of 2 features planned for now is proven\. 1 isn&#39;t built yet\./);
  assert.match(html, /<h2 id="not-built-h">Not built yet/);
  assert.match(html, /Promised: See where my barrel is/);
  assert.match(html, /Planned for later \(1\)/);
  assert.match(html, /Dropped from the plan \(1\)/);
  assert.match(html, /Handled by email/);
  assert.match(html, /<strong>Newly broken:<\/strong> Browse/);
  assert.match(html, /<p class="meta">Test site: https:\/\/staging\.example\.com/);
  assert.match(html, /<li class="t nb"><a href="#not-built">/);
});

test("which site was checked, and history access", () => {
  assert.equal(siteLabel("live", undefined, {}, [], {}), "Live site");
  assert.equal(siteLabel("", "Production", {}, [], {}), "Live site");
  assert.equal(siteLabel("", undefined, { deployment_status: { environment: "Preview" } }, [], {}), "Preview");
  assert.equal(siteLabel("", undefined, {}, [{ environment: "test" }], {}), "Test site");
  assert.equal(siteLabel("", undefined, {}, [], {}), undefined);
  const dir = mkdtempSync(join(tmpdir(), "asbuilt-h-"));
  assert.deepEqual(loadHistory(dir), {});
  writeFileSync(join(dir, "history.json"), JSON.stringify({ version: 1, updated: "u", features: { a: { last: "pass", provenAt: "p", lastAt: "l" } } }));
  assert.equal(loadHistory(dir).history?.features.a.provenAt, "p");
  const none = join(dir, "none");
  mkdirSync(none);
  writeFileSync(join(none, "no-access"), "");
  assert.match(loadHistory(none).note!, /actions: read/);
  assert.deepEqual(loadHistory(undefined), {});
});

test("a page exists only if the feature's own page is in the code", () => {
  assert.ok(pageExists("/track", ["/", "/track"]));
  assert.ok(pageExists("/orders/[id]", ["/orders/[orderId]"]));
  assert.ok(pageExists("/orders/*", ["/orders/[id]"]));
  assert.ok(!pageExists("/orders", ["/orders/[id]"]));
  assert.ok(!pageExists("/", ["/"]));
  assert.ok(!pageExists("/track", ["/tracking"]));
});

test("a gutted check shows what it used to look for", () => {
  const checks = (value: string) => ({
    priv: { criteria: [{ id: "n", kind: "text", value, match: "contains", occurrence: "none" }] },
  });
  const changes = planChanges({ checks: checks("In transit") }, { checks: checks("EB-") }, [{ name: "priv", status: "modified" }]);
  const text = planLines({ items: [], changes }).join("\n");
  assert.match(text, /Looked for `no text “In transit”`, now looks for `no text “EB-”`/);
});
