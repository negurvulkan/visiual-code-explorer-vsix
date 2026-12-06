# Changelog

All notable changes to **Visual Code Explorer** will be documented in this file.

## [1.1.0] - 2026-12-06

### Added
- **Frontend SFC & HTTP Client Support**: **Vue (`.vue`)**, **Svelte (`.svelte`)**, and **Astro (`.astro`)** script extraction & import resolution, plus **Angular `HttpClient` (`this.http.*`)**, **`ky`**, **`$fetch`**, and **`ofetch`**.
- **Modern Node.js Backends**: **Next.js App Router** (`app/api/**/route.ts`), **NestJS** (`@Controller`, `@Get`/`@Post`/`@Put`/`@Patch`/`@Delete` + constructor DI), **Fastify** (`fastify.register`), **Hono** (`app.route`), and **Koa**.
- **ORMs & Schema Parsing**: **Prisma** (`schema.prisma` model + `@@map` parsing and `prisma.<model>.*` queries), **Supabase** (`supabase.from("...").select/...`), **Drizzle ORM** (`db.select().from(...)`), and **Mongoose / TypeORM**.
- **Additional Reverse Proxies**: **Nginx** (`nginx.conf` / `*.conf` `location` + `proxy_pass`) and **Next.js** (`next.config.*` `rewrites()`).

## [1.0.1] - 2026-12-06

### Added
- Marketplace-ready metadata: MIT `LICENSE`, 256×256 PNG extension icon, gallery banner, repository links, and changelog.
- Obsidian-style interactive force-directed architecture graph for full-stack JS/TS projects.
- 100% local static analysis for Frontend modules, Vite/API proxies, Express layers (Router → Controller → Service → Repository), SQL tables, Docker Compose services, `.env` variables, and external npm packages.
- Expandable symbol satellite nodes, right-side Inspector, end-to-end trace highlighting, loose-ends diagnostics, bidirectional VS Code sync, and PNG/SVG/Mermaid export.
