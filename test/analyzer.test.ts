import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { analyzeProject } from "../src/analyzer";
import { exportAsMermaid, exportAsSvg } from "../src/webview/exporter";

const EXAMPLE_PROJECT =
  "/Users/hanjowinter/Developer/Backend/gruppenprojekt-gruppe-1";

test("analyzes gruppenprojekt-gruppe-1 fullstack end-to-end wiring", async () => {
  assert.ok(
    fs.existsSync(EXAMPLE_PROJECT),
    `Expected example project at ${EXAMPLE_PROJECT}`
  );

  const graph = await analyzeProject(EXAMPLE_PROJECT);

  // 1. Core file nodes detected across frontend & backend
  const nodeIds = new Set(graph.nodes.map((n) => n.id));
  assert.ok(nodeIds.has("file:frontend/src/App.tsx"));
  assert.ok(nodeIds.has("file:frontend/src/api.ts"));
  assert.ok(nodeIds.has("file:backend/src/server.ts"));
  assert.ok(nodeIds.has("file:backend/src/app.ts"));
  assert.ok(nodeIds.has("file:backend/src/countries/countries.router.ts"));
  assert.ok(nodeIds.has("file:backend/src/countries/countries.controller.ts"));
  assert.ok(nodeIds.has("file:backend/src/countries/countries.service.ts"));
  assert.ok(nodeIds.has("file:backend/src/countries/countries.repository.ts"));
  assert.ok(nodeIds.has("file:backend/src/utils/pool.postgres.ts"));

  // 2. Proxy bridge node from frontend/vite.config.ts
  const proxyNode = graph.nodes.find((n) => n.kind === "proxy");
  assert.ok(proxyNode, "Expected Vite proxy node");
  assert.equal(proxyNode.metadata.prefix, "/api");
  assert.equal(proxyNode.metadata.stripPrefix, "/api");

  // 3. End-to-end API wiring: api.ts -> Proxy -> countries.router.ts
  const apiToProxy = graph.edges.find(
    (e) =>
      e.source === "file:frontend/src/api.ts" &&
      e.target === proxyNode.id &&
      e.kind === "api-call" &&
      e.label?.includes("/api/countries")
  );
  assert.ok(apiToProxy, "Expected api.ts -> Proxy edge for /api/countries");

  const proxyToRouter = graph.edges.find(
    (e) =>
      e.source === proxyNode.id &&
      e.target === "file:backend/src/countries/countries.router.ts" &&
      e.kind === "proxy-forward" &&
      e.label === "GET /countries"
  );
  assert.ok(
    proxyToRouter,
    "Expected Proxy -> countries.router.ts edge for GET /countries"
  );

  // Also App.tsx fetch("/api/status") -> Proxy -> app.ts GET /status
  const proxyToStatus = graph.edges.find(
    (e) =>
      e.source === proxyNode.id &&
      e.target === "file:backend/src/app.ts" &&
      e.kind === "proxy-forward" &&
      e.label === "GET /status"
  );
  assert.ok(proxyToStatus, "Expected Proxy -> app.ts edge for GET /status");

  // 4. Backend layered wiring + DB table
  assert.ok(
    graph.edges.some(
      (e) =>
        e.source === "file:backend/src/app.ts" &&
        e.target === "file:backend/src/countries/countries.router.ts" &&
        e.kind === "route-mount"
    ),
    "Expected app.ts route-mount to countries.router.ts"
  );

  const countriesTable = graph.nodes.find((n) => n.id === "db:countries");
  assert.ok(countriesTable, "Expected db:countries table node from 01-schema.sql");
  assert.equal(countriesTable.metadata.columnCount, 7);

  const repoToDb = graph.edges.find(
    (e) =>
      e.source === "file:backend/src/countries/countries.repository.ts" &&
      e.target === "db:countries" &&
      e.kind === "db-query" &&
      e.label === "SELECT"
  );
  assert.ok(repoToDb, "Expected countries.repository.ts -> db:countries SELECT edge");

  // 5. Expandable satellites + symbol-level edges
  const routeSatellite = graph.nodes.find(
    (n) => n.kind === "symbol" && n.label === "GET /countries"
  );
  assert.ok(routeSatellite, "Expected GET /countries satellite node");

  // 6. Docker Compose services & .env vars
  assert.ok(nodeIds.has("docker:frontend"));
  assert.ok(nodeIds.has("docker:backend"));
  assert.ok(nodeIds.has("docker:db"));
  assert.ok(nodeIds.has("env:DB_HOST"));
  assert.ok(
    graph.edges.some(
      (e) =>
        e.source === "file:backend/src/utils/pool.postgres.ts" &&
        e.target === "env:DB_HOST" &&
        e.kind === "env-use"
    ),
    "Expected pool.postgres.ts -> env:DB_HOST edge"
  );

  // 7. External packages
  assert.ok(nodeIds.has("pkg:express"));
  assert.ok(nodeIds.has("pkg:react"));
  assert.ok(nodeIds.has("pkg:pg"));

  // 8. Loose Ends Diagnostics: unused logger.ts
  const unusedLogger = graph.diagnostics.find(
    (d) =>
      d.category === "unused-module" &&
      d.location?.relativePath === "backend/src/middlewares/logger.ts"
  );
  assert.ok(unusedLogger, "Expected loose-end diagnostic for unused logger.ts");
});

