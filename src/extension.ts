/**
 * Ruby LSP — VS Code extension
 *
 * Directly launches `solargraph stdio` as the language server.
 * No Go binary, no proxy layer — just TypeScript + Solargraph.
 *
 * Launch order:
 *  1. `bundle exec solargraph stdio`  (if rubyLsp.bundler.enabled = true)
 *  2. `solargraph stdio`              (global gem on PATH — the common case)
 *  3. Asks Ruby for the gem bin dir as a fallback
 */

import * as path from "path";
import * as fs   from "fs";
import * as cp   from "child_process";
import * as os   from "os";

import {
  workspace,
  window,
  commands,
  ExtensionContext,
  StatusBarAlignment,
  StatusBarItem,
  OutputChannel,
} from "vscode";

import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
  RevealOutputChannelOn,
  State,
  Executable,
} from "vscode-languageclient/node";

// ─── Constants ────────────────────────────────────────────────────────────────

const EXT_ID   = "rubyLsp";
const EXT_NAME = "Ruby LSP";
// Last Solargraph version that installs cleanly on Ruby 2.6.6.
// 0.49+ pulls rubocop 1.86 → prism → requires Ruby 2.7.
const SOLARGRAPH_VERSION = "0.48.0";

// ─── State ───────────────────────────────────────────────────────────────────

let client:    LanguageClient | undefined;
let statusBar: StatusBarItem  | undefined;
let out:       OutputChannel  | undefined;

// ─── Activation ──────────────────────────────────────────────────────────────

export async function activate(context: ExtensionContext): Promise<void> {
  out = window.createOutputChannel(EXT_NAME);
  context.subscriptions.push(out);

  statusBar = window.createStatusBarItem(StatusBarAlignment.Right, 100);
  statusBar.command = "rubyLsp.showOutput";
  context.subscriptions.push(statusBar);

  context.subscriptions.push(
    commands.registerCommand("rubyLsp.restartServer",     () => restart(context)),
    commands.registerCommand("rubyLsp.showOutput",        () => out?.show()),
    commands.registerCommand("rubyLsp.installSolargraph", () => installSolargraph()),
    commands.registerCommand("rubyLsp.serverVersion",     () => showVersion()),
  );

  await start(context);
}

export async function deactivate(): Promise<void> {
  await stop();
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

async function start(_context: ExtensionContext): Promise<void> {
  const exec = resolveServer();

  if (!exec) {
    setBar("error", "$(error) Ruby LSP");
    const choice = await window.showErrorMessage(
      `Ruby LSP: \`solargraph\` not found. ` +
      `Install it with: gem install solargraph --version ${SOLARGRAPH_VERSION} --conservative --no-document`,
      "Install Now",
      "Show Output",
    );
    if (choice === "Install Now") { installSolargraph(); }
    if (choice === "Show Output") { out?.show(); }
    return;
  }

  log(`Launching: ${exec.command} ${(exec.args ?? []).join(" ")}`);

  const serverOptions: ServerOptions = { run: exec, debug: exec };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: "file",     language: "ruby" },
      { scheme: "untitled", language: "ruby" },
    ],
    synchronize: {
      fileEvents: workspace.createFileSystemWatcher("**/*.rb"),
    },
    outputChannel: out,
    revealOutputChannelOn: RevealOutputChannelOn.Error,
    initializationOptions: {
      diagnostics: cfg("diagnostics.enabled", true),
      formatting:  cfg("formatting.enabled",  true),
      completion:  true,
      hover:       true,
      checkGemVersion: false,
    },
  };

  client = new LanguageClient(EXT_ID, EXT_NAME, serverOptions, clientOptions);
  client.onDidChangeState(e => {
    if      (e.newState === State.Starting) { setBar("spin",    "$(sync~spin) Ruby LSP"); }
    else if (e.newState === State.Running)  { setBar("ok",      "$(ruby) Ruby LSP"); }
    else                                    { setBar("stopped", "$(warning) Ruby LSP"); }
  });

  setBar("spin", "$(sync~spin) Ruby LSP starting…");
  try {
    await client.start();
    log("Language client started.");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log(`ERROR: ${msg}`);
    setBar("error", "$(error) Ruby LSP");
    window.showErrorMessage(`Ruby LSP failed to start: ${msg}`);
  }
}

async function stop(): Promise<void> {
  if (client) { await client.stop(); client = undefined; }
}

async function restart(context: ExtensionContext): Promise<void> {
  log("Restarting…");
  await stop();
  await start(context);
}

// ─── Server resolution ────────────────────────────────────────────────────────

