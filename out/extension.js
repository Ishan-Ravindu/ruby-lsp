"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.activate = activate;
exports.deactivate = deactivate;
const path = __importStar(require("path"));
const fs = __importStar(require("fs"));
const cp = __importStar(require("child_process"));
const os = __importStar(require("os"));
const vscode_1 = require("vscode");
const node_1 = require("vscode-languageclient/node");
// ─── Constants ────────────────────────────────────────────────────────────────
const EXT_ID = "rubyLsp";
const EXT_NAME = "Ruby LSP";
// Last Solargraph version that installs cleanly on Ruby 2.6.6.
// 0.49+ pulls rubocop 1.86 → prism → requires Ruby 2.7.
const SOLARGRAPH_VERSION = "0.48.0";
// ─── State ───────────────────────────────────────────────────────────────────
let client;
let statusBar;
let out;
// ─── Activation ──────────────────────────────────────────────────────────────
async function activate(context) {
    out = vscode_1.window.createOutputChannel(EXT_NAME);
    context.subscriptions.push(out);
    statusBar = vscode_1.window.createStatusBarItem(vscode_1.StatusBarAlignment.Right, 100);
    statusBar.command = "rubyLsp.showOutput";
    context.subscriptions.push(statusBar);
    context.subscriptions.push(vscode_1.commands.registerCommand("rubyLsp.restartServer", () => restart(context)), vscode_1.commands.registerCommand("rubyLsp.showOutput", () => out?.show()), vscode_1.commands.registerCommand("rubyLsp.installSolargraph", () => installSolargraph()), vscode_1.commands.registerCommand("rubyLsp.serverVersion", () => showVersion()));
    await start(context);
}
async function deactivate() {
    await stop();
}
// ─── Lifecycle ───────────────────────────────────────────────────────────────
async function start(_context) {
    const exec = resolveServer();
    if (!exec) {
        setBar("error", "$(error) Ruby LSP");
        const choice = await vscode_1.window.showErrorMessage(`Ruby LSP: \`solargraph\` not found. ` +
            `Install it with: gem install solargraph --version ${SOLARGRAPH_VERSION} --conservative --no-document`, "Install Now", "Show Output");
        if (choice === "Install Now") {
            installSolargraph();
        }
        if (choice === "Show Output") {
            out?.show();
        }
        return;
    }
    log(`Launching: ${exec.command} ${(exec.args ?? []).join(" ")}`);
    const serverOptions = { run: exec, debug: exec };
    const clientOptions = {
        documentSelector: [
            { scheme: "file", language: "ruby" },
            { scheme: "untitled", language: "ruby" },
        ],
        synchronize: {
            fileEvents: vscode_1.workspace.createFileSystemWatcher("**/*.rb"),
        },
        outputChannel: out,
        revealOutputChannelOn: node_1.RevealOutputChannelOn.Error,
        initializationOptions: {
            diagnostics: cfg("diagnostics.enabled", true),
            formatting: cfg("formatting.enabled", true),
            completion: true,
            hover: true,
            checkGemVersion: false,
        },
    };
    client = new node_1.LanguageClient(EXT_ID, EXT_NAME, serverOptions, clientOptions);
    client.onDidChangeState(e => {
        if (e.newState === node_1.State.Starting) {
            setBar("spin", "$(sync~spin) Ruby LSP");
        }
        else if (e.newState === node_1.State.Running) {
            setBar("ok", "$(ruby) Ruby LSP");
        }
        else {
            setBar("stopped", "$(warning) Ruby LSP");
        }
    });
    setBar("spin", "$(sync~spin) Ruby LSP starting…");
    try {
        await client.start();
        log("Language client started.");
    }
    catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log(`ERROR: ${msg}`);
        setBar("error", "$(error) Ruby LSP");
        vscode_1.window.showErrorMessage(`Ruby LSP failed to start: ${msg}`);
    }
}
async function stop() {
    if (client) {
        await client.stop();
        client = undefined;
    }
}
async function restart(context) {
    log("Restarting…");
    await stop();
    await start(context);
}
// ─── Server resolution ────────────────────────────────────────────────────────
function resolveServer() {
    const env = buildEnv();
    const root = workspaceRoot();
    // 1. Bundler mode — `bundle exec solargraph stdio`.
    if (cfg("bundler.enabled", false)) {
        const bundle = which("bundle");
        if (bundle) {
            log("Mode: bundle exec solargraph stdio");
            return { command: bundle, args: ["exec", "solargraph", "stdio"],
                transport: node_1.TransportKind.stdio, options: { env, cwd: root } };
        }
        vscode_1.window.showWarningMessage("Ruby LSP: `bundle` not found, falling back to global solargraph.");
    }
    // 2. Global solargraph on PATH.
    const sg = findSolargraph();
    if (sg) {
        log(`Mode: ${sg} stdio`);
        return { command: sg, args: ["stdio"],
            transport: node_1.TransportKind.stdio, options: { env, cwd: root } };
    }
    return undefined;
}
// ─── Solargraph discovery ─────────────────────────────────────────────────────
function findSolargraph() {
    // Fast path: solargraph is already on PATH.
    const onPath = which("solargraph");
    if (onPath) {
        return onPath;
    }
    // Slow path: ask the configured (or detected) ruby where its gem bins live.
    const ruby = cfg("ruby.path", "") || which("ruby") || "ruby";
    try {
        const bindir = cp.execSync(`"${ruby}" -e "require 'rubygems'; puts Gem.bindir"`, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
        const sg = path.join(bindir, "solargraph");
        if (fs.existsSync(sg)) {
            return sg;
        }
        if (fs.existsSync(sg + ".cmd")) {
            return sg + ".cmd";
        } // Windows
        if (fs.existsSync(sg + ".bat")) {
            return sg + ".bat";
        } // Windows (older)
    }
    catch {
        /* ruby not available or gem query failed */
    }
    return undefined;
}
// ─── Install helper ───────────────────────────────────────────────────────────
function installSolargraph() {
    const term = vscode_1.window.createTerminal("Ruby LSP: Install Solargraph");
    if (cfg("bundler.enabled", false)) {
        term.sendText(`bundle add solargraph --version "~> ${SOLARGRAPH_VERSION}" && bundle install`);
    }
    else {
        // `--conservative` prevents RubyGems from upgrading already-installed gems
        // to versions that pull in prism (which requires Ruby >= 2.7).
        term.sendText(`gem install solargraph --version ${SOLARGRAPH_VERSION} --conservative --no-document`);
    }
    term.show();
    vscode_1.window.showInformationMessage('Once installed, run "Ruby LSP: Restart Server" (Ctrl+Shift+P).');
}
// ─── Commands ─────────────────────────────────────────────────────────────────
function showVersion() {
    if (!client || client.state !== node_1.State.Running) {
        vscode_1.window.showInformationMessage("Ruby LSP: server is not running.");
        return;
    }
    const info = client.initializeResult?.serverInfo;
    vscode_1.window.showInformationMessage(info ? `${info.name}  ${info.version}` : "Ruby LSP (running)");
}
// ─── Status bar ───────────────────────────────────────────────────────────────
function setBar(kind, text) {
    if (!statusBar) {
        return;
    }
    statusBar.text = text;
    statusBar.tooltip =
        kind === "ok" ? "Ruby LSP running — click to show output" :
            kind === "error" ? "Ruby LSP error — click to show output" :
                kind === "stopped" ? "Ruby LSP stopped — click to show output" :
                    "Ruby LSP is starting…";
    statusBar.show();
}
// ─── Utilities ────────────────────────────────────────────────────────────────
function cfg(key, fallback) {
    return vscode_1.workspace.getConfiguration(EXT_ID).get(key, fallback);
}
function workspaceRoot() {
    return vscode_1.workspace.workspaceFolders?.[0]?.uri.fsPath;
}
function buildEnv() {
    const env = { ...process.env };
    const ruby = cfg("ruby.path", "");
    if (ruby) {
        // Add ruby's own bin dir to PATH so `solargraph` is found next to it.
        env["PATH"] = `${path.dirname(ruby)}${path.delimiter}${env["PATH"] ?? ""}`;
    }
    return env;
}
function which(name) {
    const cmd = os.platform() === "win32" ? `where "${name}"` : `which "${name}"`;
    try {
        const result = cp
            .execSync(cmd, { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] })
            .trim()
            .split("\n")[0]
            .trim();
        return result && fs.existsSync(result) ? result : undefined;
    }
    catch {
        return undefined;
    }
}
function log(msg) {
    out?.appendLine(`[${new Date().toISOString()}] ${msg}`);
}
//# sourceMappingURL=extension.js.map