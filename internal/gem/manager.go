// Package gem manages the Solargraph gem installation for the ruby-lsp server.
//
// Target: solargraph ~> 0.51.2 (last release supporting Ruby >= 2.6.0).
package gem

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
)

const (
	// GemName is the rubygems package name.
	GemName = "solargraph"
	// TargetVersion is the gem version pinned for Ruby 2.6.6 compatibility.
	//
	// Dependency chain that breaks on Ruby 2.6.6:
	//   solargraph ≥ 0.49.0 → rubocop (latest 1.86) → prism ~> 1.7 → Ruby >= 2.7
	//
	// 0.48.0 is the last version whose transitive dependencies resolve
	// without pulling in prism on Ruby 2.6.6. Confirmed working:
	//   gem install solargraph --version 0.48.0 --conservative --no-document
	TargetVersion  = "0.48.0"
	RubocopVersion = "1.50.2" // kept for reference; not needed for 0.48.0
	// MinRubyVersion is the minimum Ruby version we check for.
	MinRubyVersion = "2.6.0"
)

var versionRe = regexp.MustCompile(`(\d+)\.(\d+)\.(\d+)`)

// GemManager manages Solargraph installation and process lifecycle.
type GemManager struct {
	// RubyPath is the ruby executable to use. Empty = detect from PATH.
	RubyPath string
	// GemPath is the gem executable to use. Empty = detect from PATH.
	GemPath string
	// BundlerMode installs / invokes via `bundle exec`.
	BundlerMode bool
	// GemfileDir is the workspace root containing a Gemfile (for BundlerMode).
	GemfileDir string
}

// New creates a GemManager, auto-detecting ruby and gem executables.
func New(workspaceDir string) *GemManager {
	m := &GemManager{
		GemfileDir: workspaceDir,
	}
	m.RubyPath, _ = exec.LookPath("ruby")
	m.GemPath, _ = exec.LookPath("gem")

	// Prefer rbenv / rvm shims if present.
	if p := rbenvRuby(); p != "" {
		m.RubyPath = p
	}
	return m
}

// Validate checks that Ruby >= 2.6.0 is available and Solargraph is installed.
// Returns a human-readable error if anything is missing.
func (m *GemManager) Validate() error {
	if m.RubyPath == "" {
		return errors.New("ruby executable not found in PATH — install Ruby 2.6.6+ to use ruby-lsp")
	}
	ver, err := m.rubyVersion()
	if err != nil {
		return fmt.Errorf("cannot determine Ruby version: %w", err)
	}
	if !versionAtLeast(ver, MinRubyVersion) {
		return fmt.Errorf("ruby-lsp requires Ruby >= %s; found %s", MinRubyVersion, ver)
	}

	if m.BundlerMode {
		return m.validateBundler()
	}
	return m.validateGem()
}

// SolargraphArgs returns the command and arguments to start Solargraph in stdio mode.
func (m *GemManager) SolargraphArgs() (string, []string, error) {
	if m.BundlerMode {
		bundler, err := exec.LookPath("bundle")
		if err != nil {
			return "", nil, errors.New("bundler not found in PATH")
		}
		return bundler, []string{"exec", "solargraph", "stdio"}, nil
	}

	sgPath, err := m.solargraphBin()
	if err != nil {
		return "", nil, fmt.Errorf("solargraph binary not found: %w", err)
	}
	return sgPath, []string{"stdio"}, nil
}

// Install installs Solargraph 0.48.0 for Ruby 2.6.6.
//
// solargraph 0.48.0 is the last version whose full transitive dependency graph
// resolves without pulling in `prism` (which requires Ruby >= 2.7).
// --conservative prevents RubyGems from upgrading already-installed gems to
// versions that would introduce the prism dependency.
func (m *GemManager) Install() error {
	if m.GemPath == "" {
		return errors.New("gem executable not found in PATH")
	}
	fmt.Fprintf(os.Stderr, "[ruby-lsp] installing solargraph %s (Ruby 2.6.6 compatible) …\n", TargetVersion)
	cmd := exec.Command(m.GemPath, "install", GemName,
		"--version", TargetVersion,
		"--conservative",
		"--no-document",
	)
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	return cmd.Run()
}

// InstalledVersion returns the installed Solargraph gem version string.
// Returns ("", nil) when the gem is not installed.
func (m *GemManager) InstalledVersion() (string, error) {
	cmd := exec.Command(m.rubyExec(), "-e",
		fmt.Sprintf(`require 'rubygems'; g=Gem::Specification.find_all_by_name('%s'); puts g.map(&:version).max`, GemName))
	out, err := cmd.Output()
	if err != nil {
		return "", nil
	}
	ver := strings.TrimSpace(string(out))
	if ver == "" {
		return "", nil
	}
	return ver, nil
}

