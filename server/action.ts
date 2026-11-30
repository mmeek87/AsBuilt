// AsBuilt as a GitHub Action: run one reviewed plan against a preview and
// report observed evidence. No AI runs here. The plan is written by a person
// or by their assistant (Claude, ChatGPT) and reviewed in the pull request;
// this step only observes, so results are reproducible and cost nothing.
import {
  appendFileSync,
  existsSync,
  cpSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Report } from "./schema.ts";
import {
  coverageLines,
  heading,
  planLines,
  setupLines,
  checklistLines,
  fixPrompt as fixPromptFor,
} from "./pr-comment.ts";
import {
  setupNeeds,
  runMinutes,
  MAX_CHECK_FILES,
  productionDeployment,
  productionNeed,
  siteCheck,
  deeperChecklist,
  setupLinks,
  type SetupNeed,
  type ChecklistItem,
} from "./preflight.ts";
import { helpLink, HELP_URL } from "./help.ts";
import { routeFor, scanRoutes, unmappedRoutes } from "./route-scan.ts";
import { REPORT_FILE, REPORT_PDF } from "./status-report.ts";
import {
  classifyPlan,
  currentStates,
  nextHistory,
  parseHistory,
  planChanges,
  sinceLast,
  type History,
  type PlanChange,
} from "./plan-status.ts";
import type { PlanView } from "./pr-comment.ts";
import {
  coverage,
  featureMapSchema,
  FEATURE_MAP_FILE,
  SETTINGS_FILE,
  settingsSchema,
  type Coverage,
  type FeatureMap,
  type Settings,
} from "./feature-map.ts";

const env = process.env;
const root = fileURLToPath(new URL("..", import.meta.url));
const input = (name: string, fallback = "") =>
  (env[`INPUT_${name.toUpperCase().replace(/-/g, "_")}`] ?? fallback).trim();

function output(name: string, value: string) {
  if (env.GITHUB_OUTPUT)
    appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`);
}
function summary(markdown: string) {
  if (env.GITHUB_STEP_SUMMARY)
    appendFileSync(env.GITHUB_STEP_SUMMARY, markdown + "\n");
  else console.log(markdown);
}
/**
 * An optional label for this AsBuilt step ("buyer", "two-store"), so several
 * steps in one workflow run keep separate downloads and PR comments instead
 * of overwriting each other. Empty means the original names.
 */
export function runLabel(value = input("label")) {
  const v = value.trim();
  if (!v) return "";
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(v))
    throw Error(
      `"label" must be up to 40 lowercase letters, numbers and dashes, like "two-store". Got: ${v.slice(0, 60)}`,
    );
  return v;
}
/** Download names for this step: asbuilt-evidence or asbuilt-evidence-<label>. */
export const artifactName = (base: string, l = runLabel()) =>
  l ? `${base}-${l}` : base;
/** One PR comment per label, so labeled steps don't replace each other's. */
export const commentMarker = (l = runLabel()) =>
  l ? `<!-- asbuilt-verification label=${l} -->` : "<!-- asbuilt-verification -->";

const annotate = (level: "error" | "warning" | "notice", text: string) =>
  console.log(`::${level}::${text.replace(/\r?\n/g, " ")}`);

/** The preview URL must come from the workflow (trusted), never from the plan file. */
export function previewOrigin(url: string) {
  if (url === "sample") return "sample";
  // Before there's an app to open: report on the plan only.
  if (url === "plan") return "plan";
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw Error(
      `"url" must be a full https:// preview address. Got: ${url || "(empty)"}`,
    );
  }
  if (parsed.protocol !== "https:")
    throw Error("The preview URL must use https://.");
  return parsed.origin;
}

/**
 * A plan may start on a specific page of the preview ("start": "/buyer/orders").
 * It must be a plain path, so it can only ever point inside the preview.
 */
export function startAt(url: string, start: unknown) {
  if (start === undefined) return url;
  // "track.html" or "orders/new": relative to the preview address, for
  // previews that live under a path (GitHub Pages, /pr-7/ and similar).
  if (
    typeof start === "string" &&
    /^[A-Za-z0-9_][^\s\\:?#]{0,300}$/.test(start) &&
    !start.split("/").includes("..") &&
    !/%2e/i.test(start)
  ) {
    const base = new URL(url);
    const resolved = new URL(start, base.href.endsWith("/") ? base.href : `${base.href}/`);
    if (resolved.origin !== base.origin) throw Error(`"start" must stay on the preview.`);
    return resolved.href;
  }
  if (typeof start !== "string" || !/^\/(?!\/)[^\s\\]{0,300}$/.test(start))
    throw Error(
      `"start" must be a page path on the preview, like "/buyer/orders" (or "track.html", relative to the preview address).`,
    );
  const base = new URL(url);
  const resolved = new URL(start, base.origin);
  if (resolved.origin !== base.origin)
    throw Error(`"start" must stay on the preview.`);
  return resolved.href;
}

/**
 * Turn the committed plan file into a runnable plan. Committing the file and
 * merging or approving the PR is the human review, so the Action supplies
 * `approved: true`. Wider permissions (clicks, page network traffic) must be
 * written in the file itself, where they show up in the PR diff.
 */
export function preparePlan(
  raw: any,
  url: string,
  source?: Record<string, unknown>,
) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw Error("The plan file must contain one JSON object.");
  const { approved: _ignored, target: _alsoIgnored, start, ...rest } = raw;
  return {
    ...rest,
    target: url === "sample" ? "sample" : startAt(url, start),
    approved: true,
    ...(source ? { source } : {}),
  };
}

