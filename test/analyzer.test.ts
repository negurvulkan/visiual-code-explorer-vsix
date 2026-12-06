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

test("v1.1.0 analyzes Vue/Svelte, Next.js App Router, NestJS, Prisma schema, Supabase, Drizzle, and Nginx proxy", async () => {
  const os = await import("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vce-v11-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "frontend/src/components"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "src/app/api/users/[id]"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "prisma"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backend/src/orders"), { recursive: true });

    // Prisma schema with @@map
    fs.writeFileSync(
      path.join(tmpDir, "prisma/schema.prisma"),
      `model User {
  id    Int    @id @default(autoincrement())
  email String @unique
  @@map("users")
}`
    );

    // Vue SFC calling Next.js API route
    fs.writeFileSync(
      path.join(tmpDir, "frontend/src/components/Profile.vue"),
      `<template><div /></template>
<script setup lang="ts">
export async function loadUser(id: string) {
  return $fetch(\`/api/users/\${id}\`);
}
</script>`
    );

    // Next.js App Router API route querying Prisma
    fs.writeFileSync(
      path.join(tmpDir, "src/app/api/users/[id]/route.ts"),
      `import { NextResponse } from "next/server";
export async function GET() {
  const u = await prisma.user.findUnique({ where: { id: 1 } });
  return NextResponse.json(u);
}`
    );

    // Svelte SFC calling through Nginx proxy to NestJS + Supabase
    fs.writeFileSync(
      path.join(tmpDir, "frontend/src/components/Orders.svelte"),
      `<script lang="ts">
export async function loadOrder(id: string) {
  return fetch(\`/gw/orders/\${id}\`);
}
</script>`
    );

    fs.writeFileSync(
      path.join(tmpDir, "nginx.conf"),
      `server {
  location /gw/ {
    proxy_pass http://backend:3000/;
  }
}`
    );

    fs.writeFileSync(
      path.join(tmpDir, "backend/src/orders/orders.controller.ts"),
      `@Controller("orders")
export class OrdersController {
  @Get(":id")
  async getOne() {
    const res = await supabase.from("orders").select("*");
    return res.data;
  }
}`
    );

    const graph = await analyzeProject(tmpDir);
    const nodeIds = new Set(graph.nodes.map((n) => n.id));

    // Vue & Svelte nodes
    assert.ok(nodeIds.has("file:frontend/src/components/Profile.vue"), "Expected Vue SFC node");
    assert.ok(nodeIds.has("file:frontend/src/components/Orders.svelte"), "Expected Svelte SFC node");

    // Prisma model parsed to db:users and wired from Next.js route.ts
    assert.ok(nodeIds.has("db:users"), "Expected Prisma model mapped to db:users");
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:src/app/api/users/[id]/route.ts" &&
          e.target === "db:users" &&
          e.kind === "db-query"
      ),
      "Expected Next.js route.ts -> db:users Prisma query edge"
    );

    // Direct Vue -> Next.js App Router API call edge
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:frontend/src/components/Profile.vue" &&
          e.target === "file:src/app/api/users/[id]/route.ts" &&
          e.kind === "api-call"
      ),
      "Expected Vue Profile.vue -> Next.js route.ts API call edge"
    );

    // Svelte -> Nginx Proxy -> NestJS Controller -> Supabase db:orders
    assert.ok(nodeIds.has("proxy:nginx.conf:/gw"), "Expected Nginx proxy node");
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "proxy:nginx.conf:/gw" &&
          e.target === "file:backend/src/orders/orders.controller.ts" &&
          e.kind === "proxy-forward"
      ),
      "Expected Nginx proxy -> NestJS OrdersController proxy-forward edge"
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:backend/src/orders/orders.controller.ts" &&
          e.target === "db:orders" &&
          e.kind === "db-query"
      ),
      "Expected NestJS OrdersController -> db:orders Supabase query edge"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.2.0 analyzes polyglot React -> Vite Proxy -> Python FastAPI -> SQLAlchemy models & env vars", async () => {
  const os = await import("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vce-py-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "frontend/src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backend/app/routers"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backend/app/services"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "frontend/vite.config.ts"),
      `export default { server: { proxy: { "/api": { target: "http://backend:8000", rewrite: (p) => p.replace(/^\\/api/, "") } } } };`
    );
    fs.writeFileSync(
      path.join(tmpDir, "frontend/src/api.ts"),
      `export async function getUser(id: number) { return fetch(\`/api/users/\${id}\`); }`
    );
    fs.writeFileSync(path.join(tmpDir, ".env"), `DATABASE_URL=postgres://localhost/app\n`);

    fs.writeFileSync(
      path.join(tmpDir, "backend/app/models.py"),
      `class User(Base):
    __tablename__ = "users"
    id: int
    email: str
`
    );
    fs.writeFileSync(
      path.join(tmpDir, "backend/app/services/user_service.py"),
      `import os
from sqlalchemy import select
from ..models import User

DB_URL = os.getenv("DATABASE_URL")

async def find_user(uid: int):
    return await session.execute(select(User))
`
    );
    fs.writeFileSync(
      path.join(tmpDir, "backend/app/routers/users.py"),
      `from fastapi import APIRouter
from ..services.user_service import find_user

router = APIRouter(prefix="/users")

@router.get("/{user_id}")
async def read_user(user_id: int):
    return await find_user(user_id)
`
    );
    fs.writeFileSync(
      path.join(tmpDir, "backend/app/main.py"),
      `from fastapi import FastAPI
from .routers import users

app = FastAPI()
app.include_router(users.router)
`
    );

    const graph = await analyzeProject(tmpDir);
    const nodeIds = new Set(graph.nodes.map((n) => n.id));

    assert.ok(nodeIds.has("file:backend/app/main.py"), "Expected FastAPI main.py node");
    assert.ok(nodeIds.has("file:backend/app/routers/users.py"), "Expected FastAPI router node");
    assert.ok(nodeIds.has("db:users"), "Expected SQLAlchemy User model mapped to db:users");
    assert.ok(nodeIds.has("pkg:fastapi"), "Expected external PyPI package node pkg:fastapi");
    assert.ok(nodeIds.has("env:DATABASE_URL"), "Expected env:DATABASE_URL node");

    // Proxy -> Python FastAPI router forward edge
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "proxy:frontend/vite.config.ts:/api" &&
          e.target === "file:backend/app/routers/users.py" &&
          e.kind === "proxy-forward"
      ),
      "Expected Vite proxy -> FastAPI users.py proxy-forward edge"
    );

    // Python service -> db:users query edge
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:backend/app/services/user_service.py" &&
          e.target === "db:users" &&
          e.kind === "db-query"
      ),
      "Expected user_service.py -> db:users SQLAlchemy query edge"
    );

    // Python service -> env:DATABASE_URL edge
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:backend/app/services/user_service.py" &&
          e.target === "env:DATABASE_URL" &&
          e.kind === "env-use"
      ),
      "Expected user_service.py -> env:DATABASE_URL edge"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.3.0 analyzes polyglot Go (Gin/GORM) & Java (Spring Boot/JPA) architecture wiring", async () => {
  const os = await import("node:os");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vce-go-java-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "frontend/src"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "go-backend/service"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "java-backend/src/main/java/com/acme"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "frontend/vite.config.ts"),
      `export default { server: { proxy: { "/api": { target: "http://backend:8080", rewrite: (p) => p.replace(/^\\/api/, "") } } } };`
    );
    fs.writeFileSync(
      path.join(tmpDir, "frontend/src/api.ts"),
      `export const getBook = (id: number) => fetch(\`/api/books/\${id}\`);
export const getCustomer = (id: number) => fetch(\`/api/customers/\${id}\`);`
    );
    fs.writeFileSync(path.join(tmpDir, ".env"), `GO_DSN=postgres://localhost/books\nSPRING_SECRET=ok\n`);

    // Go Gin + GORM model
    fs.writeFileSync(
      path.join(tmpDir, "go-backend/service/book.go"),
      `package service
import "os"
type Book struct {
    ID    uint \`gorm:"primaryKey"\`
    Title string \`gorm:"not null"\`
}
func FindBook(id int) {
    _ = os.Getenv("GO_DSN")
    db.First(&book, id)
}
`
    );
    fs.writeFileSync(
      path.join(tmpDir, "go-backend/main.go"),
      `package main
import (
    "github.com/gin-gonic/gin"
    "myapp/go-backend/service"
)
func main() {
    r := gin.Default()
    r.GET("/books/:id", service.FindBook)
}
`
    );

    // Java Spring Boot @Entity + @Service + @RestController
    fs.writeFileSync(
      path.join(tmpDir, "java-backend/src/main/java/com/acme/Customer.java"),
      `package com.acme;
@Entity
@Table(name = "customers")
public class Customer {
    private Long id;
    private String name;
}
`
    );
    fs.writeFileSync(
      path.join(tmpDir, "java-backend/src/main/java/com/acme/CustomerController.java"),
      `package com.acme;
import org.springframework.web.bind.annotation.RestController;
@RestController
@RequestMapping("/customers")
public class CustomerController {
    @Value("\${SPRING_SECRET}")
    private String secret;
    private final CustomerRepository customerRepository;

    @GetMapping("/{id}")
    public Customer getOne(Long id) {
        return customerRepository.findById(id);
    }
}
`
    );

    const graph = await analyzeProject(tmpDir);
    const nodeIds = new Set(graph.nodes.map((n) => n.id));

    // Go assertions
    assert.ok(nodeIds.has("file:go-backend/main.go"), "Expected Go main.go node");
    assert.ok(nodeIds.has("db:book"), "Expected GORM Book struct mapped to db:book");
    assert.ok(nodeIds.has("pkg:github.com/gin-gonic/gin"), "Expected external Go module pkg:github.com/gin-gonic/gin");
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "proxy:frontend/vite.config.ts:/api" &&
          e.target === "file:go-backend/main.go" &&
          e.kind === "proxy-forward"
      ),
      "Expected Vite proxy -> Go Gin main.go proxy-forward edge"
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:go-backend/service/book.go" &&
          e.target === "env:GO_DSN" &&
          e.kind === "env-use"
      ),
      "Expected Go service -> env:GO_DSN edge"
    );

    // Java Spring Boot assertions
    assert.ok(nodeIds.has("db:customers"), "Expected JPA @Entity @Table(name='customers') -> db:customers");
    assert.ok(nodeIds.has("pkg:org.springframework"), "Expected external Maven pkg:org.springframework");
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "proxy:frontend/vite.config.ts:/api" &&
          e.target === "file:java-backend/src/main/java/com/acme/CustomerController.java" &&
          e.kind === "proxy-forward"
      ),
      "Expected Vite proxy -> Spring CustomerController proxy-forward edge"
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:java-backend/src/main/java/com/acme/CustomerController.java" &&
          e.target === "db:customers" &&
          e.kind === "db-query"
      ),
      "Expected Spring CustomerController -> db:customers JPA query edge"
    );
    assert.ok(
      graph.edges.some(
        (e) =>
          e.source === "file:java-backend/src/main/java/com/acme/CustomerController.java" &&
          e.target === "env:SPRING_SECRET" &&
          e.kind === "env-use"
      ),
      "Expected Spring CustomerController -> env:SPRING_SECRET edge"
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
