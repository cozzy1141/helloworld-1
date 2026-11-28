// Command a2a-server serves one (backend, runtime) pair as an A2A v1.0
// JSON-RPC endpoint. The ACP host is deliberately not wired here yet: this
// scaffold mounts the card, the JSON-RPC binding and an optional artifact file
// handler, and reports every turn as failed until an ACPRunner is supplied.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"iter"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/stickland1101/bridge/internal/a2aserver"
)

var errACPUnwired = errors.New("a2a-server: no ACP host wired into this scaffold")

// unwiredRunner is a placeholder ACPRunner. Replace it with the per-backend
// ACP adapter before using this binary for real tasks.
type unwiredRunner struct{}

func (unwiredRunner) EnsureSession(context.Context, a2aserver.SessionRequest) (string, error) {
	return "", errACPUnwired
}

func (unwiredRunner) RunTurn(context.Context, a2aserver.TurnRequest) iter.Seq2[a2aserver.TurnUpdate, error] {
	return func(yield func(a2aserver.TurnUpdate, error) bool) {
		yield(a2aserver.TurnUpdate{}, errACPUnwired)
	}
}

func (unwiredRunner) CancelTurn(context.Context, string) error { return nil }

func main() {
	var (
		addr           = flag.String("addr", ":8080", "listen address")
		publicURL      = flag.String("public-url", "", "externally reachable base URL (default derived from -addr)")
		backend        = flag.String("backend", "claude", "backend: claude|pi|opencode|codex")
		backendVersion = flag.String("backend-version", "", "backend version to prefix onto the card version")
		runtimeID      = flag.String("runtime-id", "", "runtime or lease identifier")
		runtimeKind    = flag.String("runtime-kind", "colab", "runtime kind: control|exec|colab")
		runtimeURL     = flag.String("runtime-url", "", "JSON-RPC base URL advertised in the card (default -public-url)")
		rpcPath        = flag.String("rpc-path", "/", "JSON-RPC mount path")
		cwd            = flag.String("cwd", "", "ACP session working directory")
		printCard      = flag.Bool("print-card", false, "print the public AgentCard JSON and exit")
	)
	flag.Parse()

	kind, err := parseRuntimeKind(*runtimeKind)
	if err != nil {
		fatal(err)
	}
	base := *publicURL
	if base == "" {
		host := *addr
		if strings.HasPrefix(host, ":") {
			host = "127.0.0.1" + host
		}
		base = "http://" + host
	}
	cardURL := *runtimeURL
	if cardURL == "" {
		cardURL = base
	}

	cardCfg := a2aserver.CardConfig{
		Backend:        a2aserver.Backend(*backend),
		BackendVersion: *backendVersion,
		Runtime: a2aserver.RuntimeInfo{
			ID:        *runtimeID,
			Kind:      kind,
			URL:       cardURL,
			Ephemeral: kind == a2aserver.RuntimeColab,
		},
		ProviderOrg: "bridge",
		ProviderURL: "https://github.com/stickland1101/bridge",
	}

	if *printCard {
		card, err := a2aserver.BuildCard(context.Background(), cardCfg)
		if err != nil {
			fatal(err)
		}
		raw, err := json.MarshalIndent(card, "", "  ")
		if err != nil {
			fatal(err)
		}
		fmt.Println(string(raw))
		return
	}

	executor, err := a2aserver.NewExecutor(a2aserver.ExecutorConfig{
		Backend: string(cardCfg.Backend),
		Runtime: *runtimeID,
		Cwd:     *cwd,
		Runner:  unwiredRunner{},
	})
	if err != nil {
		fatal(err)
	}
	srv, err := a2aserver.NewServer(a2aserver.Config{
		Card:      cardCfg,
		Executor:  executor,
		RPCPath:   *rpcPath,
		PublicURL: base,
	})
	if err != nil {
		fatal(err)
	}

	mux := http.NewServeMux()
	mux.Handle("/healthz", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok\n"))
	}))
	mux.Handle("/", srv.Handler())

	httpSrv := &http.Server{
		Addr:              *addr,
		Handler:           mux,
		ReadHeaderTimeout: 10 * time.Second,
	}
	slog.Info("a2a-server listening",
		"addr", *addr,
		"endpoint", srv.EndpointURL(),
		"backend", string(cardCfg.Backend),
		"runtime", *runtimeID,
		"kind", string(kind),
		"acp_runner", "unwired",
	)
	if err := httpSrv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fatal(fmt.Errorf("listen: %w", err))
	}
}

func parseRuntimeKind(v string) (a2aserver.RuntimeKind, error) {
	switch kind := a2aserver.RuntimeKind(v); kind {
	case a2aserver.RuntimeControl, a2aserver.RuntimeExec, a2aserver.RuntimeColab:
		return kind, nil
	default:
		return "", fmt.Errorf("a2a-server: unknown runtime kind %q (want control, exec or colab)", v)
	}
}

func fatal(err error) {
	slog.Error("a2a-server", "error", err)
	os.Exit(1)
}
