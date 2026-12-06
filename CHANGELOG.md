# Changelog

All notable changes to **Visual Code Explorer** will be documented in this file.

## [1.3.0] - 2026-12-06

### Added
- **Go Language Support (`GoJavaModulePlugin`, 100% local)**:
  - Analyzes `.go` modules, internal package imports, external Go modules (e.g. `github.com/gin-gonic/gin`), exported function/method satellites, `os.Getenv`/`os.LookupEnv` env vars, GORM struct models (`gorm:`/`db:` tags) as DB Table nodes, GORM/SQL queries, and Gin/Echo/Fiber/Chi/`net/http` routes bridged seamlessly to Frontend proxies.
- **Java & Spring Boot Support (`GoJavaModulePlugin`, 100% local)**:
  - Analyzes `.java` classes, internal/same-package imports & Spring DI fields, external Maven packages, `@Entity`/`@Table` JPA models as DB Table nodes with columns, Spring Data JPA & JDBC queries, `System.getenv` / `@Value("${...}")` env vars, and `@RestController` / `@RequestMapping` / `@GetMapping`..`@DeleteMapping` routes.

## [1.2.0] - 2026-12-06

### Added
- **Full Python Language Support (100% local, zero external binaries)**:
  - `PythonModulePlugin`: Parses `.py` modules, internal relative/absolute imports, external PyPI packages (`fastapi`, `flask`, `django`, `sqlalchemy`, etc.), functions/methods as expandable satellite nodes, stubs (`pass` / `NotImplementedError`), and `os.getenv` / `os.environ` variables.
  - **FastAPI, Flask & Django**: Extracts routes, `APIRouter`/`Blueprint`/`include()` mounts, and bridges them seamlessly to JS/TS Frontend `fetch`/`axios` calls and Vite/Nginx proxies.
  - **SQLAlchemy / SQLModel / Django Models & Queries**: Extracts ORM model classes (`__tablename__`, `Base`, `SQLModel`, `models.Model`) into Database Table nodes with columns and wires SQLAlchemy, Django ORM, and raw SQL queries to them.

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
