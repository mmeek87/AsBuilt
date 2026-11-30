import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

/**
 * Finds the pages a repository defines, from file-based routing conventions,
 * without running or importing any of its code. Used to notice when new
 * pages ship that the feature map doesn't mention yet, so checks don't fall
 * behind a fast-moving app.
 *
 * Supported: Next.js (app and pages routers), Remix / React Router file
 * routes, SvelteKit, Nuxt, Astro, and plain .html sites. Returns URL paths
 * with dynamic segments kept as written, for example "/buyer/orders/[id]".
 */
export function scanRoutes(root: string): string[] {
  const paths = new Set<string>();
  for (const file of listFiles(root)) {
    const route = routeFor(file.split(sep).join("/"));
    if (route) paths.add(route);
  }
  return [...paths].sort();
}

const SKIP = new Set([
  "node_modules",
  ".git",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "dist",
  "build",
  "out",
  "coverage",
  ".vercel",
  ".turbo",
]);

function listFiles(root: string): string[] {
  // Prefer git's list: it respects .gitignore and skips build output.
  try {
    const out = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = out.split("\0").filter(Boolean);
    if (files.length) return files.slice(0, 50000);
  } catch {}
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 12 || files.length > 50000) return;
    let entries: string[] = [];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP.has(name) || name.startsWith(".")) continue;
      const full = join(dir, name);
      let stat;
      try {
        stat = statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) walk(full, depth + 1);
      else files.push(relative(root, full));
    }
  };
  walk(root, 0);
  return files;
}

const clean = (segments: string[]) =>
  "/" +
  segments
    // Route groups like (shop) and parallel slots like @modal don't
    // appear in the URL.
    .filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@"))
    .join("/");

/** The URL path a file defines, or undefined if it isn't a page. */
export function routeFor(file: string): string | undefined {
  if (file.split("/").some((part) => SKIP.has(part))) return undefined;
  let m;
  // Next.js app router: app/**/page.tsx (also under src/).
  if ((m = file.match(/^(?:src\/)?app\/(.*?)\/?page\.(?:tsx|jsx|ts|js|mdx)$/)))
    return clean(m[1].split("/"));
  // Next.js pages router and Nuxt: pages/**/x.(tsx|vue), not API or _app.
  if ((m = file.match(/^(?:src\/)?pages\/(.+)\.(?:tsx|jsx|ts|js|mdx|vue)$/))) {
    const parts = m[1].split("/");
    if (parts[0] === "api" || parts.some((p) => p.startsWith("_"))) return undefined;
    if (parts.at(-1) === "index") parts.pop();
    return clean(parts);
  }
  // SvelteKit: src/routes/**/+page.svelte
  if ((m = file.match(/^src\/routes\/(.*?)\/?\+page\.svelte$/)))
    return clean(m[1].split("/"));
  // Astro: src/pages/**/x.astro|md
  if ((m = file.match(/^src\/pages\/(.+)\.(?:astro|md|mdx)$/))) {
    const parts = m[1].split("/");
    if (parts.at(-1) === "index") parts.pop();
    return clean(parts);
  }
  // Remix / React Router flat routes: app/routes/a.b.$id.tsx
  if ((m = file.match(/^app\/routes\/([^/]+?)(?:\/route)?\.(?:tsx|jsx|ts|js)$/))) {
    const parts = m[1]
      .split(".")
      .filter((p) => p !== "_index" && !p.startsWith("_"))
      .map((p) => (p.startsWith("$") ? `[${p.slice(1) || "splat"}]` : p.replace(/_$/, "")));
    if (m[1].startsWith("api") || m[1].startsWith("resources")) return undefined;
    return clean(parts);
  }
  // Plain sites: *.html outside build output, tests and templates.
  if (
    /\.html$/.test(file) &&
    !/(^|\/)(tests?|__tests__|fixtures|templates?|e2e|examples?|docs?)\//.test(file)
  ) {
    const parts = file.replace(/\.html$/, "").split("/");
    if (["site", "public", "www", "static"].includes(parts[0])) parts.shift();
    if (parts.at(-1) === "index") parts.pop();
    if (parts.some((p) => p === "404")) return undefined;
    return clean(parts);
  }
  return undefined;
}

const normalize = (path: string) =>
  path
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    // Dynamic segments match each other regardless of name or syntax.
    .replace(/\[\[?\.{0,3}[^\]]*\]\]?|:[A-Za-z_]\w*/g, "[*]") || "/";

/**
 * Turns a feature's "where" (one or more paths, separated by commas) into
 * matchers. A path also covers the pages under it.
 */
function matchers(where: string): ((path: string) => boolean)[] {
  return where
    .split(/,\s*/)
    .map((w) => w.trim())
    .filter((w) => w.startsWith("/"))
    .map((w) => {
      const base = normalize(w.replace(/\/\*$/, ""));
      const wildcard = /\/\*$/.test(w.trim());
      return (path: string) => {
        const p = normalize(path);
        if (p === base) return true;
        // Pages under a mapped page (its detail, edit and new pages) belong
        // to the same feature. The home page "/" only covers itself unless
        // written as "/*".
        if (base === "/") return wildcard;
        return p.startsWith(base + "/");
      };
    });
}

/**
 * Whether a page a feature names ("where") exists in the code. Exact pages
 * only, or anything under a path written as "/orders/*". The home page never
 * counts: many features share it, so its existence proves nothing about one.
 */
export function pageExists(where: string, routes: string[]) {
  const found = routes.map(normalize);
  return where
    .split(/,\s*/)
    .map((w) => w.trim())
    .filter((w) => w.startsWith("/"))
    .some((w) => {
      const wildcard = /\/\*$/.test(w);
      const base = normalize(w.replace(/\/\*$/, ""));
      if (base === "/") return false;
      return found.some((r) => r === base || (wildcard && r.startsWith(base + "/")));
    });
}

/** The normalized pages a "where" names, for telling which pages are shared. */
export function wherePaths(where?: string) {
  return (where ?? "")
    .split(/,\s*/)
    .map((w) => w.trim())
    .filter((w) => w.startsWith("/"))
    .map((w) => normalize(w.replace(/\/\*$/, "")));
}

/**
 * Pages in the code that no feature in the map mentions (by "where") and the
 * user hasn't set aside as not a feature (by "notFeatures").
 */
export function unmappedRoutes(
  routes: string[],
  wheres: string[],
  notFeatures: string[] = [],
): string[] {
  const covered = [...wheres, ...notFeatures].flatMap(matchers);
  return routes.filter((r) => !covered.some((m) => m(r)));
}
