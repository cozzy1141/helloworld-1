BIN     := bridge
VERSION ?= 1.0.0
LDFLAGS := -s -w -X main.Version=$(VERSION)
DIST    := dist/bridge-$(VERSION)

.PHONY: all build test regress vet bundle clean

all: build

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN) ./cmd/bridge

vet:
	go vet ./...

test:
	go test ./...

regress: build
	bash test/reverse_test.sh ./$(BIN)

# 二进制分发包：bridge + systemd unit（执行端/控制面）+ env 模板 + 安装器。
# 全部是纯二进制，不依赖 Docker / 容器运行时，也没有任何云厂商启停脚本。
bundle: build
	@rm -rf $(DIST)
	@mkdir -p $(DIST)
	install -m 755 $(BIN)                                  $(DIST)/bridge
	install -m 644 deploy/systemd/bridge-runner-connect.service $(DIST)/bridge-runner-connect.service
	install -m 644 deploy/systemd/bridge-relay.service     $(DIST)/bridge-relay.service
	install -m 644 deploy/systemd/relay.env.example        $(DIST)/relay.env.example
	install -m 755 deploy/install-binary.sh                $(DIST)/install.sh
	cp README.md $(DIST)/README.md
	@tar czf $(DIST).tar.gz -C dist bridge-$(VERSION)
	@echo "已生成 $(DIST).tar.gz"; ls -lh $(DIST).tar.gz

clean:
	rm -f $(BIN)
	rm -rf dist
