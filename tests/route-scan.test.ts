import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { routeFor, scanRoutes, unmappedRoutes } from "../server/route-scan.ts";
import { coverageLines } from "../server/pr-comment.ts";

test("finds pages from common file-based routers, and only pages", () => {
  const cases: [string, string | undefined][] = [
    ["app/page.tsx", "/"],
    ["app/buyer/orders/[id]/page.tsx", "/buyer/orders/[id]"],
    ["src/app/(shop)/stores/page.jsx", "/stores"],
    ["app/@modal/(.)photo/page.tsx", "/(.)photo"],
    ["app/api/orders/route.ts", undefined],
    ["app/buyer/layout.tsx", undefined],
    ["pages/index.tsx", "/"],
    ["pages/settings/privacy.tsx", "/settings/privacy"],
    ["pages/api/hello.ts", undefined],
    ["pages/_app.tsx", undefined],
    ["src/routes/blog/[slug]/+page.svelte", "/blog/[slug]"],
    ["src/pages/about.astro", "/about"],
    ["app/routes/orders.$id.tsx", "/orders/[id]"],
    ["app/routes/_index.tsx", "/"],
    ["site/shop/index.html", "/shop"],
    ["tests/fixtures/page.html", undefined],
    ["node_modules/x/app/page.tsx", undefined],
    ["components/page.tsx", undefined],
  ];
  for (const [file, route] of cases) assert.equal(routeFor(file), route, file);
});

test("pages the feature map doesn't mention, honoring wildcards, dynamic segments and notFeatures", () => {
  const routes = ["/", "/buyer/orders", "/buyer/orders/[id]", "/buyer/rewards", "/merchant/payouts", "/auth/callback", "/stores/[storeId]"];
  const wheres = ["/, /buyer/orders", "/buyer/orders/[orderId]", "/merchant/*", "/stores/:id"];
  assert.deepEqual(unmappedRoutes(routes, wheres, ["/auth/callback"]), ["/buyer/rewards"]);
  // A page covers the pages under it, but "/" covers only itself.
  assert.deepEqual(unmappedRoutes(["/merchant/products/new", "/about"], ["/", "/merchant/products"]), ["/about"]);
});

test("scans a real folder without running anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "asbuilt-routes-"));
  for (const f of ["app/page.tsx", "app/buyer/rewards/page.tsx", "app/buyer/layout.tsx", "node_modules/pkg/app/page.tsx"]) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), "export default () => null");
  }
  assert.deepEqual(scanRoutes(dir), ["/", "/buyer/rewards"]);
});

test("the comment says the map is out of date, new pages first, inertly", () => {
  const lines = coverageLines({
    total: 2, checked: 2, unchecked: [], unconfirmed: 0,
    unmapped: [{ path: "/buyer/rewards", added: true }, { path: "/[x](https://evil.example)" }],
  }).join("\n");
  assert.match(lines, /\*\*Your feature map may be out of date\.\*\* 2 pages in your code aren't in it, including 1 added in this pull request:/);
  assert.match(lines, /- `\/buyer\/rewards` · _new in this pull request_/);
  assert.match(lines, /- `\/\[x\]\(https:\/\/evil\.example\)`/);
  assert.match(lines, /Update the AsBuilt feature map/);
  assert.doesNotMatch(coverageLines({ total: 1, checked: 1, unchecked: [], unconfirmed: 0 }).join("\n"), /out of date/);
});
