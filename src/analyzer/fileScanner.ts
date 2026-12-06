import * as fs from "node:fs";
import * as path from "node:path";
import type { ScannedFile } from "./types";

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".cache",
  ".turbo",
  ".vscode",
  "__pycache__",
  ".venv",
  "venv",
  "pgdata",
]);

const RELEVANT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".vue",
  ".svelte",
  ".astro",
  ".py",
  ".go",
  ".java",
  ".sql",
  ".prisma",
  ".conf",
  ".yml",
  ".yaml",
  ".json",
  ".css",
  ".scss",
]);

const RELEVANT_FILENAMES = new Set([
  ".env",
  ".env.example",
  ".env.local",
  "Dockerfile",
]);

export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

export function scanProjectFiles(rootPath: string): ScannedFile[] {
  const results: ScannedFile[] = [];

  function walk(currentDir: string) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        walk(path.join(currentDir, entry.name));
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      const isRelevant =
        RELEVANT_EXTENSIONS.has(ext) ||
        RELEVANT_FILENAMES.has(entry.name) ||
        entry.name.startsWith(".env.");

      if (!isRelevant) {
        continue;
      }

      // Skip lockfiles and huge generated JSON files
      if (
        entry.name === "package-lock.json" ||
        entry.name === "pnpm-lock.yaml" ||
        entry.name === "yarn.lock"
      ) {
        continue;
      }

      const absPath = path.join(currentDir, entry.name);
      const relPath = toPosixPath(path.relative(rootPath, absPath));
      results.push({
        absPath,
        relPath,
        ext,
        name: entry.name,
      });
    }
  }

  walk(rootPath);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}
