// Planned features: what the user asked for, compared with what was built.
//
// A browser can't tell "not built yet" from "built but broken". So a planned
// feature whose check fails counts as built (and its failure as a real Fail)
// whenever there is any evidence it exists:
//   1. one of its checks passes now (partly working is broken, not unbuilt)
//   2. it passed on an earlier run of the main code (a regression)
//   3. its own page exists in the code (not a page other features share)
//   4. AsBuilt could use its buttons or fields (they exist, even if they
//      don't do what was promised)
//   5. the assistant marked it built (this can only make results stricter)
// Only with no evidence at all is a failing planned feature "Not built yet".
// A check that can't load its page because it doesn't exist (HTTP 404 or
// 410), with no other evidence, is also "Not built yet", not "Not verified".
// When in doubt, it's treated as broken: the error can make a report stricter,
// never greener.
import type { Report, Result } from "./schema.ts";
import type { FeatureMap } from "./feature-map.ts";
import { pageExists, wherePaths } from "./route-scan.ts";

export type PlanState =
  | "proven"
  | "failing"
  | "not_verified"
  | "not_built"
  | "needs_check"
  | "not_run"
  | "later"
  | "dropped";
export type Evidence =
  | "passes_now"
  | "proven_before"
  | "own_page"
  | "controls_found"
  | "marked_built";

/** A button, field or menu the check managed to use (it exists). */
const USED = /^(click|fill|select|menu) “/i;
const GONE = /returned HTTP (404|410) \(not found\)/;
export type PlanItem = {
  id: string;
  name: string;
  phase: "now" | "later" | "dropped";
  state: PlanState;
  evidence: Evidence[];
  check?: string;
  promise?: string;
  why?: string;
};

/** What AsBuilt remembers from runs on the main code. */
export type History = {
  version: 1;
  updated: string;
  sha?: string;
  features: Record<string, { provenAt?: string; last: string; lastAt: string }>;
};

type Run = { feature: string; report: Report };
type Feature = FeatureMap["features"][number];

const rank: Record<Result["status"], number> = { fail: 0, not_verified: 1, pass: 2 };
function featureResult(report: Report): Result["status"] {
  const s = report.results.map((r) => r.status);
  if (!s.length) return "not_verified";
  const worst = s.reduce((a, b) => (rank[b] < rank[a] ? b : a));
  // An unfinished run can't prove a feature works.
  return report.status !== "complete" && worst === "pass" ? "not_verified" : worst;
}

/** A feature's own pages: the ones no other feature in the map names too. */
function ownPage(f: Feature, map: FeatureMap, routes: string[]) {
  if (!f.where) return false;
  const others = new Set(
    map.features.filter((o) => o.id !== f.id).flatMap((o) => wherePaths(o.where)),
  );
  const own = f.where
    .split(/,\s*/)
    .filter((w) => w.trim().startsWith("/"))
    .filter((w) => !wherePaths(w).some((p) => others.has(p)));
  return own.some((w) => pageExists(w, routes));
}

/**
 * Classify every planned feature (one with a phase) from this run's results
 * and the evidence rules above. Returns the plan and the check files whose
 * failures mean "not built yet" rather than "broken"; those are kept out of
 * the failure count, never shown as passing.
 */
export function classifyPlan(
  map: FeatureMap | undefined,
  runs: Run[],
  ctx: { routes?: string[]; history?: History } = {},
) {
  const items: PlanItem[] = [];
  const deferred = new Set<string>();
  for (const f of map?.features ?? []) {
    if (!f.phase) continue;
    const base = {
      id: f.id,
      name: f.name,
      phase: f.phase,
      check: f.check,
      promise: f.promise,
      why: f.why,
    };
    if (f.phase === "dropped") {
      items.push({ ...base, state: "dropped", evidence: [] });
      continue;
    }
    const run = f.check ? runs.find((r) => r.feature === f.check) : undefined;
    const evidence: Evidence[] = [];
    if (run?.report.results.some((r) => r.status === "pass")) evidence.push("passes_now");
    if (ctx.history?.features[f.id]?.provenAt) evidence.push("proven_before");
    if (map && ownPage(f, map, ctx.routes ?? [])) evidence.push("own_page");
    if (run?.report.results.some((r) => r.steps?.some((s) => USED.test(s))))
      evidence.push("controls_found");
    if (f.built) evidence.push("marked_built");
    const built = evidence.length > 0;
    let state: PlanState;
    if (!f.check) state = f.phase === "later" ? "later" : built ? "needs_check" : "not_built";
    else if (!run) state = f.phase === "later" ? "later" : "not_run";
    else {
      const result = featureResult(run.report);
      if (result === "pass") state = "proven";
      else if (result === "not_verified") {
        const firstProblem = run.report.results.find((r) => r.status !== "pass");
        const gone = !built && !!firstProblem && GONE.test(firstProblem.observed);
        state = f.phase === "later" ? "later" : gone ? "not_built" : "not_verified";
      }
      else if (built) state = "failing";
      else state = f.phase === "later" ? "later" : "not_built";
    }
    if (run && (state === "not_built" || state === "later")) deferred.add(run.feature);
    items.push({ ...base, state, evidence });
  }
  return { items, deferred };
}

