# Needs CGO, pkg-config, libopus, and libFLAC.
TAGS := nolibopusfile
export CGO_ENABLED := 1

.PHONY: build test clean

build:
	mkdir -p dist
	go build -tags $(TAGS) -o dist/solocast ./client

test:
	go test -tags $(TAGS) ./...

clean:
	rm -rf dist
