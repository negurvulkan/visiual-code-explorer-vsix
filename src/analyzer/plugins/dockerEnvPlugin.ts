import * as fs from "node:fs";
import * as yaml from "yaml";
import type { AnalyzerContext, AnalyzerPlugin } from "../types";

const COMPOSE_FILE_RE = /(^|\/)(docker-)?compose\.ya?ml$/i;
const ENV_FILE_RE = /(^|\/)\.env(\.example|\.local)?$/i;

export function dockerServiceNodeId(serviceName: string): string {
  return `docker:${serviceName}`;
}

export function envVarNodeId(varName: string): string {
  return `env:${varName}`;
}

function findLineForPattern(text: string, pattern: RegExp): number {
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (pattern.test(lines[i])) {
      return i + 1;
    }
  }
  return 1;
}

export class DockerAndEnvPlugin implements AnalyzerPlugin {
  readonly name = "docker-and-env-analyzer";

  run(ctx: AnalyzerContext): void {
    // 1. Parse .env / .env.example files
    const envFiles = ctx.files
      .filter((f) => ENV_FILE_RE.test(f.relPath))
      // Prefer .env over .env.example if both exist
      .sort((a, b) => (a.name === ".env" ? -1 : b.name === ".env" ? 1 : 0));

    for (const file of envFiles) {
      let text = "";
      try {
        text = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line || line.startsWith("#")) {
          continue;
        }
        const eqIdx = line.indexOf("=");
        if (eqIdx <= 0) {
          continue;
        }
        const key = line.slice(0, eqIdx).trim();
        if (!/^[A-Z0-9_]+$/.test(key)) {
          continue;
        }
        const rawVal = line.slice(eqIdx + 1).trim();
        const isSensitive = /(PASS|SECRET|TOKEN|KEY|AUTH)/i.test(key);
        const preview = isSensitive
          ? "••••••"
          : rawVal.replace(/^["']|["']$/g, "").slice(0, 40);

        if (!ctx.definedEnvVars.has(key)) {
          ctx.definedEnvVars.set(key, {
            valuePreview: preview,
            location: {
              filePath: file.absPath,
              relativePath: file.relPath,
              line: i + 1,
            },
          });
        }
      }
    }

    // 2. Parse docker-compose.yml
    for (const file of ctx.files) {
      if (!COMPOSE_FILE_RE.test(file.relPath)) {
        continue;
      }
      let raw = "";
      try {
        raw = fs.readFileSync(file.absPath, "utf8");
      } catch {
        continue;
      }

      let parsed: Record<string, unknown>;
      try {
        parsed = (yaml.parse(raw) as Record<string, unknown>) ?? {};
      } catch {
        continue;
      }

      const services = parsed.services as
        | Record<string, Record<string, unknown>>
        | undefined;
      if (!services || typeof services !== "object") {
        continue;
      }

      for (const [svcName, svcCfg] of Object.entries(services)) {
        if (!svcCfg || typeof svcCfg !== "object") {
          continue;
        }
        const svcNodeId = dockerServiceNodeId(svcName);
        const line = findLineForPattern(
          raw,
          new RegExp(`^\\s{2}${svcName}:\\s*$`)
        );

        const ports = Array.isArray(svcCfg.ports)
          ? svcCfg.ports.map(String)
          : [];
        const volumes = Array.isArray(svcCfg.volumes)
          ? svcCfg.volumes.map(String)
          : [];
        const buildDir =
          typeof svcCfg.build === "string"
            ? svcCfg.build
            : typeof (svcCfg.build as Record<string, unknown>)?.context ===
                "string"
              ? String((svcCfg.build as Record<string, unknown>).context)
              : undefined;
        const image =
          typeof svcCfg.image === "string" ? svcCfg.image : undefined;

        ctx.addNode({
          id: svcNodeId,
          label: `Docker: ${svcName}`,
          sublabel: ports.length > 0 ? ports[0] : image || buildDir || "service",
          kind: "docker-service",
          layer: "infra",
          role: "container",
          location: {
            filePath: file.absPath,
            relativePath: file.relPath,
            line,
          },
          symbols: [],
          externalImports: [],
          envVars: [],
          metadata: {
            serviceName: svcName,
            containerName:
              typeof svcCfg.container_name === "string"
                ? svcCfg.container_name
                : undefined,
            image,
            build: buildDir,
            ports,
            volumes,
          },
        });

        // depends_on links
        const deps: string[] = [];
        if (Array.isArray(svcCfg.depends_on)) {
          deps.push(...svcCfg.depends_on.map(String));
        } else if (
          svcCfg.depends_on &&
          typeof svcCfg.depends_on === "object"
        ) {
          deps.push(...Object.keys(svcCfg.depends_on));
        }
        for (const dep of deps) {
          ctx.addEdge({
            id: `edge:docker-dep:${svcNodeId}->${dockerServiceNodeId(dep)}`,
            source: svcNodeId,
            target: dockerServiceNodeId(dep),
            kind: "docker-link",
            label: "depends_on",
            line,
          });
        }

        // Track ${VAR} references inside docker-compose service config
        const svcYamlStr = JSON.stringify(svcCfg);
        const varRefRe = /\$\{([A-Z0-9_]+)(?::-[^}]*)?\}/g;
        let m: RegExpExecArray | null;
        const svcEnvSeen = new Set<string>();
        while ((m = varRefRe.exec(svcYamlStr)) !== null) {
          const envKey = m[1];
          if (!svcEnvSeen.has(envKey)) {
            svcEnvSeen.add(envKey);
            ctx.usedEnvVars.push({
              name: envKey,
              sourceNodeId: svcNodeId,
              location: {
                filePath: file.absPath,
                relativePath: file.relPath,
                line,
              },
            });
          }
        }

        // Link Docker service to hosted code/database anchor nodes
        if (buildDir) {
          const normBuild = buildDir.replace(/^\.\//, "").replace(/\/$/, "");
          const matchingAnchor = Array.from(ctx.nodes.values()).find(
            (n) =>
              n.kind === "file" &&
              n.location?.relativePath.startsWith(`${normBuild}/`) &&
              (n.role === "entry" ||
                n.role === "server" ||
                n.role === "app" ||
                n.label === "App.tsx")
          );
          if (matchingAnchor) {
            ctx.addEdge({
              id: `edge:docker-hosts:${svcNodeId}->${matchingAnchor.id}`,
              source: svcNodeId,
              target: matchingAnchor.id,
              kind: "docker-link",
              label: "hosts",
              line,
            });
          }
        }

        if (image && /postgres|mysql|mariadb|mongo|redis/i.test(image)) {
          for (const tbl of ctx.dbTables.values()) {
            ctx.addEdge({
              id: `edge:docker-db:${svcNodeId}->${tbl.nodeId}`,
              source: svcNodeId,
              target: tbl.nodeId,
              kind: "docker-link",
              label: "stores",
              line,
            });
          }
        }
      }
    }

    // 3. Create Env Var nodes and wire env-use edges
    const allEnvNames = new Set<string>([
      ...ctx.definedEnvVars.keys(),
      ...ctx.usedEnvVars.map((u) => u.name),
    ]);

    for (const envName of allEnvNames) {
      // Skip noisy built-in Node/Vite env keys unless explicitly in .env
      if (
        !ctx.definedEnvVars.has(envName) &&
        /^(NODE_ENV|MODE|DEV|PROD|SSR|BASE_URL|PATH|HOME)$/.test(envName)
      ) {
        continue;
      }

      const def = ctx.definedEnvVars.get(envName);
      const nodeId = envVarNodeId(envName);

      ctx.addNode({
        id: nodeId,
        label: envName,
        sublabel: def ? `.env (${def.valuePreview || "set"})` : "env (missing)",
        kind: "env-var",
        layer: "infra",
        role: "env",
        location: def?.location,
        symbols: [],
        externalImports: [],
        envVars: [],
        metadata: {
          defined: Boolean(def),
          sourceFile: def?.location.relativePath,
          valuePreview: def?.valuePreview,
        },
      });
    }

    for (const usage of ctx.usedEnvVars) {
      const targetId = envVarNodeId(usage.name);
      if (!ctx.nodes.has(targetId)) {
        continue;
      }
      ctx.addEdge({
        id: `edge:env:${usage.sourceNodeId}->${targetId}`,
        source: usage.sourceNodeId,
        target: targetId,
        kind: "env-use",
        label: "reads",
        line: usage.location.line,
      });
    }
  }
}