async function github(path: string, init: RequestInit = {}) {
  const token = input("github-token");
  if (!token) throw Error("No GitHub token available.");
  const r = await fetch(
    `${env.GITHUB_API_URL || "https://api.github.com"}${path}`,
    {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
        ...(init.headers || {}),
      },
    },
  );
  if (!r.ok) {
    const { githubError } = await import("./github.ts");
    throw Error(githubError(r.status));
  }
  return r.status === 204 ? null : r.json();
}

/** Which commit and pull request this run belongs to, from the GitHub event. */
export async function eventSource() {
  const repository = env.GITHUB_REPOSITORY;
  if (
    !repository ||
    !env.GITHUB_EVENT_PATH ||
    !existsSync(env.GITHUB_EVENT_PATH)
  )
    return;
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"));
  let sha: string | undefined =
    event.pull_request?.head?.sha ?? event.deployment?.sha ?? env.GITHUB_SHA;
  let pr: number | undefined = event.pull_request?.number;
  if (!pr && sha && input("comment", "true") === "true") {
    try {
      const pulls = (await github(
        `/repos/${repository}/commits/${sha}/pulls`,
      )) as any[];
      pr = pulls.find((p) => p.state === "open")?.number;
    } catch (e) {
      annotate(
        "notice",
        `Couldn't find the pull request for ${sha}: ${(e as Error).message}`,
      );
    }
  }
  if (!sha || !/^[a-f0-9]{40}$/.test(sha)) return;
  return {
    url: `${env.GITHUB_SERVER_URL || "https://github.com"}/${repository}/${pr ? `pull/${pr}` : `commit/${sha}`}`,
    sha,
    repository,
    ...(pr ? { pr } : {}),
  };
}

function ensureWorkerImage() {
  if (
    spawnSync("docker", ["image", "inspect", "asbuilt-browser:local"], {
      stdio: "ignore",
    }).status === 0
  )
    return;
  console.log(
    "Building the isolated browser worker image (first interactive run only)…",
  );
  const built = spawnSync(
    "docker",
    ["build", "-f", "Dockerfile.browser", "-t", "asbuilt-browser:local", "."],
    { cwd: root, stdio: "inherit" },
  );
  if (built.status !== 0)
    throw Error(
      "Couldn't build the isolated browser worker. Interactive checks need Docker (available on ubuntu-latest runners).",
    );
}

const label = {
  pass: "✅ Pass",
  fail: "❌ Fail",
  not_verified: "⚪ Not verified",
} as const;

export function stepSummary(
  report: Report,
  evidenceUrl?: string,
  broken: string[] = [],
  cover?: Coverage,
  setup: SetupNeed[] = [],
  checklist: ChecklistItem[] = [],
  plan?: PlanView,
  site?: string,
) {
  const count = (s: string) =>
    report.results.filter((r) => r.status === s).length;
  const cell = (t: string) =>
    t.replace(/\|/g, "\\|").replace(/\s+/g, " ").slice(0, 300);
  return [
    heading(runLabel()),
    "",
    !report.results.length && plan
      ? "**Nothing was checked in a browser this time.** Your plan is below."
      : `**${count("pass")} passed · ${count("fail")} failed · ${count("not_verified")} not verified** on desktop and mobile. Run status: ${broken.length ? "some plans couldn't run" : report.status}.`,
    ...(broken.length
      ? [
          "",
          `**${broken.length} plan file${broken.length === 1 ? "" : "s"} couldn't run**, so ${broken.length === 1 ? "its" : "their"} features were not checked:`,
          ...broken.map((b) => `- ${cell(b)}`),
        ]
      : []),
    ...(setup.length ? ["", ...setupLines(setup)] : []),
    "",
    report.plan.target === "plan"
      ? `${site ?? "The plan only"}${report.plan.source ? ` · Commit ${report.plan.source.sha.slice(0, 7)}` : ""}`
      : `Target: ${site ? `${site} · ` : ""}${report.plan.target === "sample" ? "bundled sample" : report.plan.target}${report.plan.source ? ` · Commit ${report.plan.source.sha.slice(0, 7)}` : ""}`,
    "",
    ...(report.results.length ? ["| Result | Viewport | Expected | What AsBuilt saw |", "| --- | --- | --- | --- |"] : []),
    ...report.results.map(
      (r) =>
        `| ${label[r.status]} | ${r.viewport} | ${cell(r.criterion.expected)} | ${cell(r.observed)}${r.status === "not_verified" ? ` [What this means](${helpLink(r.observed)})` : ""} |`,
    ),
    "",
    ...(fixPromptFor(report)
      ? [
          "### Fix prompt for Claude or ChatGPT",
          "",
          "~~~text",
          fixPromptFor(report),
          "~~~",
          "",
        ]
      : []),
    ...(plan && planLines(plan).length ? [...planLines(plan).slice(1), ""] : []),
    ...(cover && coverageLines(cover).length ? [...coverageLines(cover).slice(1), ""] : []),
    ...(checklistLines(checklist).length
      ? [...checklistLines(checklist).slice(1), ""]
      : []),
    !report.results.length && plan
      ? ""
      : evidenceUrl
      ? `Desktop and mobile screenshots for each feature are in the **${artifactName("asbuilt-evidence")}** artifact (\`screenshots/<feature>/\`) on [this workflow run](${evidenceUrl}).`
      : "Screenshots are in the results folder under screenshots/<feature>/.",
    "",
    `_Not verified means AsBuilt couldn't collect enough evidence. It isn't a pass. A failure is an observed mismatch, not a diagnosed cause._ [Help and questions](${HELP_URL})`,
  ].join("\n");
}

