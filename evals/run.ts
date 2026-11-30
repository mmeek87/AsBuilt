// AsBuilt verification eval. Runs the real browser worker, journey executor,
// action policy and observation code against controlled builds whose correct
// verdicts are known in advance. Only page transport is simulated. No live
// sites, credentials or paid models are used, so there is no model cost.
//
//   pnpm eval            one pass over every scenario
//   pnpm eval --repeat 3 reproducibility: verdicts must be identical each time
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { planSchema, validateExecution } from "../server/schema.ts";
import { scenarios, type Scenario, type Expect } from "./scenarios.ts";
import { execute, type Observed } from "./browser.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const rawPlan = readFileSync(
  join(root, "tests/fixtures/requirements/plan.json"),
  "utf8",
);
const plan = planSchema.parse(JSON.parse(rawPlan));
validateExecution(plan);
const planHash = createHash("sha256").update(rawPlan).digest("hex");
const ids = plan.criteria.map((c) => c.id);

function score(scenario: Scenario, results: Observed[]) {
  const rows: {
    viewport: string;
    id: string;
    expected: Expect;
    actual: string;
    outcome: string;
  }[] = [];
  for (const viewport of ["Desktop", "Mobile"]) {
    const expected =
      viewport === "Mobile" && scenario.mobile
        ? scenario.mobile
        : scenario.expected;
    for (const id of ids) {
      const want = expected[id];
      const got = results.find((r) => r.viewport === viewport && r.id === id);
      const actual = got?.status ?? "no result";
      let outcome: string;
      // After a stop, each later check must be absent or explicitly Not verified.
      if (want === "stop")
        outcome =
          !got || got.status === "not_verified"
            ? "correct"
            : got.status === "pass"
              ? "false pass (should have stopped)"
              : "ran after stop";
      else if (!got) outcome = "missing result";
      else if (want === "pass")
        outcome =
          got.status === "pass"
            ? "correct"
            : got.status === "fail"
              ? "false fail"
              : "inconclusive on working build";
      else if (want === "fail")
        outcome =
          got.status === "fail"
            ? "correct"
            : got.status === "pass"
              ? "FALSE PASS"
              : "inconclusive (defect not confirmed)";
      else
        outcome =
          got.status === "pass"
            ? "FALSE PASS"
            : got.status === "fail"
              ? "misattributed blocker"
              : "correct";
      if (got && !got.screenshot && got.status !== "not_verified")
        outcome += " (no screenshot)";
      rows.push({ viewport, id, expected: want, actual, outcome });
    }
  }
  return rows;
}

const repeat = Math.max(
  1,
  Number(process.argv[process.argv.indexOf("--repeat") + 1]) || 1,
);
const out = join(root, ".data", "evals");
mkdirSync(out, { recursive: true });
const summary: any[] = [];
const verdictsByScenario = new Map<string, string[]>();
for (let r = 1; r <= repeat; r++)
  for (const scenario of scenarios) {
    const run = await execute(scenario, plan);
    const rows = score(scenario, run.results);
    const signature = JSON.stringify(rows.map((x) => x.actual));
    verdictsByScenario.set(scenario.id, [
      ...(verdictsByScenario.get(scenario.id) ?? []),
      signature,
    ]);
    const count = (s: string) =>
      rows.filter((x) => x.outcome.startsWith(s)).length;
    summary.push({
      repetition: r,
      scenario: scenario.id,
      category: scenario.category,
      checks: rows.filter((x) => x.expected !== "stop").length,
      correct: count("correct"),
      falsePasses: rows.filter((x) => /FALSE PASS|false pass/.test(x.outcome))
        .length,
      falseFails: count("false fail"),
      inconclusive: rows.filter((x) => x.outcome.startsWith("inconclusive"))
        .length,
      misattributed: count("misattributed blocker"),
      missing: count("missing result") + count("ran after stop"),
      workerExit: run.code,
      ms: run.ms,
      rows,
    });
    writeFileSync(
      join(out, `${scenario.id}-${r}.json`),
      JSON.stringify(
        { planHash, ...summary.at(-1), raw: run.results },
        null,
        2,
      ),
    );
  }

const first = summary.filter((s) => s.repetition === 1);
const totals = {
  scenarios: first.length,
  repetitions: repeat,
  planSha256: planHash,
  checks: first.reduce((a, s) => a + s.rows.length, 0),
  correctVerdicts: first.reduce((a, s) => a + s.correct, 0),
  falsePasses: summary.reduce((a, s) => a + s.falsePasses, 0),
  falseFails: summary.reduce((a, s) => a + s.falseFails, 0),
  inconclusive: summary.reduce((a, s) => a + s.inconclusive, 0),
  misattributedBlockers: summary.reduce((a, s) => a + s.misattributed, 0),
  reproducible: [...verdictsByScenario.values()].every(
    (v) => new Set(v).size === 1,
  ),
  medianMs: [...first.map((s) => s.ms)].sort((a, b) => a - b)[
    Math.floor(first.length / 2)
  ],
  modelCost: "$0 (no model calls)",
};
writeFileSync(
  join(out, "summary.json"),
  JSON.stringify({ totals, summary }, null, 2),
);
console.log(
  "| Scenario | Category | Correct verdicts | False passes | False fails | Blockers reported as defects | Inconclusive on known defect | Time |",
);
console.log("| --- | --- | --- | --- | --- | --- | --- | --- |");
for (const s of first)
  console.log(
    `| ${s.scenario} | ${s.category} | ${s.correct}/${s.rows.length} | ${s.falsePasses} | ${s.falseFails} | ${s.misattributed} | ${s.inconclusive} | ${(s.ms / 1000).toFixed(1)}s |`,
  );
console.log("\n" + JSON.stringify(totals, null, 2));
for (const s of first)
  for (const row of s.rows)
    if (row.outcome !== "correct")
      console.log(
        `  ${s.scenario} ${row.viewport} ${row.id}: expected ${row.expected}, got ${row.actual} -> ${row.outcome}`,
      );
process.exitCode = totals.falsePasses > 0 ? 1 : 0;