function resolveServer(): Executable | undefined {
  const env  = buildEnv();
  const root = workspaceRoot();

  // 1. Bundler mode — `bundle exec solargraph stdio`.
  if (cfg<boolean>("bundler.enabled", false)) {
    const bundle = which("bundle");
    if (bundle) {
      log("Mode: bundle exec solargraph stdio");
      return { command: bundle, args: ["exec", "solargraph", "stdio"],
               transport: TransportKind.stdio, options: { env, cwd: root } };
    }
    window.showWarningMessage("Ruby LSP: `bundle` not found, falling back to global solargraph.");
  }

  // 2. Global solargraph on PATH.
  const sg = findSolargraph();
  if (sg) {
    log(`Mode: ${sg} stdio`);
    return { command: sg, args: ["stdio"],
             transport: TransportKind.stdio, options: { env, cwd: root } };
  }

  return undefined;
}

// ─── Solargraph discovery ─────────────────────────────────────────────────────

function findSolargraph(): string | undefined {
  // Fast path: solargraph is already on PATH.
  const onPath = which("solargraph");
  if (onPath) { return onPath; }

  // Slow path: ask the configured (or detected) ruby where its gem bins live.
  const ruby = cfg<string>("ruby.path", "") || which("ruby") || "ruby";
  try {
    const bindir = cp.execSync(
      `"${ruby}" -e "require 'rubygems'; puts Gem.bindir"`,
      { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    const sg = path.join(bindir, "solargraph");
    if (fs.existsSync(sg))           { return sg; }
    if (fs.existsSync(sg + ".cmd"))  { return sg + ".cmd"; }  // Windows
    if (fs.existsSync(sg + ".bat"))  { return sg + ".bat"; }  // Windows (older)
  } catch {
    /* ruby not available or gem query failed */
  }
  return undefined;
}

// ─── Install helper ───────────────────────────────────────────────────────────

function installSolargraph(): void {
  const term = window.createTerminal("Ruby LSP: Install Solargraph");

  if (cfg<boolean>("bundler.enabled", false)) {
    term.sendText(
      `bundle add solargraph --version "~> ${SOLARGRAPH_VERSION}" && bundle install`,
    );
  } else {
    // `--conservative` prevents RubyGems from upgrading already-installed gems
    // to versions that pull in prism (which requires Ruby >= 2.7).
    term.sendText(
      `gem install solargraph --version ${SOLARGRAPH_VERSION} --conservative --no-document`,
    );
  }

  term.show();
  window.showInformationMessage(
    'Once installed, run "Ruby LSP: Restart Server" (Ctrl+Shift+P).',
  );
}

// ─── Commands ─────────────────────────────────────────────────────────────────

function showVersion(): void {
  if (!client || client.state !== State.Running) {
    window.showInformationMessage("Ruby LSP: server is not running.");
    return;
  }
  const info = (client as any).initializeResult?.serverInfo as
    { name?: string; version?: string } | undefined;
  window.showInformationMessage(
    info ? `${info.name}  ${info.version}` : "Ruby LSP (running)",
  );
}

// ─── Status bar ───────────────────────────────────────────────────────────────

function setBar(kind: "spin" | "ok" | "error" | "stopped", text: string): void {
  if (!statusBar) { return; }
  statusBar.text    = text;
  statusBar.tooltip =
    kind === "ok"      ? "Ruby LSP running — click to show output" :
    kind === "error"   ? "Ruby LSP error — click to show output" :
    kind === "stopped" ? "Ruby LSP stopped — click to show output" :
                         "Ruby LSP is starting…";
  statusBar.show();
}

// ─── Utilities ────────────────────────────────────────────────────────────────

function cfg<T>(key: string, fallback: T): T {
  return workspace.getConfiguration(EXT_ID).get<T>(key, fallback);
}

function workspaceRoot(): string | undefined {
  return workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function buildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const ruby = cfg<string>("ruby.path", "");
  if (ruby) {
    // Add ruby's own bin dir to PATH so `solargraph` is found next to it.
    env["PATH"] = `${path.dirname(ruby)}${path.delimiter}${env["PATH"] ?? ""}`;
  }
  return env;
}

function which(name: string): string | undefined {
  const cmd = os.platform() === "win32" ? `where "${name}"` : `which "${name}"`;
  try {
    const result = cp
      .execSync(cmd, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })
      .trim()
      .split("\n")[0]
      .trim();
    return result && fs.existsSync(result) ? result : undefined;
  } catch {
    return undefined;
  }
}

function log(msg: string): void {
  out?.appendLine(`[${new Date().toISOString()}] ${msg}`);
}