export async function postComment(
  report: Report,
  evidenceUrl?: string,
  broken: string[] = [],
  cover?: Coverage,
  setup: SetupNeed[] = [],
  checklist: ChecklistItem[] = [],
  statusReport?: string,
  plan?: PlanView,
  site?: string,
) {
  const pr = report.plan.source?.pr;
  if (!pr || input("comment", "true") !== "true" || report.mode === "sample")
    return;
  const { commentBody } = await import("./pr-comment.ts");
  await upsertComment(
    Number(pr),
    commentBody(report, {
      evidenceUrl,
      marker: commentMarker(),
      label: runLabel() || undefined,
      broken,
      coverage: cover,
      setup,
      checklist,
      statusReport,
      plan,
      site,
    }),
  );
}

/** Where to find the status report, for the job summary and PR comment. */
export function statusReportLine(runUrl?: string, pdf = false) {
  const where = runUrl ? `[this workflow run](${runUrl})` : "this workflow run";
  return `**Status report:** a one-page summary of what works, with screenshots, is in the **${artifactName("asbuilt-status-report")}** download on ${where}${pdf ? " (as a web page and a PDF)" : ""}. It's private to people with access to this repository until you send it to someone.`;
}

/**
 * Writes status-report.html (and a PDF when Chromium is available) into the
 * results folder. Best effort: a problem here never changes the results.
 */
export async function writeStatusReport(args: {
  runs: { feature: string; report: Report }[];
  broken: string[];
  setup: SetupNeed[];
  map?: import("./feature-map.ts").FeatureMap;
  settings: Settings;
  results: string;
  runUrl?: string;
  unmappedPages: number;
  url?: string;
  plan?: PlanView;
  site?: string;
  deferred?: Set<string>;
}) {
  try {
    const { statusModel, renderStatusReport, embeddedFonts, readLogo } =
      await import("./status-report.ts");
    const { previewsAndPdf } = await import("./report-images.ts");
    const model = statusModel({
      runs: args.runs,
      broken: args.broken,
      skipped: args.setup.map((n) => `${n.feature}: ${n.problem}`),
      map: args.map,
      settings: args.settings,
      results: args.results,
      runUrl: args.runUrl,
      serverUrl: env.GITHUB_SERVER_URL,
      repository: env.GITHUB_REPOSITORY,
      unmappedPages: args.unmappedPages,
      url: args.url,
      plan: args.plan,
      site: args.site,
      deferred: args.deferred,
    });
    const logo = readLogo(
      args.settings.report?.logo,
      env.GITHUB_WORKSPACE || process.cwd(),
    );
    if (logo.problem) annotate("warning", `Status report: ${logo.problem}`);
    const fonts = embeddedFonts(join(root, "site", "assets"));
    const made = await previewsAndPdf(
      model.features.flatMap((f) => (f.shot ? [f.shot] : [])),
      (images, print) =>
        renderStatusReport(model, { images, logo: logo.dataUri, fonts, print }),
      join(args.results, REPORT_PDF),
    );
    writeFileSync(join(args.results, REPORT_FILE), made.html);
    return { pdf: made.pdf };
  } catch (e) {
    annotate(
      "warning",
      `The status report couldn't be made: ${(e as Error).message} Your results are unaffected.`,
    );
    return undefined;
  }
}

/** Tells the PR why nothing ran (only check-file or setup problems). */
export async function postBrokenComment(
  source: { pr?: unknown; sha?: unknown } | undefined,
  broken: string[],
  runUrl?: string,
  setup: SetupNeed[] = [],
  checklist: ChecklistItem[] = [],
) {
  if (!source?.pr || input("comment", "true") !== "true") return;
  const { brokenCommentBody } = await import("./pr-comment.ts");
  await upsertComment(
    Number(source.pr),
    brokenCommentBody(broken, {
      sha: typeof source.sha === "string" ? source.sha : undefined,
      runUrl,
      marker: commentMarker(),
      label: runLabel() || undefined,
      setup,
      checklist,
    }),
  );
}

