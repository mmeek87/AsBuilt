// The status report: one page a builder can send a founder, client or
// investor, built only from what AsBuilt observed in this run. Nothing on it
// is self-reported. It is written into the results folder and saved with the
// workflow run, so it stays private until the builder chooses to send it.
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Report, Result } from "./schema.ts";
import type { FeatureMap, Settings } from "./feature-map.ts";
import { HELP_URL } from "./help.ts";

export const REPORT_FILE = "status-report.html";
export const REPORT_PDF = "status-report.pdf";
const SITE = "https://mmeek87.github.io/AsBuilt/";

export type Status = "pass" | "fail" | "not_verified";
export type FeatureRow = {
  name: string;
  who?: string;
  where?: string;
  status: Status;
  /** One line per check, with its desktop and mobile results. */
  checks: {
    expected: string;
    results: { viewport: string; status: Status; observed: string }[];
  }[];
  note?: string;
  /** Screenshot file on disk, if one was captured. */
  shot?: string;
  shotViewport?: string;
};
export type StatusModel = {
  product: string;
  checkedAt: string;
  target: string;
  commit?: string;
  commitUrl?: string;
  runUrl?: string;
  features: FeatureRow[];
  /** In the feature map, but no check file yet (with the map's reason). */
  noCheck: { name: string; why?: string }[];
  /** Has a check file, but it didn't run this time (setup, broken file). */
  notRun: { name: string; why: string }[];
  /** Left out on purpose with settings.json report.exclude. */
  leftOut: number;
  /** Pages in the code the feature map doesn't mention. */
  unmappedPages: number;
  /** Which site was checked, in plain words ("Test site", "Live site"). */
  site?: string;
  /** Planned for now, with no sign it exists yet. A gap, never a pass. */
  notBuilt?: { name: string; promise?: string }[];
  later?: { name: string; promise?: string }[];
  dropped?: { name: string; why?: string }[];
  /** Features planned for now, and how many are proven. */
  planNow?: { total: number; proven: number };
  since?: { newlyProven: string[]; newlyBroken: string[] };
};

const order: Record<Status, number> = { fail: 0, not_verified: 1, pass: 2 };
const worst = (s: Status[]): Status =>
  s.length ? s.reduce((a, b) => (order[b] < order[a] ? b : a)) : "not_verified";

const humanize = (id: string) =>
  id.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Strip the "feature: " prefix combine() adds, if present. */
const plainExpected = (r: Result) => r.criterion.expected;

/** The screenshot that best explains a feature's result: a failure first. */
function pickShot(results: Result[], folder?: string) {
  if (!folder) return undefined;
  const ranked = [
    ...results.filter((r) => r.status === "fail"),
    ...results.filter((r) => r.status === "not_verified"),
    ...[...results].reverse(),
  ];
  const byViewport = [
    ...ranked.filter((r) => r.viewport === "Desktop"),
    ...ranked.filter((r) => r.viewport !== "Desktop"),
  ];
  for (const r of byViewport) {
    if (!r.screenshot) continue;
    const file = join(folder, basename(r.screenshot));
    if (existsSync(file)) return { file, viewport: r.viewport };
  }
}

export function featureRow(
  name: string,
  report: Report,
  extra: { who?: string; where?: string; screenshots?: string } = {},
): FeatureRow {
  const byCheck = new Map<string, FeatureRow["checks"][number]>();
  for (const r of report.results) {
    const key = r.criterion.id;
    if (!byCheck.has(key))
      byCheck.set(key, { expected: plainExpected(r), results: [] });
    byCheck.get(key)!.results.push({
      viewport: r.viewport,
      status: r.status,
      observed: r.observed,
    });
  }
  const unfinished = report.status !== "complete";
  const statuses = report.results.map((r) => r.status);
  let status = worst(statuses);
  // An unfinished run can't prove a feature works, whatever passed so far.
  if (unfinished && status === "pass") status = "not_verified";
  const shot = pickShot(report.results, extra.screenshots);
  return {
    name,
    who: extra.who,
    where: extra.where,
    status,
    checks: [...byCheck.values()],
    note: unfinished
      ? "The run stopped before every check finished, so this can't count as working."
      : !report.results.length
        ? "No results were recorded."
        : undefined,
    shot: shot?.file,
    shotViewport: shot?.viewport,
  };
}

/**
 * Build the report from this run only. Features keep the feature map's order
 * inside each group; anything the run didn't check is listed as such, never
 * dropped, so a stakeholder can't mistake a gap for a pass.
 */
