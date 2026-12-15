GO ?= go
BIN_DIR := bin
DIST_DIR := dist

# VERSION is stamped into `gsync status`; git describe is only a convenience, so a
# build outside a git checkout (or a source tarball) keeps the development value.
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo development)
MODULE := github.com/chenpey/easy_suite/easygsync
LDFLAGS := -s -w -X $(MODULE)/internal/cli.version=$(VERSION)
ifneq ($(strip $(GSYNC_CLIENT_ID)),)
LDFLAGS += -X $(MODULE)/internal/auth.DefaultClientID=$(GSYNC_CLIENT_ID)
endif
ifneq ($(strip $(GSYNC_CLIENT_SECRET)),)
LDFLAGS += -X $(MODULE)/internal/auth.DefaultClientSecret=$(GSYNC_CLIENT_SECRET)
endif

.PHONY: build test test-norace lint clean build-all

build:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN_DIR)/gsync ./cmd/gsync

# The race detector is mandatory here: a plain rerun would hide a detected data
# race or a failed test behind a green fallback. A toolchain that cannot build
# with -race fails this target and points at test-norace.
test:
	@CGO_ENABLED=1 $(GO) test -race -run '^$$' ./... >/dev/null 2>&1 || { \
		echo "make test: cannot build with -race (CGO or a C toolchain is missing, or the build failed)." >&2; \
		echo "make test: if this is a compile error, run go test -race -run '^$$' ./... to see the details." >&2; \
		echo "make test: run 'make test-norace' only if this environment has no race support." >&2; \
		exit 1; \
	}
	CGO_ENABLED=1 $(GO) test -race -count=1 ./...

# test-norace is the explicit opt-out for environments without CGO; it never
# runs as a hidden fallback of test.
test-norace:
	CGO_ENABLED=0 $(GO) test -count=1 ./...

lint:
	test -z "$$(gofmt -l .)"
	$(GO) vet ./...

clean:
	rm -rf $(BIN_DIR) $(DIST_DIR)

build-all:
	mkdir -p $(DIST_DIR)
	CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST_DIR)/gsync-darwin-arm64 ./cmd/gsync
	CGO_ENABLED=0 GOOS=linux GOARCH=amd64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST_DIR)/gsync-linux-amd64 ./cmd/gsync
	CGO_ENABLED=0 GOOS=linux GOARCH=arm64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST_DIR)/gsync-linux-arm64 ./cmd/gsync
	CGO_ENABLED=0 GOOS=windows GOARCH=amd64 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(DIST_DIR)/gsync-windows-amd64.exe ./cmd/gsync