async function upsertComment(pr: number, body: string) {
  const marker = commentMarker();
  const repo = env.GITHUB_REPOSITORY;
  try {
    // One comment per PR, updated on each run, so reruns don't add noise.
    const comments = (await github(
      `/repos/${repo}/issues/${pr}/comments?per_page=100`,
    )) as any[];
    const mine = comments.find(
      (c) =>
        typeof c.body === "string" && c.body.split("\n", 1)[0] === marker,
    );
    if (mine)
      await github(`/repos/${repo}/issues/comments/${mine.id}`, {
        method: "PATCH",
        body: JSON.stringify({ body }),
      });
    else
      await github(`/repos/${repo}/issues/${pr}/comments`, {
        method: "POST",
        body: JSON.stringify({ body }),
      });
  } catch (e) {
    annotate(
      "warning",
      `Results are in the job summary, but the PR comment couldn't be posted: ${(e as Error).message} Give the workflow "pull-requests: write" permission. Pull requests from forks can't receive comments.`,
    );
  }
}

/** One plan file, or every *.json in a folder (one file per feature). */
export function listPlans(path: string) {
  if (!existsSync(path)) return [];
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path)
    .filter(
      (f) =>
        f.endsWith(".json") && f !== FEATURE_MAP_FILE && f !== SETTINGS_FILE,
    )
    .sort()
    .map((f) => join(path, f));
}
const featureName = (file: string) => basename(file).replace(/\.json$/, "");

/** Merge per-feature runs into one report so every view shows one picture. */
export function combine(runs: { feature: string; report: Report }[]): Report {
  if (runs.length === 1) return runs[0].report;
  const first = runs[0].report;
  const unfinished = runs.find((r) => r.report.status !== "complete");
  return {
    ...first,
    status: unfinished ? unfinished.report.status : "complete",
    error:
      runs
        .filter((r) => r.report.error)
        .map((r) => `${r.feature}: ${r.report.error}`)
        .join(" ") || undefined,
    plan: { ...first.plan, intent: runs.map((r) => r.feature).join(", ") },
    results: runs.flatMap(({ feature, report }) =>
      report.results.map((x) => ({
        ...x,
        criterion: {
          ...x.criterion,
          id: `${feature}/${x.criterion.id}`,
          expected: `${feature}: ${x.criterion.expected}`,
        },
      })),
    ),
    blockedRequests: runs.reduce((n, r) => n + r.report.blockedRequests, 0),
    limitations: [...new Set(runs.flatMap((r) => r.report.limitations))],
  };
}

/**
 * Reads .asbuilt/features.json when the plan input is a folder. A map that
 * can't be read is reported as a warning; it never blocks the checks.
 */
export function readSettings(folder: string): Settings {
  const file = join(folder, SETTINGS_FILE);
  if (!existsSync(file) || !statSync(folder).isDirectory()) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw Error(`${SETTINGS_FILE} isn't valid JSON.`);
  }
  const parsed = settingsSchema.safeParse(raw);
  if (!parsed.success)
    throw Error(
      `${SETTINGS_FILE} doesn't match the expected format: ${parsed.error.issues[0]?.message ?? "unknown problem"}`,
    );
  return parsed.data;
}

/**
 * A standing approval in settings.json covers every cart, checkout and order
 * step in checks that target the test environment, so the user isn't asked
 * per step. It never covers production checks, and the workflow switch and
 * the on-page test-site marker still apply.
 */
export function applySettings(plan: any, settings: Settings) {
  const site = settings.testSite;
  // A standing approval only means something where the workflow allows test
  // actions; elsewhere it must not turn ordinary checks into test-action ones.
  if (
    !site ||
    process.env.ASBUILT_ALLOW_TEST_ACTIONS !== "true" ||
    plan.environment !== "test" ||
    plan.execution !== "interactive" ||
    plan.network !== "browser" ||
    !plan.networkApproved ||
    !plan.actionsApproved
  )
    return plan;
  return {
    ...plan,
    testActions: {
      siteMarker: plan.testActions?.siteMarker ?? site.siteMarker,
      approved: "all",
    },
  };
}

export function readFeatureMap(folder: string) {
  const file = join(folder, FEATURE_MAP_FILE);
  if (!existsSync(file) || !statSync(folder).isDirectory()) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return { error: `${FEATURE_MAP_FILE} isn't valid JSON.` };
  }
  const parsed = featureMapSchema.safeParse(raw);
  if (!parsed.success)
    return {
      error: `${FEATURE_MAP_FILE} doesn't match the expected format: ${parsed.error.issues[0]?.message ?? "unknown problem"}`,
    };
  return { map: parsed.data };
}

/**
 * Pages in the checked-out code that the feature map doesn't mention, with
 * pages added by this pull request first. Reads file names only; never runs
 * the repository's code. Best effort: problems here never affect results.
 */