export function statusModel(input: {
  runs: { feature: string; report: Report }[];
  broken?: string[];
  skipped?: string[];
  map?: FeatureMap;
  settings?: Settings;
  results?: string;
  runUrl?: string;
  serverUrl?: string;
  repository?: string;
  unmappedPages?: number;
  /** The address the workflow checked (its url input). */
  url?: string;
  plan?: import("./pr-comment.ts").PlanView;
  site?: string;
  deferred?: Set<string>;
}): StatusModel {
  const { runs, map } = input;
  const exclude = new Set(input.settings?.report?.exclude ?? []);
  const runByFeature = new Map(runs.map((r) => [r.feature, r]));
  const used = new Set<string>();
  const features: FeatureRow[] = [];
  const noCheck: StatusModel["noCheck"] = [];
  const notRun: { name: string; why: string }[] = [];
  let leftOut = 0;
  const problems = new Map<string, string>();
  for (const b of [...(input.broken ?? []), ...(input.skipped ?? [])]) {
    const i = b.indexOf(": ");
    if (i > 0) problems.set(b.slice(0, i), b.slice(i + 2));
  }
  const folder = (feature: string) =>
    input.results ? join(input.results, "screenshots", feature) : undefined;
  const planById = new Map((input.plan?.items ?? []).map((i) => [i.id, i]));
  const notBuilt: NonNullable<StatusModel["notBuilt"]> = [];
  const later: NonNullable<StatusModel["later"]> = [];
  const dropped: NonNullable<StatusModel["dropped"]> = [];

  for (const f of map?.features ?? []) {
    if (exclude.has(f.id)) {
      leftOut++;
      if (f.check) used.add(f.check);
      continue;
    }
    const item = planById.get(f.id);
    if (item) {
      if (f.check && ["dropped", "later", "not_built"].includes(item.state)) used.add(f.check);
      if (item.state === "dropped") {
        dropped.push({ name: f.name, ...(f.why ? { why: f.why } : {}) });
        continue;
      }
      if (item.state === "later") {
        later.push({ name: f.name, ...(f.promise ? { promise: f.promise } : {}) });
        continue;
      }
      if (item.state === "not_built") {
        notBuilt.push({ name: f.name, ...(f.promise ? { promise: f.promise } : {}) });
        continue;
      }
      if (item.state === "needs_check") {
        noCheck.push({ name: f.name, why: "Built, but no check yet" });
        continue;
      }
    }
    if (!f.check) {
      noCheck.push({ name: f.name, ...(f.why ? { why: f.why } : {}) });
      continue;
    }
    used.add(f.check);
    const run = runByFeature.get(f.check);
    if (!run) {
      notRun.push({
        name: f.name,
        why: problems.get(f.check) ?? `Its check file (${f.check}.json) didn't run.`,
      });
      continue;
    }
    features.push(
      featureRow(f.name, run.report, {
        who: f.who,
        where: f.where,
        screenshots: folder(run.feature),
      }),
    );
  }
  // Check files the map doesn't list (or there's no map) still appear.
  for (const run of runs) {
    if (used.has(run.feature) || input.deferred?.has(run.feature)) continue;
    if (exclude.has(run.feature)) {
      leftOut++;
      continue;
    }
    features.push(
      featureRow(humanize(run.feature), run.report, {
        screenshots: folder(run.feature),
      }),
    );
  }
  for (const [feature, why] of problems)
    if (!used.has(feature) && !runByFeature.has(feature) && !exclude.has(feature))
      notRun.push({ name: humanize(feature), why });

  features.sort((a, b) => order[a.status] - order[b.status]);

  const latest = runs
    .map((r) => r.report.finishedAt ?? r.report.createdAt)
    .sort()
    .at(-1);
  const first = runs[0]?.report;
  const source = first?.plan.source;
  const sha = source?.sha && /^[a-f0-9]{40}$/.test(source.sha) ? source.sha : undefined;
  const server = input.serverUrl || "https://github.com";
  // The workflow's address, not a check's start page; previews often live
  // under a path (GitHub Pages), so keep it, without any query or secret.
  let target = input.url || first?.plan.target || "";
  try {
    const u = new URL(target);
    target = input.url ? `${u.origin}${u.pathname}`.replace(/\/$/, "") : u.origin;
  } catch {}
  const repoName = (input.repository ?? source?.repository ?? "").split("/").pop();
  return {
    product:
      input.settings?.report?.name || map?.app || (repoName ? humanize(repoName) : "Your product"),
    checkedAt: latest ?? new Date().toISOString(),
    target,
    commit: sha?.slice(0, 7),
    commitUrl:
      sha && source?.repository ? `${server}/${source.repository}/commit/${sha}` : undefined,
    runUrl: input.runUrl,
    features,
    noCheck,
    notRun,
    leftOut,
    unmappedPages: input.unmappedPages ?? 0,
    ...(input.site ? { site: input.site } : {}),
    ...(input.plan
      ? {
          notBuilt,
          later,
          dropped,
          planNow: {
            total: input.plan.items.filter((i) => i.phase === "now").length,
            proven: input.plan.items.filter((i) => i.phase === "now" && i.state === "proven").length,
          },
          ...(input.plan.since ? { since: input.plan.since } : {}),
        }
      : {}),
  };
}