/** Counts for the features planned for now. */
export function planCounts(items: PlanItem[]) {
  const now = items.filter((i) => i.phase === "now");
  const n = (s: PlanState) => now.filter((i) => i.state === s).length;
  return {
    total: now.length,
    proven: n("proven"),
    failing: n("failing"),
    notVerified: n("not_verified"),
    notBuilt: n("not_built"),
    needsCheck: n("needs_check"),
    notRun: n("not_run"),
    later: items.filter((i) => i.phase === "later").length,
    dropped: items.filter((i) => i.phase === "dropped").length,
  };
}

/** Each feature's state this run, for history and "what changed". */
export function currentStates(map: FeatureMap | undefined, runs: Run[], items: PlanItem[]) {
  const states = new Map<string, string>();
  const byCheck = new Map(runs.map((r) => [r.feature, r]));
  for (const f of map?.features ?? []) {
    const planned = items.find((i) => i.id === f.id);
    if (planned) {
      states.set(f.id, planned.state === "proven" ? "pass" : planned.state === "failing" ? "fail" : planned.state);
      continue;
    }
    const run = f.check ? byCheck.get(f.check) : undefined;
    if (run) states.set(f.id, featureResult(run.report));
  }
  // Check files without a map entry still count, by file name.
  const mapped = new Set((map?.features ?? []).flatMap((f) => (f.check ? [f.check] : [])));
  for (const r of runs)
    if (!mapped.has(r.feature)) states.set(`check:${r.feature}`, featureResult(r.report));
  return states;
}

/** Remember this run of the main code. Proof of having worked is kept. */
export function nextHistory(
  prev: History | undefined,
  states: Map<string, string>,
  at: string,
  sha?: string,
): History {
  const features: History["features"] = { ...(prev?.features ?? {}) };
  for (const [id, last] of states) {
    const old = features[id];
    features[id] = {
      ...(old?.provenAt || last === "pass" ? { provenAt: old?.provenAt ?? at } : {}),
      last,
      lastAt: at,
    };
  }
  return { version: 1, updated: at, ...(sha ? { sha } : {}), features };
}

/** What changed since the last run of the main code. */
export function sinceLast(
  prev: History | undefined,
  states: Map<string, string>,
  names: Map<string, string>,
) {
  const newlyProven: string[] = [];
  const newlyBroken: string[] = [];
  if (!prev) return { newlyProven, newlyBroken, since: undefined as string | undefined };
  for (const [id, now] of states) {
    const before = prev.features[id]?.last;
    if (!before || before === now) continue;
    const name = names.get(id) ?? id.replace(/^check:/, "");
    if (now === "pass") newlyProven.push(name);
    else if (before === "pass" && now === "fail") newlyBroken.push(name);
  }
  return { newlyProven, newlyBroken, since: prev.updated };
}

export function parseHistory(raw: unknown): History | undefined {
  const h = raw as History;
  if (!h || h.version !== 1 || typeof h.features !== "object" || !h.features) return undefined;
  const features: History["features"] = {};
  for (const [id, v] of Object.entries(h.features).slice(0, 2000)) {
    if (!/^(check:)?[a-z0-9][a-z0-9-]{0,62}$/.test(id) || !v || typeof v.last !== "string") continue;
    features[id] = {
      ...(typeof v.provenAt === "string" ? { provenAt: v.provenAt.slice(0, 40) } : {}),
      last: v.last.slice(0, 20),
      lastAt: String(v.lastAt ?? "").slice(0, 40),
    };
  }
  return { version: 1, updated: String(h.updated ?? "").slice(0, 40), features };
}