export async function stalePages(
  map: { features: { where?: string }[]; notFeatures?: string[] },
  pr?: number,
) {
  try {
    const root = env.GITHUB_WORKSPACE || process.cwd();
    const unmapped = unmappedRoutes(
      scanRoutes(root),
      map.features.flatMap((f) => (f.where ? [f.where] : [])),
      map.notFeatures,
    );
    if (!unmapped.length) return [];
    const added = new Set<string>();
    if (pr && env.GITHUB_REPOSITORY)
      try {
        const files = (await github(
          `/repos/${env.GITHUB_REPOSITORY}/pulls/${pr}/files?per_page=100`,
        )) as { filename: string; status: string }[];
        for (const f of files)
          if (f.status === "added") {
            const route = routeFor(f.filename);
            if (route) added.add(route);
          }
      } catch {}
    return [
      ...unmapped.filter((p) => added.has(p)).map((path) => ({ path, added: true })),
      ...unmapped.filter((p) => !added.has(p)).map((path) => ({ path })),
    ];
  } catch {
    return [];
  }
}

/**
 * The history the "Load AsBuilt history" step downloaded from the latest run
 * on the main code, if any. Without it, "worked before" can't be used as
 * evidence, and the run says why.
 */
export function loadHistory(dir = env.ASBUILT_HISTORY_DIR): {
  history?: History;
  note?: string;
} {
  if (!dir) return {};
  if (existsSync(join(dir, "no-access")))
    return {
      note: "AsBuilt couldn't read earlier runs, so “worked before” wasn't used as evidence. Add `actions: read` to this workflow's permissions to turn it on.",
    };
  const file = join(dir, "history.json");
  if (!existsSync(file)) return {};
  try {
    return { history: parseHistory(JSON.parse(readFileSync(file, "utf8"))) };
  } catch {
    return {};
  }
}

/** Whether this commit is on the repository's main branch (not a PR branch). */
async function onDefaultBranch(sha?: string) {
  if (!sha || !env.GITHUB_REPOSITORY) return false;
  try {
    const repo = (await github(`/repos/${env.GITHUB_REPOSITORY}`)) as any;
    const cmp = (await github(
      `/repos/${env.GITHUB_REPOSITORY}/compare/${encodeURIComponent(repo.default_branch)}...${sha}`,
    )) as any;
    return cmp.status === "identical" || cmp.status === "behind";
  } catch {
    return false;
  }
}

/** Which site was checked, in plain words, so staging is never mistaken for live. */
export function siteLabel(
  explicit: string,
  production: string | undefined,
  event: any,
  raws: any[],
  settings: Settings,
) {
  const v = explicit.trim().toLowerCase();
  if (v === "test") return "Test site";
  if (v === "live") return "Live site";
  if (v === "preview") return "Preview";
  if (production) return "Live site";
  const name = String(event?.deployment_status?.environment ?? event?.deployment?.environment ?? "");
  if (/preview/i.test(name)) return "Preview";
  if (raws.some((r) => r?.environment === "test") || settings.testSite) return "Test site";
  return undefined;
}

const decode = (content: string) => Buffer.from(content, "base64").toString("utf8");

/**
 * What a pull request changes in the plan and the checks, compared with the
 * base branch. Best effort: if GitHub can't be asked, nothing is listed.
 */
