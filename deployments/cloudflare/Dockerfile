FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/sms-gateway ./cmd/sms-gateway

FROM alpine:3.23
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=build /out/sms-gateway /app/sms-gateway
COPY deployments/cloudflare/start.sh /app/start.sh
EXPOSE 3000
USER 65534:65534
ENTRYPOINT ["/bin/sh", "/app/start.sh"]