const LOGO_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};

/**
 * The product's logo from settings.json, read from the repository. It must be
 * a small image file inside the repository; anything else is ignored with a
 * reason, and the report is still made.
 */
export function readLogo(path: string | undefined, root: string) {
  if (!path) return {};
  const type = LOGO_TYPES[extname(path).toLowerCase()];
  if (!type) return { problem: "The report logo must be a .png, .jpg, .webp or .svg file." };
  const file = resolve(root, path);
  const rel = relative(resolve(root), file);
  if (rel.startsWith("..") || isAbsolute(rel))
    return { problem: "The report logo must be a file inside the repository." };
  if (!existsSync(file) || !statSync(file).isFile())
    return { problem: `The report logo ${path} wasn't found.` };
  if (statSync(file).size > 300_000)
    return { problem: "The report logo must be under 300 KB." };
  return { dataUri: `data:${type};base64,${readFileSync(file).toString("base64")}` };
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const clip = (s: string, n: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > n ? `${flat.slice(0, n - 1)}…` : flat;
};
const safeHref = (u?: string) => {
  if (!u) return undefined;
  try {
    const p = new URL(u);
    return p.protocol === "https:" ? p.href : undefined;
  } catch {
    return undefined;
  }
};
const LABEL: Record<Status, string> = {
  pass: "Pass",
  fail: "Fail",
  not_verified: "Not verified",
};
const CLASS: Record<Status, string> = { pass: "pass", fail: "fail", not_verified: "nv" };
const pill = (s: Status) => `<span class="status ${CLASS[s]}">${LABEL[s]}</span>`;

export function formatDate(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const day = d.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
  const time = d.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return { day, time: `${time} UTC` };
}

const checkItem = (c: FeatureRow["checks"][number]) => {
  const res = c.results
    .map((r) => `<span class="vp">${esc(r.viewport)} ${pill(r.status)}</span>`)
    .join("");
  const seen = c.results.filter((r) => r.status !== "pass");
  // Desktop and mobile often see the same thing; say it once.
  const notes = [...new Map(seen.map((r) => [r.observed, r])).values()]
    .slice(0, 2)
    .map(
      (r) =>
        `<p class="seen"><span class="muted">What AsBuilt saw${c.results.length > 1 && seen.length < c.results.length ? ` (${esc(r.viewport)})` : ""}:</span> ${esc(clip(r.observed, 280))}</p>`,
    )
    .join("");
  return `<li><div class="check"><span class="what">${esc(clip(c.expected, 240))}</span><span class="vps">${res}</span></div>${notes}</li>`;
};
const checkStatus = (c: FeatureRow["checks"][number]) =>
  worst(c.results.map((r) => r.status));
const MAX_CHECKS = 40;
const checkList = (checks: FeatureRow["checks"]) =>
  `<ul class="checks">${checks.slice(0, MAX_CHECKS).map(checkItem).join("")}${
    checks.length > MAX_CHECKS
      ? `<li class="muted">…and ${checks.length - MAX_CHECKS} more checks.</li>`
      : ""
  }</ul>`;
const figure = (f: FeatureRow, img?: string) =>
  img
    ? `<figure><img src="${img}" alt="${esc(`${f.shotViewport ?? "Desktop"} screenshot from the ${clip(f.name, 80)} check`)}"><figcaption>${esc(f.shotViewport ?? "Desktop")} screenshot from this run</figcaption></figure>`
    : "";
const metaLine = (f: FeatureRow) => {
  const meta = [f.who, f.where].filter(Boolean).map((x) => esc(clip(x!, 120)));
  return meta.length ? `<p class="meta">${meta.join(" · ")}</p>` : "";
};
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A feature that needs attention: open, with its problems first. */
function attentionCard(f: FeatureRow, img?: string) {
  const problems = f.checks.filter((c) => checkStatus(c) !== "pass");
  const passed = f.checks.filter((c) => checkStatus(c) === "pass");
  return `<article class="feature ${CLASS[f.status]}">
<div class="feature-head">${pill(f.status)}<h3>${esc(clip(f.name, 120))}</h3></div>
${metaLine(f)}
${f.note ? `<p class="note">${esc(f.note)}</p>` : ""}
<div class="feature-body${img ? "" : " no-shot"}"><div>${problems.length ? checkList(problems) : ""}${
    passed.length
      ? `<details class="more"><summary>${plural(passed.length, "other check")} passed</summary>${checkList(passed)}</details>`
      : ""
  }</div>${figure(f, img)}</div>
</article>`;
}

/** A working feature: one line, opened for its checks and screenshot. */
function workingRow(f: FeatureRow, img?: string) {
  const views = [...new Set(f.checks.flatMap((c) => c.results.map((r) => r.viewport.toLowerCase())))];
  return `<li><details><summary><span class="tick" aria-hidden="true">✓</span><span class="name">${esc(clip(f.name, 120))}</span><span class="count">${plural(f.checks.length, "check")}${views.length ? ` · ${esc(views.join(" and "))}` : ""}</span></summary>
<div class="row-body">${f.where ? `<p class="meta">Page: ${esc(clip(f.where, 120))}</p>` : ""}<div class="feature-body${img ? "" : " no-shot"}">${checkList(f.checks)}${figure(f, img)}</div></div>
</details></li>`;
}

/** Group by who uses the feature, in the order they first appear. */
function byWho(features: FeatureRow[]) {
  const groups = new Map<string, FeatureRow[]>();
  for (const f of features) {
    const key = f.who?.trim() || "";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(f);
  }
  return [...groups.entries()].sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : 0));
}

