import * as path from "node:path";
import * as vscode from "vscode";
import type { DiagnosticItem, ProjectGraph } from "../shared/graphTypes";

class ExplorerTreeItem extends vscode.TreeItem {
  constructor(
    label: string,
    collapsibleState: vscode.TreeItemCollapsibleState,
    public readonly children?: ExplorerTreeItem[],
    options?: {
      description?: string;
      tooltip?: string;
      icon?: vscode.ThemeIcon;
      command?: vscode.Command;
    }
  ) {
    super(label, collapsibleState);
    this.description = options?.description;
    this.tooltip = options?.tooltip;
    this.iconPath = options?.icon;
    this.command = options?.command;
  }
}

export class OverviewTreeProvider
  implements vscode.TreeDataProvider<ExplorerTreeItem>
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    ExplorerTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private graph: ProjectGraph | null = null;
  private targetRoot: string | null = null;

  update(targetRoot: string | null, graph: ProjectGraph | null): void {
    this.targetRoot = targetRoot;
    this.graph = graph;
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ExplorerTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ExplorerTreeItem): ExplorerTreeItem[] {
    if (element) {
      return element.children ?? [];
    }

    const items: ExplorerTreeItem[] = [];

    items.push(
      new ExplorerTreeItem(
        "Open Architecture Graph",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: "Launch interactive view",
          icon: new vscode.ThemeIcon("type-hierarchy"),
          command: {
            command: "codeExplorer.openGraph",
            title: "Open Architecture Graph",
          },
        }
      )
    );

    items.push(
      new ExplorerTreeItem(
        "Target Project",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: this.targetRoot
            ? path.basename(this.targetRoot)
            : "None selected",
          tooltip: this.targetRoot ?? "Click to choose a project folder",
          icon: new vscode.ThemeIcon("folder-opened"),
          command: {
            command: "codeExplorer.selectWorkspace",
            title: "Select Target Project Folder",
          },
        }
      )
    );

    if (!this.graph) {
      items.push(
        new ExplorerTreeItem(
          "No project analyzed yet",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          {
            icon: new vscode.ThemeIcon("info"),
          }
        )
      );
      return items;
    }

    const s = this.graph.stats;
    const summaryChildren: ExplorerTreeItem[] = [
      new ExplorerTreeItem(
        "Frontend Modules",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: String(s.frontendFiles),
          icon: new vscode.ThemeIcon("browser"),
        }
      ),
      new ExplorerTreeItem(
        "Backend Modules",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: String(s.backendFiles),
          icon: new vscode.ThemeIcon("server"),
        }
      ),
      new ExplorerTreeItem(
        "API Endpoints / Calls",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: `${s.apiEndpoints} routes · ${s.apiCalls} calls`,
          icon: new vscode.ThemeIcon("plug"),
        }
      ),
      new ExplorerTreeItem(
        "Database Tables",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: String(s.dbTables),
          icon: new vscode.ThemeIcon("database"),
        }
      ),
      new ExplorerTreeItem(
        "Docker Services",
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: String(s.dockerServices),
          icon: new vscode.ThemeIcon("vm"),
        }
      ),
    ];

    items.push(
      new ExplorerTreeItem(
        "Project Summary",
        vscode.TreeItemCollapsibleState.Expanded,
        summaryChildren,
        {
          description: `${s.totalFiles} files`,
          icon: new vscode.ThemeIcon("graph"),
        }
      )
    );

    return items;
  }
}

export class DiagnosticsTreeProvider
  implements vscode.TreeDataProvider<ExplorerTreeItem>
{
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<
    ExplorerTreeItem | undefined | void
  >();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private diagnostics: DiagnosticItem[] = [];

  update(graph: ProjectGraph | null): void {
    this.diagnostics = graph?.diagnostics ?? [];
    this._onDidChangeTreeData.fire();
  }

  getTreeItem(element: ExplorerTreeItem): vscode.TreeItem {
    return element;
  }

  getChildren(element?: ExplorerTreeItem): ExplorerTreeItem[] {
    if (element) {
      return element.children ?? [];
    }

    if (this.diagnostics.length === 0) {
      return [
        new ExplorerTreeItem(
          "No loose ends detected",
          vscode.TreeItemCollapsibleState.None,
          undefined,
          {
            icon: new vscode.ThemeIcon("pass"),
          }
        ),
      ];
    }

    return this.diagnostics.map((d) => {
      const icon =
        d.severity === "error"
          ? new vscode.ThemeIcon(
              "error",
              new vscode.ThemeColor("list.errorForeground")
            )
          : d.severity === "warning"
            ? new vscode.ThemeIcon(
                "warning",
                new vscode.ThemeColor("list.warningForeground")
              )
            : new vscode.ThemeIcon("info");

      const locLabel = d.location
        ? `${d.location.relativePath}:${d.location.line}`
        : undefined;

      return new ExplorerTreeItem(
        d.title,
        vscode.TreeItemCollapsibleState.None,
        undefined,
        {
          description: locLabel,
          tooltip: d.message,
          icon,
          command: {
            command: "codeExplorer.openDiagnostic",
            title: "Inspect Diagnostic",
            arguments: [d],
          },
        }
      );
    });
  }
}
