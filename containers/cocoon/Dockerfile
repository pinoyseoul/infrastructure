# ==============================================================================
# OpenScience.ph Sovereign Cocoon ATProto PDS Container
# Target: ghcr.io/pinoyseoul/cocoon:latest
# Base: ghcr.io/haileyok/cocoon:latest
# ==============================================================================
FROM ghcr.io/haileyok/cocoon:latest AS cocoon-base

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
COPY --from=cocoon-base /cocoon /cocoon
COPY --from=portal-builder /openscience-pds-portal /openscience-pds-portal

ENTRYPOINT ["dumb-init", "--"]
CMD ["/openscience-pds-portal", "run"]
