BIN     := bridge
VERSION ?= 1.0.0
DOCKER_VERSION ?= $(VERSION)
LDFLAGS := -s -w -X main.Version=$(VERSION)
DIST    := dist/bridge-$(VERSION)

.PHONY: all build test regress e2e realtest vet bundle clean \
	docker-build docker-relay docker-executor docker-smoke

all: build

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN) ./cmd/bridge

vet:
	go vet ./...

test:
	go test ./...

regress: build
	bash test/regress.sh ./$(BIN)
	bash test/reverse_test.sh ./$(BIN)
	bash test/relay_groups_regress.sh ./$(BIN)

# 全量端到端：端口与线上（18880/19001）错开，不触碰生产进程。
e2e: build
	bash test/regress.sh ./$(BIN)
	bash test/reverse_test.sh ./$(BIN)
	bash test/relay_groups_regress.sh ./$(BIN)
	bash test/lifecycle_regress.sh ./$(BIN)
	bash test/mixed_regress.sh ./$(BIN)
	bash test/api_contract.sh ./$(BIN)
	bash test/placement_regress.sh ./$(BIN)

# 实机回测：需要真实模型端点密钥（只经环境变量传入）。
realtest: build
	@: $${MOX_KEY:?需要 MOX_KEY 环境变量}
	bash test/real_agent_test.sh ./$(BIN)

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
	install -m 755 deploy/apply-v2.sh                      $(DIST)/apply-relay.sh
	install -m 755 deploy/apply-runner.sh                  $(DIST)/apply-runner.sh
	cp README.md $(DIST)/README.md
	@sha256sum $(DIST)/bridge | sed 's| $(DIST)/| |' > $(DIST)/bridge.sha256
	@tar czf $(DIST).tar.gz -C dist bridge-$(VERSION)
	@echo "已生成 $(DIST).tar.gz"; ls -lh $(DIST).tar.gz

# Docker 镜像：分发端 relay / 执行端 executor（可选交付方式）
docker-build: docker-relay docker-executor

docker-relay:
	docker build --target relay --build-arg VERSION=$(DOCKER_VERSION) \
		-t bridge-relay:$(DOCKER_VERSION) -f deploy/docker/Dockerfile .

docker-executor:
	docker build --target executor --build-arg VERSION=$(DOCKER_VERSION) \
		-t bridge-executor:$(DOCKER_VERSION) -f deploy/docker/Dockerfile .

docker-smoke:
	RELAY_IMAGE=bridge-relay:$(DOCKER_VERSION) \
	EXECUTOR_IMAGE=bridge-executor:$(DOCKER_VERSION) \
	bash deploy/docker/smoke-test.sh

clean:
	rm -f $(BIN)
	rm -rf dist
