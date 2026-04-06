VERSION     ?= 1.0.0
COMMIT      := $(shell git rev-parse --short HEAD 2>/dev/null || echo dev)
DATE        := $(shell date -u +%Y-%m-%dT%H:%M:%SZ)
LDFLAGS     := -s -w \
               -X main.version=$(VERSION) \
               -X main.commit=$(COMMIT) \
               -X main.date=$(DATE)
BIN_DIR     := vscode-extension/bin
ENTRY       := ./cmd/ruby-lsp

# ── Default ────────────────────────────────────────────────────────────────────
.PHONY: all
all: build

# ── Go build (current platform) ───────────────────────────────────────────────
.PHONY: build
build:
	go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp $(ENTRY)

# ── Cross-compile for all supported platforms ─────────────────────────────────
.PHONY: build-all
build-all: \
	build-linux-amd64 \
	build-linux-arm64 \
	build-darwin-amd64 \
	build-darwin-arm64 \
	build-windows-amd64

build-linux-amd64:
	GOOS=linux   GOARCH=amd64  go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp-linux-amd64  $(ENTRY)

build-linux-arm64:
	GOOS=linux   GOARCH=arm64  go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp-linux-arm64  $(ENTRY)

build-darwin-amd64:
	GOOS=darwin  GOARCH=amd64  go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp-darwin-amd64 $(ENTRY)

build-darwin-arm64:
	GOOS=darwin  GOARCH=arm64  go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp-darwin-arm64 $(ENTRY)

build-windows-amd64:
	GOOS=windows GOARCH=amd64  go build -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/ruby-lsp-windows-amd64.exe $(ENTRY)

# ── Tests ─────────────────────────────────────────────────────────────────────
.PHONY: test
test:
	go test ./... -v

.PHONY: test-cover
test-cover:
	go test ./... -coverprofile=coverage.out
	go tool cover -html=coverage.out -o coverage.html

# ── Lint / vet ────────────────────────────────────────────────────────────────
.PHONY: lint
lint:
	go vet ./...
	@command -v staticcheck >/dev/null && staticcheck ./... || true

# ── VS Code Extension ─────────────────────────────────────────────────────────
.PHONY: ext-install
ext-install:
	cd vscode-extension && npm install

.PHONY: ext-compile
ext-compile: ext-install
	cd vscode-extension && npm run compile

.PHONY: ext-package
ext-package: build-all ext-compile
	cd vscode-extension && npm run package

.PHONY: ext-watch
ext-watch:
	cd vscode-extension && npm run watch

# ── Install locally ───────────────────────────────────────────────────────────
.PHONY: install
install:
	go install -ldflags "$(LDFLAGS)" $(ENTRY)

# ── Clean ─────────────────────────────────────────────────────────────────────
.PHONY: clean
clean:
	rm -rf $(BIN_DIR)/ruby-lsp*
	rm -rf vscode-extension/out
	rm -rf vscode-extension/*.vsix
	rm -f coverage.out coverage.html

# ── Help ──────────────────────────────────────────────────────────────────────
.PHONY: help
help:
	@echo ""
	@echo "  make build          Build for the current platform → vscode-extension/bin/"
	@echo "  make build-all      Cross-compile for all platforms"
	@echo "  make test           Run Go tests"
	@echo "  make lint           Run go vet + staticcheck"
	@echo "  make ext-compile    Compile the VS Code extension"
	@echo "  make ext-package    Package the extension (.vsix)"
	@echo "  make install        Install binary to GOPATH/bin"
	@echo "  make clean          Remove build artefacts"
	@echo ""
