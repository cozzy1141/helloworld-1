BIN     := bridge
VERSION ?= 1.0.0
LDFLAGS := -s -w -X main.Version=$(VERSION)

.PHONY: all build test regress vet clean image

all: build

build:
	CGO_ENABLED=0 go build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN) ./cmd/bridge

vet:
	go vet ./...

test:
	go test ./...

regress: build
	bash test/regress.sh ./$(BIN)

image:
	cp $(BIN) space/bridge
	docker build -t bridge-runner:$(VERSION) -f space/Dockerfile space/

clean:
	rm -f $(BIN) space/bridge