/**
 * Render the report as one self-contained HTML file: fonts, logo and
 * screenshots are embedded, there are no scripts, and a content security
 * policy blocks everything else, so it opens the same anywhere. Long reports
 * stay readable: only what needs attention is open; working features are one
 * line each, grouped by who uses them.
 */
export function renderStatusReport(
  m: StatusModel,
  opts: {
    images?: Map<string, string>;
    logo?: string;
    fonts?: string;
    /** For the PDF: nothing can be opened on paper, so list every gap. */
    print?: boolean;
  } = {},
) {
  const count = (s: Status) => m.features.filter((f) => f.status === s).length;
  const when = formatDate(m.checkedAt);
  const day = typeof when === "string" ? when : when.day;
  const time = typeof when === "string" ? "" : when.time;
  const attention = m.features.filter((f) => f.status !== "pass");
  const working = m.features.filter((f) => f.status === "pass");
  const notCovered = m.noCheck.length + m.notRun.length;
  const notBuilt = m.notBuilt ?? [];
  const total = m.features.length + notCovered + notBuilt.length;
  const img = (f: FeatureRow) => (f.shot ? opts.images?.get(f.shot) : undefined);
  const commit = m.commit
    ? safeHref(m.commitUrl)
      ? `<a href="${esc(safeHref(m.commitUrl)!)}">commit ${esc(m.commit)}</a>`
      : `commit ${esc(m.commit)}`
    : "";
  const target = m.target === "sample" ? "the bundled sample" : esc(m.target);
  const run = safeHref(m.runUrl);

  const planNow = m.planNow?.total ? m.planNow : undefined;
  const verdict = planNow
    ? `${planNow.proven} of ${plural(planNow.total, "feature")} planned for now ${planNow.proven === 1 ? "is" : "are"} proven.${
        attention.length ? ` ${attention.length} ${attention.length === 1 ? "needs" : "need"} attention.` : ""
      }${notBuilt.length ? ` ${notBuilt.length} ${notBuilt.length === 1 ? "isn't" : "aren't"} built yet.` : ""}`
    : total
    ? `${count("pass")} of ${plural(total, "feature")} ${count("pass") === 1 ? "is" : "are"} proven working.${
        attention.length
          ? ` ${attention.length} ${attention.length === 1 ? "needs" : "need"} attention.`
          : count("pass") === total
            ? " Nothing needs attention."
            : ""
      }`
    : "No features were checked in this run.";
  const segs = (
    [
      ["pass", count("pass")],
      ["fail", count("fail")],
      ["nv", count("not_verified")],
      ["nb", notBuilt.length],
      ["none", notCovered],
    ] as const
  ).filter(([, n]) => n > 0);
  const bar = total
    ? `<div class="bar" aria-hidden="true">${segs.map(([c, n]) => `<span class="${c}" style="flex:${n}"></span>`).join("")}</div>`
    : "";
  const tallies = [
    ["pass", count("pass"), "Pass", "proven working", working.length ? "#working" : ""],
    ["fail", count("fail"), "Fail", "didn't work as intended", count("fail") ? "#attention" : ""],
    ["nv", count("not_verified"), "Not verified", "couldn't confirm", count("not_verified") ? "#attention" : ""],
    ...(m.notBuilt
      ? ([["nb", notBuilt.length, "Not built yet", "planned for now", notBuilt.length ? "#not-built" : ""]] as const)
      : []),
    ["none", notCovered, "Not checked", "no check ran", notCovered ? "#gaps" : ""],
  ] as const;
  const tally = tallies
    .map(([c, n, l, d, href]) => {
      const inner = `<span class="n">${n}</span><span class="l">${l}</span><span class="d">${d}</span>`;
      return `<li class="t ${c}">${href ? `<a href="${href}">${inner}</a>` : `<div>${inner}</div>`}</li>`;
    })
    .join("");

  const gapItems = [
    ...m.notRun.map(
      (n) =>
        `<li><span class="what">${esc(clip(n.name, 120))}</span><span class="why">Didn't run: ${esc(clip(n.why, 200))}</span></li>`,
    ),
    ...m.noCheck.map(
      (n) =>
        `<li><span class="what">${esc(clip(n.name, 120))}</span><span class="why">${n.why ? esc(clip(n.why, 160)) : "No check yet"}</span></li>`,
    ),
  ];
  const SHOWN = opts.print ? Infinity : 10;
  const gaps = gapItems.length
    ? `<ul class="list gaps">${gapItems.slice(0, SHOWN).join("")}</ul>${
        gapItems.length > SHOWN
          ? `<details class="more"><summary>Show ${gapItems.length - SHOWN} more</summary><ul class="list gaps">${gapItems.slice(SHOWN).join("")}</ul></details>`
          : ""
      }`
    : "";
  const fineprint = [
    m.leftOut ? `${plural(m.leftOut, "feature was", "features were")} left out of this report on purpose.` : "",
    m.unmappedPages
      ? `${plural(m.unmappedPages, "page")} in the code ${m.unmappedPages === 1 ? "isn't" : "aren't"} in the feature list yet, so ${m.unmappedPages === 1 ? "it isn't" : "they aren't"} covered here.`
      : "",
  ].filter(Boolean);

  const promiseList = (items: { name: string; promise?: string; why?: string }[], empty: string) =>
    `<ul class="list gaps">${items
      .slice(0, opts.print ? Infinity : 50)
      .map(
        (n) =>
          `<li><span class="what">${esc(clip(n.name, 120))}</span><span class="why">${
            n.promise ? `Promised: ${esc(clip(n.promise, 200))}` : n.why ? esc(clip(n.why, 200)) : empty
          }</span></li>`,
      )
      .join("")}</ul>`;
  const later = m.later ?? [];
  const dropped = m.dropped ?? [];
  const since = m.since && (m.since.newlyBroken.length || m.since.newlyProven.length)
    ? `<p class="since">${[
        m.since.newlyBroken.length ? `<strong>Newly broken:</strong> ${esc(m.since.newlyBroken.slice(0, 8).join(", "))}` : "",
        m.since.newlyProven.length ? `<strong>Newly proven:</strong> ${esc(m.since.newlyProven.slice(0, 8).join(", "))}` : "",
      ].filter(Boolean).join(" · ")} <span class="muted">since the last run on the main code</span></p>`
    : "";
  const workingHtml = byWho(working)
    .map(
      ([who, fs]) =>
        `${who ? `<h3 class="group">${esc(clip(who, 60))} <span class="muted">${fs.length}</span></h3>` : byWho(working).length > 1 ? `<h3 class="group">Other <span class="muted">${fs.length}</span></h3>` : ""}<ul class="list rows">${fs.map((f) => workingRow(f, img(f))).join("")}</ul>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; font-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer">
<title>${esc(clip(m.product, 80))}: what works, as of ${esc(day)}</title>
<style>${opts.fonts ?? ""}${CSS}</style>
</head>
<body>
<main class="wrap">
<header class="top">
${opts.logo ? `<img class="logo" src="${opts.logo}" alt="${esc(clip(m.product, 80))} logo">` : ""}
<p class="eyebrow">Status report</p>
<h1>${esc(clip(m.product, 80))}: what works, as of ${esc(day)}</h1>
<p class="meta">${m.site ? `${esc(m.site)}: ` : "Checked "}${target}${time ? ` at ${esc(time)}` : ""}${commit ? ` · ${commit}` : ""}${run ? ` · <a href="${esc(run)}">run details</a>` : ""}</p>
</header>

<section class="summary" aria-labelledby="summary-h">
<h2 id="summary-h" class="verdict">${esc(verdict)}</h2>
${since}
${bar}
<ul class="tally">${tally}</ul>
<p class="small muted">Counted by feature. A feature passes only when every one of its checks passed on desktop and mobile. Every result comes from AsBuilt opening the product in a real browser and checking what it saw; nothing is self-reported.</p>
${gapItems.length ? "" : fineprint.map((t) => `<p class="small muted">${esc(t)}</p>`).join("")}
</section>

${attention.length ? `<section id="attention" aria-labelledby="attention-h"><h2 id="attention-h">Needs attention <span class="muted">${attention.length}</span></h2>${attention.map((f) => attentionCard(f, img(f))).join("\n")}</section>` : ""}
${notBuilt.length ? `<section id="not-built" aria-labelledby="not-built-h"><h2 id="not-built-h">Not built yet <span class="muted">${notBuilt.length}</span></h2><p class="small muted hint">Planned for now, with no sign yet that they exist. A gap in the plan: not a failure, and not a pass.</p>${promiseList(notBuilt, "Planned for now")}</section>` : ""}
${working.length ? `<section id="working" aria-labelledby="working-h"><h2 id="working-h">Working <span class="muted">${working.length}</span></h2><p class="small muted hint">Open a feature to see its checks and a screenshot.</p>${workingHtml}</section>` : ""}
${gapItems.length ? `<section id="gaps" aria-labelledby="gaps-h"><h2 id="gaps-h">Not checked <span class="muted">${notCovered}</span></h2><p class="small muted hint">Not proven either way: these aren't failures, and they aren't passes.</p>${gaps}${fineprint.map((t) => `<p class="small muted">${esc(t)}</p>`).join("")}</section>` : ""}

${later.length || dropped.length ? `<section id="later" aria-labelledby="later-h"><h2 id="later-h">Later and dropped <span class="muted">${later.length + dropped.length}</span></h2>${
  later.length ? `<details class="more"${opts.print ? " open" : ""}><summary>Planned for later (${later.length})</summary>${promiseList(later, "Planned for later")}</details>` : ""
}${dropped.length ? `<details class="more"${opts.print ? " open" : ""}><summary>Dropped from the plan (${dropped.length})</summary>${promiseList(dropped, "No reason given")}</details>` : ""}</section>` : ""}

<footer>
<dl class="legend">
<div><dt>${pill("pass")}</dt><dd>AsBuilt saw the product do what was intended.</dd></div>
<div><dt>${pill("fail")}</dt><dd>AsBuilt saw something different from what was intended. It's an observation, not a diagnosis.</dd></div>
<div><dt>${pill("not_verified")}</dt><dd>AsBuilt couldn't collect enough evidence. It is never counted as a pass.</dd></div>
</dl>
<p class="small muted">A snapshot from ${esc(day)}${time ? `, ${esc(time)}` : ""}. Results can change whenever the product changes. AsBuilt checks what a browser can see; it doesn't check emails or anything only the server knows. <a href="${HELP_URL}#limits">What AsBuilt can and can't check</a></p>
<p class="by">Verified by <a href="${SITE}">AsBuilt</a></p>
</footer>
</main>
</body>
</html>
`;
}

/** The AsBuilt fonts as @font-face rules with embedded data. */
export function embeddedFonts(siteAssets: string) {
  const face = (family: string, weight: string, file: string) => {
    const path = join(siteAssets, "fonts", file);
    if (!existsSync(path)) return "";
    return `@font-face{font-family:"${family}";font-weight:${weight};font-display:swap;src:url(data:font/ttf;base64,${readFileSync(path).toString("base64")}) format("truetype")}`;
  };
  return [
    face("Instrument Serif", "400", "instrument-serif.ttf"),
    face("Public Sans", "400", "public-sans.ttf"),
    face("Public Sans", "500 700", "public-sans-semibold.ttf"),
  ].join("");
}

// The AsBuilt site's look (site/assets/site.css): paper, ink, hairlines, the
// same status colors (all at least 6:1 contrast) and status shapes, so
// status never depends on color alone.
const CSS = `
:root{--paper:#fbfbf9;--surface:#fff;--ink:#252522;--ink-2:#4a4a45;--muted:#64645d;--line:#e7e6e0;--line-strong:#d6d5cd;--wash:#f3f2ed;--accent:#ffe17a;--pass:#1f6b47;--fail:#a33a2a;--nv:#6b5a14;--none:#b9b8ae;color-scheme:light}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--paper);color:var(--ink);font:400 16px/1.6 "Public Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-synthesis:none}
a{color:inherit;text-underline-offset:3px;text-decoration-thickness:1px}
a:focus-visible,summary:focus-visible{outline:2px solid var(--ink);outline-offset:3px;border-radius:6px}
.wrap{max-width:860px;margin:0 auto;padding:48px 24px 64px}
h1,h2,h3{margin:0;color:var(--ink)}
h1{font:400 clamp(30px,5vw,44px)/1.1 "Instrument Serif",Georgia,serif;letter-spacing:-.01em;margin:14px 0 8px}
h2{font:400 28px/1.15 "Instrument Serif",Georgia,serif;margin:0 0 14px}
h2 .muted,.group .muted{font:500 15px/1 "Public Sans",sans-serif;margin-left:6px;vertical-align:middle}
h3{font-size:17px;font-weight:600;letter-spacing:-.005em;overflow-wrap:anywhere}
.logo{max-height:48px;max-width:200px;width:auto;margin-bottom:18px;display:block}
.eyebrow{display:inline-flex;align-items:center;gap:8px;margin:0;font-size:13px;font-weight:600;color:var(--ink-2);padding:4px 10px 4px 8px;border:1px solid var(--line);border-radius:999px;background:var(--surface)}
.eyebrow::before{content:"";width:8px;height:8px;border-radius:50%;background:var(--accent);box-shadow:0 0 0 1px #e0c45c inset}
.meta{margin:0;color:var(--muted);font-size:14px;overflow-wrap:anywhere}
.muted{color:var(--muted)}
.small{font-size:14px}
section{margin-top:44px}
.hint{margin:-6px 0 14px}
.summary{margin-top:32px;background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:24px}
.verdict{font:600 20px/1.35 "Public Sans",sans-serif;letter-spacing:-.01em;margin:0 0 14px}
.bar{display:flex;gap:3px;height:10px;border-radius:999px;overflow:hidden;margin-bottom:18px}
.bar span{min-width:6px}
.bar .nb{background:var(--line-strong)}
.t.nb .n,.t.nb .l{color:var(--ink-2)}
.since{margin:-6px 0 14px;font-size:14px;color:var(--ink-2)}
.bar .pass{background:var(--pass)}.bar .fail{background:var(--fail)}.bar .nv{background:var(--nv)}.bar .none{background:repeating-linear-gradient(135deg,var(--none) 0 3px,var(--wash) 3px 6px)}
.tally{list-style:none;margin:0 0 14px;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:10px}
.t a,.t div{display:flex;flex-direction:column;gap:2px;height:100%;padding:12px 14px;border:1px solid var(--line);border-radius:12px;text-decoration:none;background:var(--paper)}
.t a:hover{border-color:var(--line-strong);background:var(--wash)}
.t .n{font:400 36px/1 "Instrument Serif",Georgia,serif}
.t .l{font-weight:600;font-size:14px}
.t .d{font-size:13px;color:var(--muted)}
.t.pass .n,.t.pass .l{color:var(--pass)}.t.fail .n,.t.fail .l{color:var(--fail)}.t.nv .n,.t.nv .l{color:var(--nv)}
@media (max-width:640px){.tally{grid-template-columns:1fr 1fr}.wrap{padding:32px 16px 48px}.summary{padding:18px}}
.status{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:600;line-height:1;padding:6px 9px 6px 7px;border-radius:999px;border:1px solid currentColor;white-space:nowrap;background:var(--surface)}
.status::before{font-size:11px;line-height:1}
.status.pass{color:var(--pass)}.status.pass::before{content:"✓"}
.status.fail{color:var(--fail)}.status.fail::before{content:"✕"}
.status.nv{color:var(--nv)}.status.nv::before{content:"–";font-weight:700}
.feature{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-bottom:12px;break-inside:avoid}
.feature.fail{border-left:4px solid var(--fail)}.feature.nv{border-left:4px solid var(--nv)}
.feature-head{display:flex;align-items:flex-start;gap:10px}
.feature-head .status{flex:none;margin-top:1px}
.feature .meta{margin-top:6px}
.note{margin:10px 0 0;font-size:14px;color:var(--nv)}
.feature-body{display:grid;grid-template-columns:minmax(0,1fr) 200px;gap:20px;margin-top:12px;align-items:start}
.feature-body.no-shot{grid-template-columns:minmax(0,1fr)}
@media (max-width:640px){.feature-body{grid-template-columns:minmax(0,1fr)}}
.checks{list-style:none;margin:0;padding:0;border-top:1px solid var(--line)}
.checks li{padding:10px 0;border-bottom:1px solid var(--line);font-size:14px}
.checks li:last-child{border-bottom:0}
.check{display:flex;flex-wrap:wrap;gap:6px 12px;justify-content:space-between}
.what{overflow-wrap:anywhere}
.vps{display:inline-flex;flex-wrap:wrap;gap:8px}
.vp{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted)}
.seen{margin:6px 0 0;font-size:13px;color:var(--ink-2);overflow-wrap:anywhere}
figure{margin:0}
figure img{width:100%;height:auto;display:block;border:1px solid var(--line);border-radius:8px;background:var(--wash)}
figcaption{font-size:12px;color:var(--muted);margin-top:6px}
summary{cursor:pointer;list-style:none}
summary::-webkit-details-marker{display:none}
.more{margin-top:8px}
.more>summary{display:inline-flex;align-items:center;gap:6px;min-height:36px;font-size:14px;font-weight:600;color:var(--ink-2)}
.more>summary::before,.rows summary::after{content:"";width:7px;height:7px;border-right:1.5px solid currentColor;border-bottom:1.5px solid currentColor;transform:rotate(-45deg);transition:transform .15s;flex:none}
.more[open]>summary::before,.rows details[open]>summary::after{transform:rotate(45deg)}
.list{list-style:none;margin:0 0 12px;padding:0;background:var(--surface);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.list>li{border-bottom:1px solid var(--line)}
.list>li:last-child{border-bottom:0}
.group{font-size:13px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--ink-2);margin:20px 0 8px}
.rows summary{display:flex;align-items:center;gap:12px;min-height:48px;padding:10px 16px;font-size:15px}
.rows summary:hover{background:var(--wash)}
.rows summary::after{margin-left:4px;color:var(--muted);transform:rotate(45deg) translate(-2px,-2px)}
.rows details[open]>summary::after{transform:rotate(-135deg)}
.tick{color:var(--pass);font-weight:700;flex:none}
.name{flex:1;min-width:0;overflow-wrap:anywhere}
.count{font-size:13px;color:var(--muted);white-space:nowrap}
@media (max-width:480px){.rows summary{flex-wrap:wrap;gap:4px 10px}.count{order:3;width:100%;padding-left:22px}}
.row-body{padding:0 16px 16px 40px}
.row-body .feature-body{margin-top:6px}
.gaps li{display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between;padding:12px 16px;font-size:14px}
.gaps .why{color:var(--muted);font-size:13px}
footer{margin-top:52px;padding-top:24px;border-top:1px solid var(--line)}
.legend{margin:0 0 16px;display:grid;gap:10px}
.legend div{display:grid;grid-template-columns:120px 1fr;gap:12px;align-items:center}
.legend dt{margin:0}.legend dd{margin:0;font-size:14px;color:var(--ink-2)}
@media (max-width:480px){.legend div{grid-template-columns:1fr;gap:4px}}
.by{margin:18px 0 0;font-size:14px;font-weight:600}
@media print{body{background:#fff}.wrap{padding:0;max-width:none}a{text-decoration:none}section{margin-top:26px}h2{break-after:avoid}.hint{display:none}.summary,.feature,.list>li{break-inside:avoid}.group,h2{break-after:avoid}.rows summary::after,.more>summary::before{display:none}.feature-body{grid-template-columns:minmax(0,1fr) 170px}}
@page{margin:16mm 14mm}
`;