export type PlanChange =
  | { kind: "removed" | "moved_later" | "dropped" | "back_to_now" | "promise_changed" | "check_removed"; name: string; why?: string }
  | {
      kind: "check_changed";
      name: string;
      removed: number;
      changed: number;
      /** What changed checks looked for before, and now (up to 3). */
      details?: { before: string; after: string }[];
    }
  | { kind: "check_added"; name: string; promise?: string; expected: string[] };

type Snapshot = { map?: FeatureMap; checks: Record<string, any> };

/**
 * Changes a pull request makes to the plan and the checks, so nobody (human
 * or AI) can quietly rewrite what "done" means. Compared with the base branch.
 */
export function planChanges(
  base: Snapshot,
  head: Snapshot,
  changed: { name: string; status: "added" | "modified" | "removed" }[],
): PlanChange[] {
  const out: PlanChange[] = [];
  const headById = new Map((head.map?.features ?? []).map((f) => [f.id, f]));
  for (const b of base.map?.features ?? []) {
    if (!b.phase || b.phase === "dropped") continue;
    const h = headById.get(b.id);
    if (!h) out.push({ kind: "removed", name: b.name });
    else if (b.phase === "now" && h.phase === "later") out.push({ kind: "moved_later", name: h.name, why: h.why });
    else if (h.phase === "dropped") out.push({ kind: "dropped", name: h.name, why: h.why });
    else if (b.phase === "later" && h.phase === "now") out.push({ kind: "back_to_now", name: h.name });
    if (h && b.promise && h.promise !== b.promise) out.push({ kind: "promise_changed", name: h.name });
  }
  const nameFor = (check: string) =>
    head.map?.features.find((f) => f.check === check)?.name ??
    base.map?.features.find((f) => f.check === check)?.name ??
    check;
  const criteria = (plan: any) =>
    new Map<string, string>(
      (Array.isArray(plan?.criteria) ? plan.criteria : []).map((c: any) => [
        String(c?.id),
        JSON.stringify([c?.kind, c?.value, c?.expected, c?.match, c?.occurrence]),
      ]),
    );
  // In plain words: what a check looks for, so a weakened check is visible.
  const looksFor = (plan: any, id: string) => {
    const c = (Array.isArray(plan?.criteria) ? plan.criteria : []).find((x: any) => String(x?.id) === id);
    if (!c) return "";
    const what = `${c.kind ?? "text"} “${String(c.value ?? "").slice(0, 80)}”`;
    return c.occurrence === "none" ? `no ${what}` : c.match === "contains" ? `${what} (partial match)` : what;
  };
  for (const c of changed) {
    if (c.status === "removed") out.push({ kind: "check_removed", name: nameFor(c.name) });
    else if (c.status === "modified") {
      const before = criteria(base.checks[c.name]);
      const after = criteria(head.checks[c.name]);
      let removed = 0;
      let changedN = 0;
      const details: { before: string; after: string }[] = [];
      for (const [id, v] of before) {
        if (!after.has(id)) removed++;
        else if (after.get(id) !== v) {
          changedN++;
          const b = looksFor(base.checks[c.name], id);
          const a = looksFor(head.checks[c.name], id);
          if (b !== a && details.length < 3) details.push({ before: b, after: a });
        }
      }
      if (removed || changedN)
        out.push({
          kind: "check_changed",
          name: nameFor(c.name),
          removed,
          changed: changedN,
          ...(details.length ? { details } : {}),
        });
    } else {
      const f = head.map?.features.find((x) => x.check === c.name);
      const plan = head.checks[c.name];
      out.push({
        kind: "check_added",
        name: nameFor(c.name),
        promise: f?.promise,
        expected: (Array.isArray(plan?.criteria) ? plan.criteria : [])
          .map((x: any) => String(x?.expected ?? ""))
          .filter(Boolean)
          .slice(0, 6),
      });
    }
  }
  return out;
}
