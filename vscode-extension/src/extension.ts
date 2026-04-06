import * as path from "path";
import * as fs from "fs";
import * as os from "os";
import * as cp from "child_process";

import {
  workspace,
  window,
  commands,
  ExtensionContext,
  StatusBarAlignment,
  StatusBarItem,
  Uri,
  OutputChannel,
} from "vscode";

import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
  RevealOutputChannelOn,
  State,
} from "vscode-languageclient/node";

// ─── Constants ───────────────────────────────────────────────────────────────

const EXTENSION_ID = "rubyLsp";
const CLIENT_NAME = "Ruby LSP";
const SOLARGRAPH_TARGET_VERSION = "0.48.0";

// ─── Module state ────────────────────────────────────────────────────────────

let client: LanguageClient | undefined;
let statusBar: StatusBarItem | undefined;
let outputChannel: OutputChannel | undefined;

// ─── Activation ──────────────────────────────────────────────────────────────

export async function activate(context: ExtensionContext): Promise<void> {
  outputChannel = window.createOutputChannel(CLIENT_NAME);
  context.subscriptions.push(outputChannel);

  statusBar = window.createStatusBarItem(StatusBarAlignment.Right, 100);
  statusBar.command = "rubyLsp.showOutput";
  context.subscriptions.push(statusBar);

  // Register commands.
  context.subscriptions.push(
    commands.registerCommand("rubyLsp.restartServer", () => restartServer(context)),
    commands.registerCommand("rubyLsp.showOutput", () => outputChannel?.show()),
    commands.registerCommand("rubyLsp.installSolargraph", () => installSolargraph(context)),
    commands.registerCommand("rubyLsp.serverVersion", () => showServerVersion()),
  );

  await startServer(context);
}

export async function deactivate(): Promise<void> {
  await stopServer();
}

// ─── Server lifecycle ────────────────────────────────────────────────────────

async function startServer(context: ExtensionContext): Promise<void> {
  const cfg = getConfig();
  const serverBin = resolveServerBinary(context, cfg.serverPath);

  if (!serverBin) {
    window.showErrorMessage(
      "ruby-lsp: server binary not found. Please build it with `make build` or set `rubyLsp.serverPath`.",
    );
    return;
  }

  log(`Using server binary: ${serverBin}`);

  const args = buildServerArgs(cfg);

  // ruby-lsp itself manages Solargraph installation on start.
  // We pass --install so it auto-installs if missing.
  if (cfg.autoInstall) {
    args.push("--install");
  }

  const serverOptions: ServerOptions = {
    command: serverBin,
    args,
    transport: TransportKind.stdio,
    options: {
      env: buildEnv(cfg),
      cwd: workspaceRoot(),
    },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file", language: "ruby" },
      { scheme: "untitled", language: "ruby" },
    ],
    synchronize: {
      fileEvents: workspace.createFileSystemWatcher("**/*.rb"),
    },
    outputChannel,
    revealOutputChannelOn: RevealOutputChannelOn.Error,
    initializationOptions: buildInitOptions(cfg),
    middleware: {
      // Filter out Solargraph's "registerCapability" spam in older versions.
      handleDiagnostics(uri, diagnostics, next) {
        if (!cfg.diagnosticsEnabled) {
          return;
        }
        next(uri, diagnostics);
      },
    },
  };

  client = new LanguageClient(
    EXTENSION_ID,
    CLIENT_NAME,
    serverOptions,
    clientOptions,
  );

  client.onDidChangeState((e) => {
    updateStatusBar(e.newState);
  });

  setStatusBar("starting", "$(sync~spin) Ruby LSP starting…");

  try {
    await client.start();
    log("Language client started");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`Failed to start: ${msg}`);
    window.showErrorMessage(`ruby-lsp failed to start: ${msg}`);
    setStatusBar("error", "$(error) Ruby LSP");
  }
}

async function stopServer(): Promise<void> {
  if (client) {
    await client.stop();
    client = undefined;
  }
}

async function restartServer(context: ExtensionContext): Promise<void> {
  log("Restarting server…");
  setStatusBar("starting", "$(sync~spin) Ruby LSP restarting…");
  await stopServer();
  await startServer(context);
}

// ─── Server binary resolution ────────────────────────────────────────────────

function resolveServerBinary(context: ExtensionContext, configured: string): string | undefined {
  if (configured && fs.existsSync(configured)) {
    return configured;
  }

  // Look for a pre-built binary shipped inside the extension.
  const platform = platformBinaryName();
  const bundled = context.asAbsolutePath(path.join("bin", platform));
  if (fs.existsSync(bundled)) {
    return bundled;
  }

  // Fall back to PATH.
  return which("ruby-lsp");
}

function platformBinaryName(): string {
  const p = os.platform();
  const a = os.arch();
  const ext = p === "win32" ? ".exe" : "";
  // Convention: bin/ruby-lsp-linux-amd64, ruby-lsp-darwin-arm64, etc.
  const archMap: Record<string, string> = { x64: "amd64", arm64: "arm64", ia32: "386" };
  return `ruby-lsp-${p}-${archMap[a] ?? a}${ext}`;
}

