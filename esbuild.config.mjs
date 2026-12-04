import * as esbuild from "esbuild";

const isWatch = process.argv.includes("--watch");
const isTest = process.argv.includes("--test");

/** @type {esbuild.BuildOptions} */
const extensionConfig = {
  entryPoints: ["src/extension/extension.ts"],
  bundle: true,
  outfile: "dist/extension.js",
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node20",
  minify: !isWatch,
  sourcemap: true,
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const webviewConfig = {
  entryPoints: ["src/webview/index.ts"],
  bundle: true,
  outfile: "dist/webview.js",
  format: "iife",
  platform: "browser",
  target: "es2022",
  minify: !isWatch,
  sourcemap: true,
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const webviewCssConfig = {
  entryPoints: ["src/webview/styles.css"],
  bundle: true,
  outfile: "dist/webview.css",
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const testConfig = {
  entryPoints: ["test/analyzer.test.ts"],
  bundle: true,
  outfile: "dist/test/analyzer.test.cjs",
  format: "cjs",
  platform: "node",
  target: "node20",
  sourcemap: true,
  logLevel: "info",
};

async function main() {
  if (isTest) {
    await esbuild.build(testConfig);
    return;
  }

  if (isWatch) {
    const [extCtx, webCtx, cssCtx] = await Promise.all([
      esbuild.context(extensionConfig),
      esbuild.context(webviewConfig),
      esbuild.context(webviewCssConfig),
    ]);
    await Promise.all([extCtx.watch(), webCtx.watch(), cssCtx.watch()]);
    console.log("Watching Visual Code Explorer extension & webview...");
    return;
  }

  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(webviewConfig),
    esbuild.build(webviewCssConfig),
  ]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