test("detects unmatched fetch, unused route, stub function, and missing env var in synthetic fixture", async () => {
  const os = await import("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "code-explorer-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "frontend/src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backend/src"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "frontend/src/api.ts"),
      `const FAKE_ITEMS = [{ id: 1 }];\nexport async function loadMissing() {\n  return fetch("/api/does-not-exist");\n}\nexport async function getFakeItem() {\n  return FAKE_ITEMS[0];\n}\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, "frontend/vite.config.ts"),
      `export default { server: { proxy: { "/api": { target: "http://backend:3000", rewrite: (p) => p.replace(/^\\/api/, "") } } } };\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, "backend/src/app.ts"),
      `import express from "express";\nconst app = express();\nconst secret = process.env.UNDECLARED_API_SECRET;\napp.get("/orphan-endpoint", (_req, res) => res.json({ ok: true, secret }));\nexport default app;\n`
    );

    const graph = await analyzeProject(tmpDir);
    assert.ok(
      graph.diagnostics.some((d) => d.category === "unmatched-fetch"),
      "Expected unmatched-fetch diagnostic"
    );
    assert.ok(
      graph.diagnostics.some((d) => d.category === "unused-route"),
      "Expected unused-route diagnostic"
    );
    assert.ok(
      graph.diagnostics.some(
        (d) =>
          d.category === "stub-function" && d.title.includes("getFakeItem")
      ),
      "Expected stub-function diagnostic for getFakeItem"
    );
    assert.ok(
      graph.diagnostics.some(
        (d) =>
          d.category === "missing-env" &&
          d.title.includes("UNDECLARED_API_SECRET")
      ),
      "Expected missing-env diagnostic for UNDECLARED_API_SECRET"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SVG and Mermaid exporters produce valid output from analyzed graph", async () => {
  const graph = await analyzeProject(EXAMPLE_PROJECT);
  const coreNodes = graph.nodes.filter(
    (n) =>
      n.kind !== "symbol" && n.layer !== "external" && n.layer !== "infra"
  );

  const positioned = coreNodes.map((n, i) => ({
    ...n,
    x: i * 50,
    y: (i % 3) * 60,
    radius: 12,
  }));

  const svg = exportAsSvg(positioned, graph.edges, "#14161b", "#e5e7eb");
  assert.ok(svg.startsWith("<svg "));
  assert.ok(svg.includes("countries.router.ts"));
  assert.ok(svg.includes("</svg>"));

  const mmd = exportAsMermaid(coreNodes, graph.edges);
  assert.ok(mmd.startsWith("flowchart LR"));
  assert.ok(mmd.includes("subgraph Frontend"));
  assert.ok(mmd.includes("subgraph Backend"));
  assert.ok(mmd.includes("subgraph Database"));
  assert.ok(path.basename(graph.rootPath) === "gruppenprojekt-gruppe-1");
});
