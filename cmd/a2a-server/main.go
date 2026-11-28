// Command a2a-server serves one (backend, runtime) pair over A2A v1.0.
// JSON-RPC is always mounted; gRPC (-grpc-addr) and HTTP+JSON (-rest-path) are
// opt-in and share the same SDK RequestHandler. The ACP host is deliberately
// not wired here yet: this scaffold mounts the card and bindings, and reports
// every turn as failed until an ACPRunner is supplied (A2 work).
package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"iter"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/a2aproject/a2a-go/v2/a2agrpc/v1"
	"github.com/a2aproject/a2a-go/v2/a2asrv/taskstore"
	bridgea2a "github.com/stickland1101/bridge/internal/a2a"
	"github.com/stickland1101/bridge/internal/a2aserver"
	"google.golang.org/grpc"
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

// resolveSigningKey returns the artifact-URL signing key from either the inline
// flag or a file. The file form keeps the secret out of `ps`. An unreadable or
// empty file is a hard error. The key value is never logged nor echoed in an
// error message; only the file path appears.
func resolveSigningKey(inline, filePath string) (string, error) {
	if filePath == "" {
		return inline, nil
	}
	if inline != "" {
		return "", errors.New("a2a-server: set only one of -file-store-signing-key or -file-store-signing-key-file")
	}
	raw, err := os.ReadFile(filePath)
	if err != nil {
		return "", fmt.Errorf("a2a-server: read -file-store-signing-key-file: %w", err)
	}
	key := strings.TrimSpace(string(raw))
	if key == "" {
		return "", fmt.Errorf("a2a-server: -file-store-signing-key-file %q is empty", filePath)
	}
	return key, nil
}

// openStores builds the durable task/file stores when their directories are
// configured. An empty directory means "not configured" (nil store, SDK
// in-memory behaviour). A file store without an explicit signing key gets an
// ephemeral random key: its signed URLs are only valid for this process, so
// pass -file-store-signing-key for any store that must survive a restart.
func openStores(taskDir, fileDir, signingKey, fileBaseURL string) (taskstore.Store, *bridgea2a.FileStore, error) {
	var ts taskstore.Store
	if taskDir != "" {
		s, err := bridgea2a.NewFileTaskStore(taskDir, nil)
		if err != nil {
			return nil, nil, err
		}
		ts = s
	}
	var fs *bridgea2a.FileStore
	if fileDir != "" {
		key := []byte(signingKey)
		if len(key) == 0 {
			key = make([]byte, 32)
			if _, err := rand.Read(key); err != nil {
				return nil, nil, err
			}
			slog.Warn("a2a-server: no -file-store-signing-key; using an ephemeral key, signed URLs die with this process")
		}
		s, err := bridgea2a.NewFileStore(bridgea2a.FileStoreConfig{
			Root:       fileDir,
			SigningKey: key,
			BaseURL:    fileBaseURL,
		})
		if err != nil {
			return nil, nil, err
		}
		fs = s
	}
	return ts, fs, nil
}

func main() {
	var (
		addr             = flag.String("addr", ":8080", "listen address")
		publicURL        = flag.String("public-url", "", "externally reachable base URL (default derived from -addr)")
		backend          = flag.String("backend", "claude", "backend: claude|pi|opencode|codex")
		backendVersion   = flag.String("backend-version", "", "backend version to prefix onto the card version")
		runtimeID        = flag.String("runtime-id", "", "runtime or lease identifier")
		runtimeKind      = flag.String("runtime-kind", "colab", "runtime kind: control|exec|colab")
		runtimeURL       = flag.String("runtime-url", "", "JSON-RPC base URL advertised in the card (default -public-url)")
		rpcPath          = flag.String("rpc-path", "/", "JSON-RPC mount path")
		grpcAddr         = flag.String("grpc-addr", "", "gRPC listen address, e.g. 127.0.0.1:18994 (empty: disabled)")
		restPath         = flag.String("rest-path", "", "HTTP+JSON path prefix, e.g. /rest (empty: disabled)")
		cwd              = flag.String("cwd", "", "ACP session working directory")
		printCard        = flag.Bool("print-card", false, "print the public AgentCard JSON and exit")
		taskStoreDir     = flag.String("task-store-dir", "", "durable task store directory (empty: SDK in-memory store)")
		fileStoreDir     = flag.String("file-store-dir", "", "artifact file store directory (empty: no /files/ route)")
		fileStoreSignKey = flag.String("file-store-signing-key", "", "signing key for artifact URLs (empty: ephemeral random key)")
		// -file-store-signing-key-file reads the key from a file instead of argv
		// so the value never shows up in `ps`. Whitespace/newlines are trimmed.
		// Mutually exclusive with -file-store-signing-key.
		fileStoreSignKeyFile = flag.String("file-store-signing-key-file", "", "read the artifact URL signing key from this file (alternative to -file-store-signing-key)")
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

	bindings := a2aserver.Bindings{
		GRPCAddr: *grpcAddr,
		RESTPath: *restPath,
		BaseURL:  base,
	}
	if err := bindings.Validate(); err != nil {
		fatal(err)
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
		Bindings:    bindings,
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

	signKey, err := resolveSigningKey(*fileStoreSignKey, *fileStoreSignKeyFile)
	if err != nil {
		fatal(err)
	}
	taskStore, fileStore, err := openStores(*taskStoreDir, *fileStoreDir, signKey, strings.TrimRight(base, "/")+"/files")
	if err != nil {
		fatal(err)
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
		TaskStore: taskStore,
		FileStore: fileStore,
		RPCPath:   *rpcPath,
		Bindings:  bindings,
		PublicURL: base,
	})
	if err != nil {
		fatal(err)
	}

	if bindings.GRPCEnabled() {
		lis, err := net.Listen("tcp", bindings.GRPCAddr)
		if err != nil {
			fatal(fmt.Errorf("listen grpc %q: %w", bindings.GRPCAddr, err))
		}
		grpcSrv := grpc.NewServer()
		a2agrpc.NewHandler(srv.RequestHandler()).RegisterWith(grpcSrv)
		go func() {
			if err := grpcSrv.Serve(lis); err != nil && !errors.Is(err, grpc.ErrServerStopped) {
				slog.Error("a2a-server grpc serve", "error", err)
			}
		}()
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
		"bindings", bindings.Enabled(),
		"grpc_addr", bindings.GRPCAddr,
		"rest_path", bindings.RESTPath,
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
