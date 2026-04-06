// Package proxy implements a transparent LSP proxy between the editor and Solargraph.
//
// Architecture:
//   VS Code (client)
//       │  stdin/stdout (LSP base protocol)
//       ▼
//   ruby-lsp (this binary)   ← manages lifecycle, patches messages if needed
//       │  stdin/stdout (LSP base protocol)
//       ▼
//   solargraph stdio         ← actual Ruby/Rails intelligence
package proxy

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// Proxy sits between the editor and a Solargraph subprocess.
type Proxy struct {
	// editorIn  is the reader connected to the editor (typically os.Stdin).
	editorIn io.Reader
	// editorOut is the writer connected to the editor (typically os.Stdout).
	editorOut io.Writer

	// cmd is the Solargraph subprocess.
	cmd       *exec.Cmd
	sgIn      io.WriteCloser
	sgOut     io.ReadCloser

	// onReady is called once the proxy is ready to forward messages.
	onReady func()

	mu      sync.Mutex
	started atomic.Bool
}

// New creates a Proxy.
//
// sgCmd is the path to the Solargraph binary (or "bundle").
// sgArgs are additional arguments (e.g. ["exec", "solargraph", "stdio"]).
func New(sgCmd string, sgArgs []string, editorIn io.Reader, editorOut io.Writer) *Proxy {
	cmd := exec.Command(sgCmd, sgArgs...)
	// Isolate Solargraph's stderr so it doesn't pollute the LSP transport.
	cmd.Stderr = os.Stderr

	return &Proxy{
		editorIn:  editorIn,
		editorOut: editorOut,
		cmd:       cmd,
	}
}

// OnReady registers a callback invoked after Solargraph starts.
func (p *Proxy) OnReady(fn func()) {
	p.onReady = fn
}

// Run starts the Solargraph subprocess and begins forwarding LSP messages.
// It blocks until either direction closes or ctx is cancelled.
func (p *Proxy) Run(ctx context.Context) error {
	var err error

	p.sgIn, err = p.cmd.StdinPipe()
	if err != nil {
		return fmt.Errorf("solargraph stdin pipe: %w", err)
	}
	p.sgOut, err = p.cmd.StdoutPipe()
	if err != nil {
		return fmt.Errorf("solargraph stdout pipe: %w", err)
	}

	if err := p.cmd.Start(); err != nil {
		return fmt.Errorf("starting solargraph: %w", err)
	}
	p.started.Store(true)
	log.Printf("[proxy] solargraph started (pid %d)", p.cmd.Process.Pid)

	if p.onReady != nil {
		p.onReady()
	}

	errs := make(chan error, 2)

	// editor → solargraph
	go func() {
		errs <- p.forward("editor→sg", p.editorIn, p.sgIn, p.patchEditorToSg)
	}()

	// solargraph → editor
	go func() {
		errs <- p.forward("sg→editor", p.sgOut, p.editorOut, p.patchSgToEditor)
	}()

	// Wait for context cancellation or one direction to close.
	select {
	case <-ctx.Done():
		_ = p.Stop()
		return ctx.Err()
	case err := <-errs:
		_ = p.Stop()
		return err
	}
}

// Stop terminates the Solargraph subprocess.
func (p *Proxy) Stop() error {
	if !p.started.Load() {
		return nil
	}
	if p.cmd.Process != nil {
		log.Println("[proxy] stopping solargraph")
		return p.cmd.Process.Kill()
	}
	return nil
}

// ---------------------------------------------------------------------------
// Forwarding loop
// ---------------------------------------------------------------------------

// forward reads LSP messages from r and writes them to w, optionally patching.
func (p *Proxy) forward(label string, r io.Reader, w io.Writer, patch func([]byte) []byte) error {
	br := bufio.NewReaderSize(r, 1<<16) // 64 KiB buffer
	for {
		// Read LSP base protocol headers.
		contentLength := -1
		for {
			line, err := br.ReadString('\n')
			if err != nil {
				if err == io.EOF {
					log.Printf("[proxy] %s EOF", label)
					return nil
				}
				return fmt.Errorf("[proxy] %s header read: %w", label, err)
			}
			line = strings.TrimRight(line, "\r\n")
			if line == "" {
				break
			}
			parts := strings.SplitN(line, ": ", 2)
			if len(parts) == 2 && strings.EqualFold(parts[0], "Content-Length") {
				n, err := strconv.Atoi(strings.TrimSpace(parts[1]))
				if err == nil {
					contentLength = n
				}
			}
		}

		if contentLength <= 0 {
			log.Printf("[proxy] %s: missing or invalid Content-Length, skipping", label)
			continue
		}

		body := make([]byte, contentLength)
		if _, err := io.ReadFull(br, body); err != nil {
			return fmt.Errorf("[proxy] %s body read: %w", label, err)
		}

		log.Printf("[proxy] %s (%d bytes): %.200s", label, contentLength, body)

		// Apply patch transform.
		if patch != nil {
			body = patch(body)
		}

		// Write to destination.
		if err := writeMessage(w, body); err != nil {
			return fmt.Errorf("[proxy] %s write: %w", label, err)
		}
	}
}

// writeMessage writes an LSP message with Content-Length header.
func writeMessage(w io.Writer, body []byte) error {
	header := fmt.Sprintf("Content-Length: %d\r\n\r\n", len(body))
	bw := bufio.NewWriter(w)
	if _, err := io.WriteString(bw, header); err != nil {
		return err
	}
	if _, err := bw.Write(body); err != nil {
		return err
	}
	return bw.Flush()
}

// ---------------------------------------------------------------------------
// Message patching
// ---------------------------------------------------------------------------

// patchEditorToSg can modify messages sent from the editor before they reach Solargraph.
// Currently a transparent pass-through with logging.
func (p *Proxy) patchEditorToSg(body []byte) []byte {
	return body
}

// patchSgToEditor can modify responses from Solargraph before they reach the editor.
// Used to inject the custom serverInfo block and filter noise.
func (p *Proxy) patchSgToEditor(body []byte) []byte {
	// Inject our serverInfo into the initialize response.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		return body
	}

	// Check if this is an initialize response (has "result" with "capabilities").
	resultRaw, hasResult := raw["result"]
	if !hasResult {
		return body
	}

	var result map[string]json.RawMessage
	if err := json.Unmarshal(resultRaw, &result); err != nil {
		return body
	}
	if _, ok := result["capabilities"]; !ok {
		return body
	}

	// Inject serverInfo.
	serverInfo := map[string]string{
		"name":    "ruby-lsp (Solargraph)",
		"version": "1.0.0+solargraph-0.52",
	}
	infoBytes, _ := json.Marshal(serverInfo)
	result["serverInfo"] = json.RawMessage(infoBytes)

	resultBytes, err := json.Marshal(result)
	if err != nil {
		return body
	}
	raw["result"] = json.RawMessage(resultBytes)

	patched, err := json.Marshal(raw)
	if err != nil {
		return body
	}
	return patched
}
