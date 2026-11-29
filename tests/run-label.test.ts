import test from "node:test";
import assert from "node:assert/strict";
import { artifactName, commentMarker, runLabel, stepSummary } from "../server/action.ts";
import { brokenCommentBody, commentBody } from "../server/pr-comment.ts";

const report = {
  id: "r1",
  status: "complete",
  createdAt: "2026-11-29T11:40:00Z",
  mode: "preview",
  plan: {
    target: "https://staging.example.com",
    source: { sha: "d855cddfddc6997b6d8e2db2e3be9a960cb98b34", repository: "o/r", pr: 3 },
    criteria: [],
  },
  results: [],
  blockedRequests: 0,
  limitations: [],
} as any;

test("no label keeps the original names, so existing workflows don't change", () => {
  assert.equal(runLabel(""), "");
  assert.equal(artifactName("asbuilt-evidence", ""), "asbuilt-evidence");
  assert.equal(commentMarker(""), "<!-- asbuilt-verification -->");
  assert.match(commentBody(report), /^## AsBuilt verification$/m);
});

test("a label gives the step its own downloads, comment and heading", () => {
  assert.equal(runLabel("two-store"), "two-store");
  assert.equal(artifactName("asbuilt-evidence", "two-store"), "asbuilt-evidence-two-store");
  assert.equal(artifactName("asbuilt-status-report", "two-store"), "asbuilt-status-report-two-store");
  const marker = commentMarker("two-store");
  assert.notEqual(marker, commentMarker(""));
  // The default marker must not match a labeled comment's first line, or the
  // unlabeled step would overwrite it.
  assert.ok(!marker.startsWith(commentMarker("")));
  assert.match(commentBody(report, { marker, label: "two-store" }), /^## AsBuilt verification · two-store$/m);
  assert.match(brokenCommentBody(["a: broken"], { label: "two-store" }), /^## AsBuilt verification · two-store$/m);
});

test("labels are short, plain names that are safe in download names", () => {
  for (const bad of ["Two Store", "a/b", "x:y", "-lead", "a".repeat(41), "../x", "<b>"])
    assert.throws(() => runLabel(bad), /label/, bad);
});

test("the job summary uses the label from the workflow", () => {
  process.env.INPUT_LABEL = "buyer";
  try {
    const s = stepSummary(report, "https://github.com/o/r/actions/runs/1");
    assert.match(s, /^## AsBuilt verification · buyer$/m);
    assert.match(s, /\*\*asbuilt-evidence-buyer\*\* artifact/);
  } finally {
    delete process.env.INPUT_LABEL;
  }
});