function which(name: string): string | undefined {
  try {
    const result = cp.execSync(`which ${name} 2>/dev/null || where ${name} 2>NUL`, {
      encoding: "utf8",
    }).trim().split("\n")[0];
    if (result && fs.existsSync(result)) {
      return result;
    }
  } catch {
    // Not found.
  }
  return undefined;
}

// ─── Argument / environment builders ────────────────────────────────────────

interface Config {
  serverPath: string;
  rubyPath: string;
  bundlerEnabled: boolean;
  autoInstall: boolean;
  diagnosticsEnabled: boolean;
  formattingEnabled: boolean;
  logLevel: string;
}

function getConfig(): Config {
  const cfg = workspace.getConfiguration(EXTENSION_ID);
  return {
    serverPath:         cfg.get<string>("serverPath", ""),
    rubyPath:           cfg.get<string>("ruby.path", ""),
    bundlerEnabled:     cfg.get<boolean>("bundler.enabled", false),
    autoInstall:        cfg.get<boolean>("solargraph.autoInstall", true),
    diagnosticsEnabled: cfg.get<boolean>("diagnostics.enabled", true),
    formattingEnabled:  cfg.get<boolean>("formatting.enabled", true),
    logLevel:           cfg.get<string>("log.level", "info"),
  };
}

function buildServerArgs(cfg: Config): string[] {
  const args: string[] = [];

  if (cfg.rubyPath) {
    args.push(`--ruby=${cfg.rubyPath}`);
  }
  if (cfg.bundlerEnabled) {
    args.push("--bundler");
  }
  const root = workspaceRoot();
  if (root) {
    args.push(`--workspace=${root}`);
  }
  return args;
}

function buildEnv(cfg: Config): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  if (cfg.logLevel === "debug") {
    env["RUBY_LSP_LOG_LEVEL"] = "debug";
  }

  // Ensure Bundler picks up the workspace's Gemfile.
  const root = workspaceRoot();
  if (root) {
    env["BUNDLE_GEMFILE"] = path.join(root, "Gemfile");
  }

  return env;
}

function buildInitOptions(cfg: Config): Record<string, unknown> {
  return {
    diagnostics: cfg.diagnosticsEnabled,
    formatting:  cfg.formattingEnabled,
    // Pass the target Solargraph version so the server can verify.
    solargraphVersion: SOLARGRAPH_TARGET_VERSION,
  };
}

// ─── Solargraph installation helper ──────────────────────────────────────────

async function installSolargraph(context: ExtensionContext): Promise<void> {
  const cfg = getConfig();
  const ruby = cfg.rubyPath || "ruby";
  const gem  = cfg.bundlerEnabled ? "bundle" : "gem";

  const answer = await window.showInformationMessage(
    `Install Solargraph ${SOLARGRAPH_TARGET_VERSION} (Ruby 2.6.6 compatible)?`,
    "Install",
    "Cancel",
  );
  if (answer !== "Install") {
    return;
  }

  const terminal = window.createTerminal("Ruby LSP: Install Solargraph");
  context.subscriptions.push(terminal);

  if (cfg.bundlerEnabled) {
    terminal.sendText(
      `bundle add solargraph --version "~> ${SOLARGRAPH_TARGET_VERSION}" && bundle install`,
    );
  } else {
    terminal.sendText(
      `${gem} install solargraph --version ${SOLARGRAPH_TARGET_VERSION} --no-document`,
    );
  }
  terminal.show();

  window.showInformationMessage(
    "Once installation completes, run \"Ruby LSP: Restart Server\" to activate.",
  );
}

// ─── Version command ──────────────────────────────────────────────────────────

async function showServerVersion(): Promise<void> {
  if (!client || client.state !== State.Running) {
    window.showInformationMessage("ruby-lsp server is not running.");
    return;
  }
  const info = (client as any).initializeResult?.serverInfo as
    | { name?: string; version?: string }
    | undefined;

  if (info) {
    window.showInformationMessage(`${info.name ?? "ruby-lsp"} ${info.version ?? "(unknown)"}`);
  } else {
    window.showInformationMessage("ruby-lsp server running (version info unavailable).");
  }
}

// ─── Status bar helpers ───────────────────────────────────────────────────────

function updateStatusBar(state: State): void {
  switch (state) {
    case State.Starting:
      setStatusBar("starting", "$(sync~spin) Ruby LSP");
      break;
    case State.Running:
      setStatusBar("running", "$(ruby) Ruby LSP");
      break;
    case State.Stopped:
      setStatusBar("stopped", "$(warning) Ruby LSP");
      break;
  }
}

function setStatusBar(kind: "starting" | "running" | "error" | "stopped", text: string): void {
  if (!statusBar) {
    return;
  }
  statusBar.text = text;
  statusBar.tooltip =
    kind === "running" ? "Ruby LSP is active" :
    kind === "error"   ? "Ruby LSP encountered an error — click to view output" :
    kind === "stopped" ? "Ruby LSP stopped — click to view output" :
                         "Ruby LSP is starting…";
  statusBar.backgroundColor = undefined;
  statusBar.show();
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function workspaceRoot(): string | undefined {
  return workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function log(message: string): void {
  outputChannel?.appendLine(`[ruby-lsp] ${message}`);
}
