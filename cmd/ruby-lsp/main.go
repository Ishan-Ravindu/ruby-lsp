// Command ruby-lsp is a VS Code language server for Ruby on Rails (Ruby 2.6.6+).
//
// It acts as a thin lifecycle manager and transparent LSP proxy in front of
// Solargraph (https://solargraph.org).  Target Solargraph version: 0.52.x
// (last series supporting Ruby >= 2.6.0).
//
// Usage:
//
//	ruby-lsp [flags]
//	  --version            Print version and exit
//	  --log=<path>         Write server logs to <path> (default: stderr)
//	  --ruby=<path>        Path to the Ruby executable
//	  --bundler            Use `bundle exec solargraph stdio` instead of a global gem
//	  --workspace=<path>   Workspace root (used for Bundler and diagnostics)
//	  --install            Install Solargraph if missing (non-interactive mode)
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/ishanshre/ruby-lsp/internal/gem"
	"github.com/ishanshre/ruby-lsp/internal/proxy"
)

// Filled by ldflags at build time.
var (
	version = "1.0.0"
	commit  = "dev"
	date    = "unknown"
)

func main() {
	var (
		showVersion  = flag.Bool("version", false, "Print version and exit")
		logFile      = flag.String("log", "", "Path to write server log (default: stderr)")
		rubyPath     = flag.String("ruby", "", "Path to Ruby executable")
		bundlerMode  = flag.Bool("bundler", false, "Use `bundle exec solargraph stdio`")
		workspaceDir = flag.String("workspace", "", "Workspace root directory")
		autoInstall  = flag.Bool("install", false, "Install Solargraph if not present")
	)
	flag.Parse()

	if *showVersion {
		fmt.Printf("ruby-lsp %s (%s) built %s\n", version, commit, date)
		fmt.Printf("target solargraph: %s\n", gem.TargetVersion)
		os.Exit(0)
	}

	// Configure logging – always write to stderr (not stdout, which is the LSP transport).
	logOut := os.Stderr
	if *logFile != "" {
		f, err := os.OpenFile(*logFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644)
		if err != nil {
			fmt.Fprintf(os.Stderr, "[ruby-lsp] cannot open log file %q: %v\n", *logFile, err)
			os.Exit(1)
		}
		defer f.Close()
		logOut = f
	}
	log.SetOutput(logOut)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	log.Printf("[ruby-lsp] version %s (commit=%s date=%s)", version, commit, date)

	// Build gem manager.
	mgr := gem.New(*workspaceDir)
	if *rubyPath != "" {
		mgr.RubyPath = *rubyPath
	}
	mgr.BundlerMode = *bundlerMode

	// Validate / install Solargraph.
	if *autoInstall {
		if err := mgr.EnsureInstalled(); err != nil {
			log.Fatalf("[ruby-lsp] EnsureInstalled: %v", err)
		}
	} else {
		if err := mgr.Validate(); err != nil {
			// Log the error and print a helpful message to stderr, then exit.
			// The editor will show this as a notification.
			log.Printf("[ruby-lsp] prerequisite check failed: %v", err)
			gem.DiagnoseInstall(mgr)
			fmt.Fprintf(os.Stderr,
				"\nruby-lsp requires Solargraph %s for Ruby 2.6.6 support.\n\n"+
					"NOTE: install rubocop first to avoid the prism/Ruby 2.7 conflict:\n"+
					"  gem install rubocop --version %s --no-document\n"+
					"  gem install solargraph --version %s --conservative --no-document\n\n"+
					"Or run:  ruby-lsp --install  to do this automatically.\n\n",
				gem.TargetVersion, gem.RubocopVersion, gem.TargetVersion)
			os.Exit(1)
		}
	}

	// Resolve Solargraph command.
	sgCmd, sgArgs, err := mgr.SolargraphArgs()
	if err != nil {
		log.Fatalf("[ruby-lsp] cannot resolve solargraph command: %v", err)
	}
	log.Printf("[ruby-lsp] launching: %s %v", sgCmd, sgArgs)

	// Create proxy: editor (stdin/stdout) ↔ Solargraph (subprocess).
	p := proxy.New(sgCmd, sgArgs, os.Stdin, os.Stdout)
	p.OnReady(func() {
		log.Println("[ruby-lsp] Solargraph ready — forwarding LSP traffic")
	})

	// Handle OS signals for graceful shutdown.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		sig := <-sigCh
		log.Printf("[ruby-lsp] received signal %s — shutting down", sig)
		cancel()
	}()

	if err := p.Run(ctx); err != nil && err != context.Canceled {
		log.Printf("[ruby-lsp] proxy exited: %v", err)
		os.Exit(1)
	}
	log.Println("[ruby-lsp] shutdown complete")
}
