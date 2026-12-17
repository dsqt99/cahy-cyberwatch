# MinIO built from the official source (MinIO no longer publishes community images on Docker Hub / Quay).
FROM golang:1.24-alpine AS build
ARG MINIO_VERSION=RELEASE.2025-10-15T17-29-55Z
RUN apk add --no-cache git \
 && CGO_ENABLED=0 GOTOOLCHAIN=auto go install -trimpath -ldflags "-s -w" github.com/minio/minio@${MINIO_VERSION}

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata \
 && adduser -D -H -u 1000 minio \
 && mkdir -p /data && chown minio:minio /data
COPY --from=build /go/bin/minio /usr/bin/minio
USER minio
EXPOSE 9000 9001
VOLUME ["/data"]
ENTRYPOINT ["/usr/bin/minio"]
CMD ["server", "/data", "--console-address", ":9001"]
