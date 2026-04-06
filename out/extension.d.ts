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
import { ExtensionContext } from "vscode";
export declare function activate(context: ExtensionContext): Promise<void>;
export declare function deactivate(): Promise<void>;
