import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import type {
  ExtensionToWebviewMessage,
  ProjectGraph,
  WebviewToExtensionMessage,
} from "../shared/graphTypes";

export interface GraphPanelCallbacks {
  onRequestRefresh: () => void;
  onOpenLocation: (filePath: string, line?: number) => void;
  getCurrentGraph: () => ProjectGraph | null;
  getActiveFilePath: () => string | null;
}

export class GraphPanel {
  public static currentPanel: GraphPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly extensionUri: vscode.Uri;
  private readonly callbacks: GraphPanelCallbacks;
  private readonly disposables: vscode.Disposable[] = [];
  private isReady = false;

  public static createOrShow(
    extensionUri: vscode.Uri,
    callbacks: GraphPanelCallbacks,
    projectName?: string
  ): GraphPanel {
    const column =
      vscode.window.activeTextEditor?.viewColumn === vscode.ViewColumn.One
        ? vscode.ViewColumn.Beside
        : vscode.ViewColumn.Active;

    if (GraphPanel.currentPanel) {
      GraphPanel.currentPanel.panel.reveal(column);
      if (projectName) {
        GraphPanel.currentPanel.panel.title = `Visual Code Explorer: ${projectName}`;
      }
      return GraphPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      "codeExplorerGraph",
      projectName
        ? `Visual Code Explorer: ${projectName}`
        : "Visual Code Explorer",
      column,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      }
    );

    GraphPanel.currentPanel = new GraphPanel(panel, extensionUri, callbacks);
    return GraphPanel.currentPanel;
  }

  private constructor(
    panel: vscode.WebviewPanel,
    extensionUri: vscode.Uri,
    callbacks: GraphPanelCallbacks
  ) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.callbacks = callbacks;

    this.panel.webview.html = this.buildHtml(this.panel.webview);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async (msg: WebviewToExtensionMessage) => {
        switch (msg.type) {
          case "ready": {
            this.isReady = true;
            const graph = this.callbacks.getCurrentGraph();
            if (graph) {
              this.sendGraph(graph, false);
            }
            this.sendActiveFile(this.callbacks.getActiveFilePath());
            break;
          }
          case "openLocation": {
            this.callbacks.onOpenLocation(msg.filePath, msg.line);
            break;
          }
          case "requestRefresh": {
            this.callbacks.onRequestRefresh();
            break;
          }
          case "exportFile": {
            await this.handleExport(msg.format, msg.content, msg.suggestedName);
            break;
          }
        }
      },
      null,
      this.disposables
    );
  }

  public postMessage(msg: ExtensionToWebviewMessage): void {
    if (!this.isReady) {
      return;
    }
    void this.panel.webview.postMessage(msg);
  }

  public sendGraph(graph: ProjectGraph, incremental: boolean): void {
    this.panel.title = `Visual Code Explorer: ${graph.projectName}`;
    this.postMessage({ type: "graphData", graph, incremental });
  }

  public sendActiveFile(filePath: string | null): void {
    this.postMessage({ type: "activeFileChanged", filePath });
  }

  public focusNode(nodeId: string): void {
    this.postMessage({ type: "focusNode", nodeId });
  }

  private async handleExport(
    format: "png" | "svg" | "mermaid",
    content: string,
    suggestedName: string
  ): Promise<void> {
    const extMap = {
      png: { "PNG Image": ["png"] },
      svg: { "SVG Vector Image": ["svg"] },
      mermaid: { "Mermaid Diagram": ["mmd", "md"] },
    };

    const graph = this.callbacks.getCurrentGraph();
    const defaultDir = graph?.rootPath
      ? vscode.Uri.file(path.join(graph.rootPath, suggestedName))
      : undefined;

    const targetUri = await vscode.window.showSaveDialog({
      defaultUri: defaultDir,
      filters: extMap[format],
      saveLabel: `Export ${format.toUpperCase()}`,
    });

    if (!targetUri) {
      return;
    }

    try {
      if (format === "png") {
        const base64 = content.replace(/^data:image\/png;base64,/, "");
        fs.writeFileSync(targetUri.fsPath, Buffer.from(base64, "base64"));
      } else {
        fs.writeFileSync(targetUri.fsPath, content, "utf8");
      }
      vscode.window.showInformationMessage(
        `Exported graph to ${path.basename(targetUri.fsPath)}`
      );
    } catch (err) {
      vscode.window.showErrorMessage(
        `Failed to export graph: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private buildHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.js")
    );
    const styleUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, "dist", "webview.css")
    );
    const nonce = crypto.randomBytes(16).toString("hex");

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <title>Visual Code Explorer</title>
  <link rel="stylesheet" href="${styleUri}" />
</head>
<body>
  <div id="app">
    <div id="canvas-container">
      <canvas id="graph-canvas"></canvas>
      <div id="hud-top-left"></div>
      <div id="hud-bottom-left"></div>
      <div id="hud-bottom-right"></div>
    </div>
    <aside id="inspector" class="inspector collapsed"></aside>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  public dispose(): void {
    GraphPanel.currentPanel = undefined;
    while (this.disposables.length > 0) {
      this.disposables.pop()?.dispose();
    }
  }
}
