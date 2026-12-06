# Visual Code Explorer — VS Code Architecture Graph Extension

By **Hanjo Winter**

Interactive Obsidian-style force-directed architecture graph for full-stack **JS/TS, Python, Go & Java** projects (**React, Vue, Svelte, Astro, Angular, Next.js, Express, Fastify, Hono, Koa, NestJS, Python FastAPI, Flask, Django, Go Gin/Echo/Fiber/Chi, Java Spring Boot, Prisma, Drizzle, Supabase, SQLAlchemy, GORM, JPA, SQL, Vite, Nginx & Docker**). Visualizes how **Frontend modules, Reverse Proxies, Backend layers, Database schemas/tables, Docker Compose services, `.env` variables, and external npm/PyPI/Go/Maven packages** connect together.

## Features

- **100% Local Static Analysis**: Fast, deterministic, offline analysis powered by the TypeScript Compiler API, SQL DDL parser, Vite proxy parser, and Docker Compose / `.env` parser.
- **Obsidian-Style Force Graph**: Smooth 60 FPS Canvas + `d3-force` simulation with organic layer clustering, zoom/pan, node dragging, and live physics sliders (Repulsion, Link Distance, Layer Clustering).
- **Two-Level Expandable Detail + Inspector**:
  - Default overview shows modules, API proxy bridges, and database tables.
  - **Double-click** any module (or toggle *Expand All Symbols*) to sprout exported functions, React components, and Express HTTP routes (`GET /countries`) as orbital satellite nodes.
  - Sleek right-side **Inspector** displays symbols, routes, SQL snippets, external npm packages, env vars, and incoming/outgoing wiring.
- **End-to-End Trace Highlighting**: Hover or click any node to illuminate its full upstream & downstream chain (e.g. `App.tsx → api.ts → Proxy /api → countries.router → controller → service → repository → DB: countries`) while dimming unrelated nodes.
- **Bidirectional VS Code Sync**: Click any symbol/file (or `Cmd/Ctrl+Click` a node) to jump to the exact line in your editor; the currently active editor tab pulses live in the graph.
- **Loose Ends Diagnostics**: Automatically surfaces unwired fake/stub functions, unmatched frontend `fetch`/`axios` calls, uncalled backend routes, unconnected modules, and undefined env variables — both in the Activity Bar sidebar and in the graph HUD.
- **Gentle Live Updates on Save**: Saving, creating, or deleting files incrementally updates the graph without resetting node positions.
- **Export**: Save the current view as **PNG**, **SVG**, or **Mermaid** (`flowchart LR`).

## Quick Start

```bash
npm install
npm run build
npm test
```

### Run in VS Code Extension Development Host
1. Open this folder (`Code Explorer`) in VS Code.
2. Press **F5** (uses `.vscode/launch.json` to build and launch an Extension Host opened on the example project).
3. Click the **Visual Code Explorer** icon in the Activity Bar or run `Visual Code Explorer: Open Architecture Graph` from the Command Palette.

### Package as `.vsix`
```bash
npm run package
```
Then install via `code --install-extension visual-code-explorer-1.0.1.vsix`.