// EnsureInstalled installs Solargraph if it is not present.
func (m *GemManager) EnsureInstalled() error {
	ver, err := m.InstalledVersion()
	if err != nil {
		return err
	}
	if ver == "" {
		return m.Install()
	}
	if !versionAtLeast(ver, "0.48.0") {
		fmt.Fprintf(os.Stderr,
			"[ruby-lsp] solargraph %s is too old; installing %s\n", ver, TargetVersion)
		return m.Install()
	}
	fmt.Fprintf(os.Stderr, "[ruby-lsp] found solargraph %s\n", ver)
	return nil
}

// ---------------------------------------------------------------------------
// Bundler helpers
// ---------------------------------------------------------------------------

func (m *GemManager) validateBundler() error {
	bundler, err := exec.LookPath("bundle")
	if err != nil {
		return errors.New("bundler not found; run `gem install bundler`")
	}
	cmd := exec.Command(bundler, "exec", "solargraph", "--version")
	if m.GemfileDir != "" {
		cmd.Dir = m.GemfileDir
	}
	out, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("solargraph not in bundle; add `gem 'solargraph', '~> %s'` to your Gemfile and run bundle install", TargetVersion)
	}
	ver := strings.TrimSpace(string(out))
	fmt.Fprintf(os.Stderr, "[ruby-lsp] bundler solargraph %s\n", ver)
	return nil
}

func (m *GemManager) validateGem() error {
	ver, err := m.InstalledVersion()
	if err != nil {
		return err
	}
	if ver == "" {
		return fmt.Errorf("solargraph gem not found; run: gem install %s --version %s", GemName, TargetVersion)
	}
	return nil
}

func (m *GemManager) solargraphBin() (string, error) {
	// Try which/where solargraph.
	if p, err := exec.LookPath("solargraph"); err == nil {
		return p, nil
	}

	// Try gem contents path.
	cmd := exec.Command(m.rubyExec(), "-e",
		`require 'rubygems'; g=Gem::Specification.find_all_by_name('solargraph').max_by(&:version); puts g.bin_file('solargraph') if g`)
	out, err := cmd.Output()
	if err != nil {
		return "", errors.New("solargraph not found; run: gem install solargraph")
	}
	p := strings.TrimSpace(string(out))
	if p == "" {
		return "", errors.New("solargraph gem installed but binary path unknown")
	}
	return p, nil
}

// ---------------------------------------------------------------------------
// Ruby version helpers
// ---------------------------------------------------------------------------

func (m *GemManager) rubyVersion() (string, error) {
	cmd := exec.Command(m.rubyExec(), "--version")
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	// "ruby 2.6.6p146 (2020-03-31 revision 67864) [x86_64-linux]"
	matches := versionRe.FindStringSubmatch(string(out))
	if len(matches) < 1 {
		return "", fmt.Errorf("unrecognised ruby --version output: %s", out)
	}
	return matches[0], nil
}

func (m *GemManager) rubyExec() string {
	if m.RubyPath != "" {
		return m.RubyPath
	}
	return "ruby"
}

// versionAtLeast returns true if got >= want (both in "X.Y.Z" form).
func versionAtLeast(got, want string) bool {
	gp := parseSemver(got)
	wp := parseSemver(want)
	for i := 0; i < 3; i++ {
		if gp[i] > wp[i] {
			return true
		}
		if gp[i] < wp[i] {
			return false
		}
	}
	return true
}

func parseSemver(v string) [3]int {
	var out [3]int
	parts := strings.Split(v, ".")
	for i := 0; i < 3 && i < len(parts); i++ {
		n := 0
		fmt.Sscanf(parts[i], "%d", &n)
		out[i] = n
	}
	return out
}

// rbenvRuby tries to find the rbenv-managed ruby.
func rbenvRuby() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	candidates := []string{
		filepath.Join(home, ".rbenv", "shims", "ruby"),
	}
	if runtime.GOOS == "windows" {
		candidates = append(candidates, filepath.Join(home, ".rbenv", "shims", "ruby.exe"))
	}
	for _, c := range candidates {
		if _, err := os.Stat(c); err == nil {
			return c
		}
	}
	return ""
}

// DiagnoseInstall prints a human-readable diagnosis to stderr.
func DiagnoseInstall(m *GemManager) {
	var buf bytes.Buffer

	rubyVer := "unknown"
	if v, err := m.rubyVersion(); err == nil {
		rubyVer = v
	}
	fmt.Fprintf(&buf, "  ruby:       %s (%s)\n", m.RubyPath, rubyVer)

	sgVer, _ := m.InstalledVersion()
	if sgVer == "" {
		sgVer = "NOT INSTALLED"
	}
	fmt.Fprintf(&buf, "  solargraph: %s\n", sgVer)
	fmt.Fprintf(&buf, "  gem:        %s\n", m.GemPath)

	fmt.Fprint(os.Stderr, buf.String())
}