export async function prPlanChanges(
  pr: number,
  folder: string,
  headMap: FeatureMap | undefined,
  baseSha?: string,
): Promise<PlanChange[]> {
  const repo = env.GITHUB_REPOSITORY;
  if (!repo) return [];
  try {
    const rel = relative(env.GITHUB_WORKSPACE || process.cwd(), folder)
      .split(sep)
      .join("/")
      .replace(/^\.\//, "");
    const files = (await github(`/repos/${repo}/pulls/${pr}/files?per_page=100`)) as {
      filename: string;
      status: string;
      previous_filename?: string;
    }[];
    const isCheck = (f: string) =>
      dirname(f) === rel &&
      f.endsWith(".json") &&
      ![FEATURE_MAP_FILE, SETTINGS_FILE].includes(basename(f));
    const changed: { name: string; status: "added" | "modified" | "removed" }[] = [];
    let mapTouched = false;
    for (const f of files) {
      if (f.filename === `${rel}/${FEATURE_MAP_FILE}`) mapTouched = true;
      if (f.status === "renamed" && f.previous_filename && isCheck(f.previous_filename))
        changed.push({ name: featureName(f.previous_filename), status: "removed" });
      if (!isCheck(f.filename)) continue;
      const status =
        f.status === "removed" ? "removed" : f.status === "added" || f.status === "renamed" ? "added" : "modified";
      changed.push({ name: featureName(f.filename), status });
    }
    if (!changed.length && !mapTouched) return [];
    const base =
      baseSha ?? ((await github(`/repos/${repo}/pulls/${pr}`)) as any).base.sha;
    const fetchJson = async (path: string) => {
      try {
        const r = (await github(
          `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${base}`,
        )) as any;
        return JSON.parse(decode(r.content));
      } catch {
        return undefined;
      }
    };
    const baseMapRaw = await fetchJson(`${rel}/${FEATURE_MAP_FILE}`);
    const baseMap = featureMapSchema.safeParse(baseMapRaw);
    const baseChecks: Record<string, any> = {};
    const headChecks: Record<string, any> = {};
    for (const c of changed) {
      if (c.status !== "added") baseChecks[c.name] = await fetchJson(`${rel}/${c.name}.json`);
      if (c.status !== "removed")
        try {
          headChecks[c.name] = JSON.parse(readFileSync(join(folder, `${c.name}.json`), "utf8"));
        } catch {}
    }
    return planChanges(
      { map: baseMap.success ? baseMap.data : undefined, checks: baseChecks },
      { map: headMap, checks: headChecks },
      changed,
    );
  } catch {
    return [];
  }
}

/** The plan, what changed since the main code's last run, and plan edits in this PR. */
async function planView(a: {
  map?: FeatureMap;
  runs: { feature: string; report: Report }[];
  items: import("./plan-status.ts").PlanItem[];
  history?: History;
  historyNote?: string;
  source?: { pr?: number | string; sha?: string };
  folder: string;
  event?: any;
}): Promise<PlanView | undefined> {
  const states = currentStates(a.map, a.runs, a.items);
  const names = new Map((a.map?.features ?? []).map((f) => [f.id, f.name]));
  const since = sinceLast(a.history, states, names);
  const pr = a.source?.pr ? Number(a.source.pr) : undefined;
  const changes = pr
    ? await prPlanChanges(pr, a.folder, a.map, a.event?.pull_request?.base?.sha)
    : [];
  if (!a.items.length && !changes.length && !since.newlyProven.length && !since.newlyBroken.length)
    return undefined;
  return {
    items: a.items,
    changes,
    since,
    historyNote: a.items.length ? a.historyNote : undefined,
  };
}

/**
 * On the main code only (never a pull request branch), remember which
 * features worked, so a later failure counts as broken, not "not built yet".
 * The next step saves it with the run.
 */
async function saveHistory(
  map: FeatureMap | undefined,
  runs: { feature: string; report: Report }[],
  items: import("./plan-status.ts").PlanItem[],
  prev: History | undefined,
  source?: { pr?: number | string; sha?: string },
) {
  try {
    if (!runs.length || source?.pr || !(await onDefaultBranch(source?.sha))) return;
    const states = currentStates(map, runs, items);
    const h = nextHistory(prev, states, new Date().toISOString(), source?.sha);
    const dir = join(env.RUNNER_TEMP || ".", artifactName("asbuilt-history-out"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "history.json"), JSON.stringify(h, null, 2));
    output("history-dir", dir);
  } catch {}
}

/**
 * Before there's anything to open in a browser (or before any checks are
 * written): report on the plan alone, so the habit starts on day one.
 */
async function planOnly(map: FeatureMap, folder: string, url: string, results: string) {
  const source = await eventSource();
  const settings = readSettings(folder);
  let routes: string[] = [];
  try {
    routes = scanRoutes(env.GITHUB_WORKSPACE || process.cwd());
  } catch {}
  const { history, note } = loadHistory();
  const { items } = classifyPlan(map, [], { routes, history });
  const event =
    env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
      : undefined;
  const plan = await planView({ map, runs: [], items, history, historyNote: note, source, folder, event });
  const now = new Date().toISOString();
  const report = {
    id: `plan-${Date.now()}`,
    status: "complete",
    createdAt: now,
    finishedAt: now,
    mode: "preview",
    plan: {
      intent: "The plan only",
      target: url === "plan" || !url ? "plan" : url,
      criteria: [],
      ...(source ? { source } : {}),
    },
    results: [],
    blockedRequests: 0,
    limitations: [],
  } as unknown as Report;
  writeFileSync(join(results, "report.json"), JSON.stringify(report, null, 2));
  const runUrl = env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined;
  const site = "The plan only (no checks ran in a browser)";
  const made =
    input("status-report", "true") === "true"
      ? await writeStatusReport({
          runs: [],
          broken: [],
          setup: [],
          map,
          settings,
          results,
          runUrl,
          unmappedPages: 0,
          url: url === "plan" ? "" : url,
          plan,
          site,
          deferred: new Set(),
        })
      : undefined;
  output("status-report", made ? join(results, REPORT_FILE) : "");
  summary(
    stepSummary(report, runUrl, [], undefined, [], [], plan, site) +
      (made ? `\n\n${statusReportLine(runUrl, made.pdf)}` : ""),
  );
  await postComment(report, runUrl, [], undefined, [], [], made ? statusReportLine(runUrl, made.pdf) : undefined, plan, site);
  output("status", "plan-only");
  output("passed", "0");
  output("failed", "0");
  output("not-verified", "0");
  output("mismatch", "false");
}

async function main() {
  const url = input("url");
  // Checked first: the upload steps use this name even if the run fails.
  output("artifact-suffix", runLabel() ? `-${runLabel()}` : "");
  const origin = previewOrigin(url);
  const results = resolve(
    input("results-dir") ||
      join(env.RUNNER_TEMP || ".", artifactName("asbuilt-results")),
  );
  mkdirSync(results, { recursive: true, mode: 0o700 });
  // Configure before the runner loads: it reads these at import time.
  // Internal run files go in a hidden folder the artifact upload skips.
  const work = join(results, ".work");
  env.ASBUILT_DATA_DIR = work;
  if (origin !== "sample") env.ASBUILT_PREVIEW_ORIGINS = origin;
  output("results-dir", results);

  const planInput = input("plan", ".asbuilt");
  const files = listPlans(resolve(planInput));
  const early = readFeatureMap(resolve(planInput));
  const hasPlan = !!early?.map?.features.some((f) => f.phase);
  if (hasPlan && (origin === "plan" || !files.length)) {
    await planOnly(early!.map!, resolve(planInput), url, results);
    return;
  }
  if (origin === "plan")
    throw Error(
      `"url: plan" reports on planned features, but the feature map has none. Give features a "phase" ("now" or "later"), or point "url" at your preview.`,
    );
  if (!files.length && existsSync(join(resolve(planInput), FEATURE_MAP_FILE)))
    throw Error(
      `Your feature map is in place, but there are no check files yet. Ask your assistant: "Draft AsBuilt checks for the features that matter most," review them, and commit them as .asbuilt/<feature>.json.`,
    );
  if (!files.length)
    throw Error(
      `No plan found at ${planInput}. Ask Claude or ChatGPT (with the AsBuilt skill) to draft one, review it, and commit it as .asbuilt/<feature>.json.`,
    );
  if (files.length > MAX_CHECK_FILES)
    throw Error(
      `Found ${files.length} check files; the limit is ${MAX_CHECK_FILES} per run. Combine related checks into one file.`,
    );

  const source = origin === "sample" ? undefined : await eventSource();
  const settings = readSettings(resolve(planInput));
  const event =
    env.GITHUB_EVENT_PATH && existsSync(env.GITHUB_EVENT_PATH)
      ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8"))
      : undefined;
  const production = productionDeployment(event);
  const links = setupLinks(env);
  // Read every file once up front so pre-flight can look at all of them.
  const parsed = files.map((file) => {
    try {
      return { file, raw: JSON.parse(readFileSync(file, "utf8")) as any };
    } catch {
      return { file, raw: undefined };
    }
  });
  const markers = parsed.flatMap(({ raw }) =>
    raw?.testActions?.siteMarker
      ? [String(raw.testActions.siteMarker)]
      : raw &&
          settings.testSite &&
          env.ASBUILT_ALLOW_TEST_ACTIONS === "true" &&
          raw.environment === "test"
        ? [settings.testSite.siteMarker]
        : [],
  );
  const siteState =
    origin === "sample"
      ? { markerMissing: [] as string[] }
      : await siteCheck(
          url,
          markers,
          env,
          async (u) => {
            const { pinnedGet } = await import("./safety.ts");
            return pinnedGet(u);
          },
          links,
        );
  const checklist = deeperChecklist({
    env,
    raws: parsed.map((p) => p.raw),
    settingsMarker: settings.testSite?.siteMarker,
    markerMissing: siteState.markerMissing,
    production,
    links,
  });
  for (const m of siteState.markerMissing)
    annotate(
      "warning",
      `The test-site marker "${m}" isn't in the page's HTML. If your site adds it with JavaScript that's fine; otherwise AsBuilt will stop before every cart or checkout step.`,
    );
  const { startVerification } = await import("./runner.ts");
  const { getReport } = await import("./store.ts");
  const deadline =
    Date.now() +
    runMinutes(input("timeout-minutes", ""), files.length) * 60_000;
  const runs: { feature: string; report: Report }[] = [];
  const broken: string[] = [];
  const setup: SetupNeed[] = [];
  for (const file of files) {
    const feature = featureName(file);
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        throw Error("isn't valid JSON.");
      }
      const needs = siteState.protected
        ? [{ ...siteState.protected, feature }]
        : setupNeeds(feature, raw, env, links);
      const plan0 = applySettings(raw, settings) as any;
      if (production && plan0?.testActions && !needs.length)
        needs.push(productionNeed(feature, production));
      if (needs.length) {
        setup.push(...needs);
        for (const n of needs)
          annotate("warning", `${feature} needs setup: ${n.problem}`);
        continue;
      }
      const plan = applySettings(preparePlan(raw, url, source), settings);
      if ((plan as any).execution === "interactive" && origin !== "sample") {
        env.ASBUILT_INTERACTIVE_PREVIEWS = "true";
        ensureWorkerImage();
      }
      const started = startVerification(plan);
      let report = getReport(started.id);
      while (["queued", "running"].includes(report.status)) {
        if (Date.now() > deadline)
          throw Error("timed out. Nothing was marked as passed.");
        await new Promise((r) => setTimeout(r, 1000));
        report = getReport(started.id);
      }
      // Readable evidence: screenshots/<feature>/desktop.png, mobile.png …
      if (existsSync(join(work, report.id)))
        cpSync(join(work, report.id), join(results, "screenshots", feature), {
          recursive: true,
        });
      writeFileSync(
        join(results, `report-${feature}.json`),
        JSON.stringify(report, null, 2),
      );
      runs.push({ feature, report });
    } catch (e) {
      const why = (e as Error).message;
      broken.push(`${feature}: ${why}`);
      annotate(
        "error",
        `Plan ${basename(file)} ${why.startsWith("isn't") || why.startsWith("timed") ? why : `couldn't run: ${why}`}`,
      );
    }
  }
  const runUrl = env.GITHUB_RUN_ID
    ? `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
    : undefined;
  if (!runs.length) {
    const { brokenCommentBody } = await import("./pr-comment.ts");
    summary(brokenCommentBody(broken, { runUrl, setup, checklist }));
    await postBrokenComment(source as any, broken, runUrl, setup, checklist);
    // Only setup steps missing: say what to do, but don't fail the run.
    if (!broken.length) {
      output("status", "needs-setup");
      return;
    }
    throw Error(`No plan could run. ${broken.join(" ")}`);
  }
  const mapRead = readFeatureMap(resolve(planInput));
  if (mapRead?.error)
    annotate("warning", `Feature map skipped: ${mapRead.error}`);
  const workspace = env.GITHUB_WORKSPACE || process.cwd();
  let routes: string[] = [];
  try {
    routes = scanRoutes(workspace);
  } catch {}
  const { history, note: historyNote } = loadHistory();
  const { items: planItems, deferred } = classifyPlan(mapRead?.map, runs, {
    routes,
    history,
  });
  // Failing checks of features that aren't built yet are a gap in the plan,
  // not a failure; they're kept out of the failure count (never passed).
  const checkedRuns = runs.filter((r) => !deferred.has(r.feature));
  const report = checkedRuns.length
    ? combine(checkedRuns)
    : { ...combine(runs), status: "complete" as const, error: undefined, results: [] };
  // Show the address the workflow checked, not the first check's start page.
  if (origin !== "sample" && url) report.plan = { ...report.plan, target: url };
  writeFileSync(join(results, "report.json"), JSON.stringify(report, null, 2));
  const plan = await planView({
    map: mapRead?.map,
    runs,
    items: planItems,
    history,
    historyNote,
    source,
    folder: resolve(planInput),
    event,
  });
  const site = siteLabel(
    input("site"),
    production,
    event,
    parsed.map((p) => p.raw),
    settings,
  );
  const sha = typeof source?.sha === "string" ? source.sha : undefined;
  const mapUrl =
    sha && env.GITHUB_REPOSITORY && /^[a-f0-9]{40}$/.test(sha)
      ? `${env.GITHUB_SERVER_URL || "https://github.com"}/${env.GITHUB_REPOSITORY}/blob/${sha}/${planInput.replace(/^\.\//, "").replace(/\/$/, "")}/${FEATURE_MAP_FILE}`
      : undefined;
  const cover = mapRead?.map
    ? coverage(mapRead.map, new Set(runs.map((r) => r.feature)), mapUrl)
    : undefined;
  if (cover && mapRead?.map)
    cover.unmapped = await stalePages(
      mapRead.map,
      typeof source?.pr === "number" || typeof source?.pr === "string"
        ? Number(source.pr)
        : undefined,
    );
  const made =
    input("status-report", "true") === "true" && report.mode !== "sample"
      ? await writeStatusReport({
          runs,
          broken,
          setup,
          map: mapRead?.map,
          settings,
          results,
          runUrl,
          unmappedPages: cover?.unmapped?.length ?? 0,
          url,
          plan,
          site,
          deferred,
        })
      : undefined;
  output("status-report", made ? join(results, REPORT_FILE) : "");
  summary(
    stepSummary(report, runUrl, broken, cover, setup, checklist, plan, site) +
      (made ? `\n\n${statusReportLine(runUrl, made.pdf)}` : ""),
  );
  await postComment(report, runUrl, broken, cover, setup, checklist, made ? statusReportLine(runUrl, made.pdf) : undefined, plan, site);
  await saveHistory(mapRead?.map, runs, planItems, history, source);

  const count = (s: string) =>
    report.results.filter((r) => r.status === s).length;
  output("status", broken.length ? "failed" : report.status);
  output("passed", String(count("pass")));
  output("failed", String(count("fail")));
  output("not-verified", String(count("not_verified")));
  output("mismatch", String(count("fail") > 0));
  for (const r of report.results.filter((x) => x.status === "fail"))
    annotate(
      "error",
      `${r.viewport}: expected "${r.criterion.expected}". AsBuilt saw: ${r.observed.slice(0, 200)}`,
    );
  if (count("not_verified"))
    annotate(
      "warning",
      `${count("not_verified")} check(s) could not be verified. See the job summary for why.`,
    );
  if (broken.length)
    throw Error(
      `${broken.length} plan file(s) couldn't run: ${broken.join(" ")}`,
    );
  if (report.status !== "complete")
    throw Error(
      `The run ended "${report.status}"${report.error ? `: ${report.error}` : ""}. Nothing was marked as passed.`,
    );
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch((e) => {
    annotate("error", (e as Error).message);
    process.exitCode = 1;
  });
