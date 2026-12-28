# ==============================================================================
# OpenScience.ph Sovereign Cocoon ATProto PDS Container
# Target: ghcr.io/pinoyseoul/cocoon:latest
# Base: https://github.com/haileyok/cocoon
# ==============================================================================
FROM golang:1.27.5-bookworm AS cocoon-builder

WORKDIR /src
RUN git clone --depth 1 https://github.com/haileyok/cocoon.git .
ENV CGO_CFLAGS="-g -O2 -DHAVE_FDATASYNC=1"
RUN GIT_VERSION=$(git describe --tags --long --always || echo "dev-local") && \
    go mod tidy && \
    go build -ldflags "-X main.Version=$GIT_VERSION" -o /cocoon ./cmd/cocoon

FROM golang:1.23-bookworm AS portal-builder
WORKDIR /portal
COPY portal/go.mod ./
COPY portal/main.go ./
RUN go mod tidy && go build -o /openscience-pds-portal ./main.go

FROM debian:bookworm-slim
RUN apt-get update && \
    apt-get install -y dumb-init ca-certificates curl && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /
RUN mkdir -p /data/cocoon
COPY --from=cocoon-builder /cocoon /cocoon
COPY --from=portal-builder /openscience-pds-portal /openscience-pds-portal

ENTRYPOINT ["dumb-init", "--"]
CMD ["/openscience-pds-portal", "run"]
