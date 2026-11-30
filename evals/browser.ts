// The real browser worker, driven with a simulated web server, shared by the
// verification eval (run.ts) and the plan eval (plan.ts).
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plan } from "../server/schema.ts";
import type { Scenario } from "./scenarios.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
export const origin = "https://requirements.asbuilt.invalid";

export type Observed = {
  viewport: string;
  id: string;
  status: string;
  observed: string;
  screenshot: boolean;
  /** Buttons, fields and links the check used, as the worker logged them. */
  actions: string[];
};

export async function execute(scenario: Pick<Scenario, "page">, plan: Plan) {
  const ids = plan.criteria.map((c) => c.id);
  const attempts = new Map<string, number>();
  const child = spawn(
    process.execPath,
    [join(root, "server/browser-worker.mjs")],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        ...(process.env.PLAYWRIGHT_BROWSERS_PATH
          ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH }
          : {}),
      },
    },
  );
  const results: Observed[] = [];
  let done = false;
  let stderr = "";
  child.stderr.on("data", (b) => (stderr = (stderr + b).slice(-2000)));
  child.stdin.on("error", () => {});
  createInterface({ input: child.stdout }).on("line", (line) => {
    const m = JSON.parse(line);
    if (m.type === "fetch") {
      const url = new URL(m.url);
      const allowed =
        m.method === "GET" &&
        url.origin === origin &&
        ["/", "/store", "/product"].includes(url.pathname) &&
        !url.search;
      let page;
      if (allowed) {
        const n = (attempts.get(url.pathname) ?? 0) + 1;
        attempts.set(url.pathname, n);
        page = scenario.page(url.pathname, n);
      }
      child.stdin.write(
        JSON.stringify({
          type: "resource",
          id: m.id,
          allowed,
          ...(page
            ? {
                status: page.status,
                headers: { "content-type": "text/html; charset=utf-8" },
                body: Buffer.from(page.body).toString("base64"),
              }
            : {}),
        }) + "\n",
      );
    }
    if (m.type === "result")
      results.push({
        viewport: m.viewport,
        id: ids[m.index],
        status: m.status,
        observed: m.observed,
        screenshot: Boolean(m.screenshot),
        actions: Array.isArray(m.actions) ? m.actions : [],
      });
    if (m.type === "done") done = true;
  });
  const started = Date.now();
  const exit = new Promise<number | null>((res, rej) => {
    child.once("error", rej);
    child.once("close", res);
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90000);
  child.stdin.write(JSON.stringify({ type: "start", plan }) + "\n");
  const code = await exit;
  clearTimeout(timer);
  return { results, done, code, stderr, ms: Date.now() - started };
}

