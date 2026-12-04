import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { analyzeProject } from "../analyzer";
import type { DiagnosticItem, ProjectGraph } from "../shared/graphTypes";
import { GraphPanel } from "./graphPanel";
import {
  DiagnosticsTreeProvider,
  OverviewTreeProvider,
} from "./sidebarProvider";

let targetRootPath: string | null = null;
let currentGraph: ProjectGraph | null = null;
let debounceTimer: ReturnType<typeof setTimeout> | undefined;

function detectDefaultWorkspaceRoot(): string | null {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return null;
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }

  // In multi-root workspaces, prefer a folder containing frontend/backend or docker-compose.yml
  for (const folder of folders) {
    const p = folder.uri.fsPath;
    if (
      fs.existsSync(path.join(p, "docker-compose.yml")) ||
      fs.existsSync(path.join(p, "frontend")) ||
      fs.existsSync(path.join(p, "backend"))
    ) {
      return p;
    }
  }
  return folders[0].uri.fsPath;
}

async function openFileAtLocation(
  filePath: string,
  line = 1
): Promise<void> {
  try {
    const uri = vscode.Uri.file(filePath);
    const doc = await vscode.workspace.openTextDocument(uri);
    const editor = await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.One,
      preserveFocus: false,
    });
    const zeroLine = Math.max(0, line - 1);
    const pos = new vscode.Position(zeroLine, 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(
      new vscode.Range(pos, pos),
      vscode.TextEditorRevealType.InCenter
    );
  } catch (err) {
    vscode.window.showErrorMessage(
      `Could not open ${filePath}: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

export function activate(context: vscode.ExtensionContext): void {
  const overviewProvider = new OverviewTreeProvider();
  const diagnosticsProvider = new DiagnosticsTreeProvider();

  context.subscriptions.push(
    vscode.window.registerTreeDataProvider(
      "codeExplorer.overview",
      overviewProvider
    ),
    vscode.window.registerTreeDataProvider(
      "codeExplorer.diagnostics",
      diagnosticsProvider
    )
  );

  const runAnalysis = async (incremental: boolean): Promise<void> => {
    if (!targetRootPath) {
      targetRootPath = detectDefaultWorkspaceRoot();
    }
    if (!targetRootPath) {
      overviewProvider.update(null, null);
      diagnosticsProvider.update(null);
      return;
    }

    try {
      const graph = await analyzeProject(targetRootPath);
      currentGraph = graph;
      overviewProvider.update(targetRootPath, graph);
      diagnosticsProvider.update(graph);
      if (GraphPanel.currentPanel) {
        GraphPanel.currentPanel.sendGraph(graph, incremental);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      vscode.window.showErrorMessage(`Visual Code Explorer analysis failed: ${msg}`);
    }
  };

  const scheduleIncrementalRefresh = (changedPath?: string) => {
    if (
      changedPath &&
      targetRootPath &&
      !changedPath.startsWith(targetRootPath)
    ) {
      return;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      void runAnalysis(true);
    }, 280);
  };

  const getActiveFilePath = (): string | null => {
    const active = vscode.window.activeTextEditor?.document.uri;
    return active?.scheme === "file" ? active.fsPath : null;
  };

  const panelCallbacks = {
    onRequestRefresh: () => void runAnalysis(true),
    onOpenLocation: (filePath: string, line?: number) =>
      void openFileAtLocation(filePath, line),
    getCurrentGraph: () => currentGraph,
    getActiveFilePath,
  };

  // Command: Open Architecture Graph (supports Explorer folder context menu URI!)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeExplorer.openGraph",
      async (resourceUri?: vscode.Uri) => {
        if (resourceUri && resourceUri.scheme === "file") {
          const stat = fs.existsSync(resourceUri.fsPath)
            ? fs.statSync(resourceUri.fsPath)
            : null;
          if (stat?.isDirectory()) {
            targetRootPath = resourceUri.fsPath;
          } else if (stat?.isFile()) {
            const wsFolder = vscode.workspace.getWorkspaceFolder(resourceUri);
            if (wsFolder) {
              targetRootPath = wsFolder.uri.fsPath;
            }
          }
        }

        if (!targetRootPath) {
          targetRootPath = detectDefaultWorkspaceRoot();
        }
        if (!targetRootPath) {
          const picked = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            openLabel: "Analyze Folder",
          });
          if (!picked || picked.length === 0) {
            return;
          }
          targetRootPath = picked[0].fsPath;
        }

        const panel = GraphPanel.createOrShow(
          context.extensionUri,
          panelCallbacks,
          path.basename(targetRootPath)
        );
        await runAnalysis(false);
        panel.sendActiveFile(getActiveFilePath());
      }
    )
  );

  // Command: Refresh Analysis
  context.subscriptions.push(
    vscode.commands.registerCommand("codeExplorer.refresh", async () => {
      await runAnalysis(true);
    })
  );

  // Command: Select Target Project Folder
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeExplorer.selectWorkspace",
      async () => {
        const folders = vscode.workspace.workspaceFolders ?? [];
        const picks: (vscode.QuickPickItem & { fsPath?: string })[] =
          folders.map((f) => ({
            label: `$(folder) ${f.name}`,
            description: f.uri.fsPath,
            fsPath: f.uri.fsPath,
          }));
        picks.push({
          label: "$(folder-opened) Browse for another folder...",
          description: "Pick any directory on disk",
        });

        const selected = await vscode.window.showQuickPick(picks, {
          placeHolder: "Select project folder to visualize in Visual Code Explorer",
        });
        if (!selected) {
          return;
        }

        if (selected.fsPath) {
          targetRootPath = selected.fsPath;
        } else {
          const chosen = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            openLabel: "Select Project Folder",
          });
          if (!chosen || chosen.length === 0) {
            return;
          }
          targetRootPath = chosen[0].fsPath;
        }

        await runAnalysis(false);
      }
    )
  );

  // Command: Reveal Active File in Graph
  context.subscriptions.push(
    vscode.commands.registerCommand("codeExplorer.focusFile", async () => {
      const activeFile = getActiveFilePath();
      if (!activeFile) {
        return;
      }
      if (!GraphPanel.currentPanel) {
        await vscode.commands.executeCommand("codeExplorer.openGraph");
      }
      if (currentGraph) {
        const match = currentGraph.nodes.find(
          (n) => n.kind === "file" && n.location?.filePath === activeFile
        );
        if (match && GraphPanel.currentPanel) {
          GraphPanel.currentPanel.focusNode(match.id);
        }
      }
    })
  );

  // Internal command: Open Diagnostic from Sidebar
  context.subscriptions.push(
    vscode.commands.registerCommand(
      "codeExplorer.openDiagnostic",
      async (diag: DiagnosticItem) => {
        if (diag.location) {
          await openFileAtLocation(diag.location.filePath, diag.location.line);
        }
        if (diag.nodeId && GraphPanel.currentPanel) {
          GraphPanel.currentPanel.focusNode(diag.nodeId);
        }
      }
    )
  );

  // Live update on file save & filesystem changes
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (doc.uri.scheme === "file") {
        scheduleIncrementalRefresh(doc.uri.fsPath);
      }
    }),
    vscode.workspace.onDidCreateFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.fsPath);
    }),
    vscode.workspace.onDidDeleteFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.fsPath);
    }),
    vscode.workspace.onDidRenameFiles((e) => {
      scheduleIncrementalRefresh(e.files[0]?.newUri.fsPath);
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      const fp =
        editor?.document.uri.scheme === "file"
          ? editor.document.uri.fsPath
          : null;
      GraphPanel.currentPanel?.sendActiveFile(fp);
    })
  );

  // Initial background analysis so the Activity Bar sidebar populates immediately
  targetRootPath = detectDefaultWorkspaceRoot();
  if (targetRootPath) {
    void runAnalysis(false);
  }
}

export function deactivate(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
  }
}
