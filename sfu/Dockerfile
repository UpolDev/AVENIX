FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod ./
COPY . .
RUN go mod tidy && CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/avenix-sfu .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates
WORKDIR /app
COPY --from=build /out/avenix-sfu /usr/local/bin/avenix-sfu
EXPOSE 8080/tcp
ENTRYPOINT ["/usr/local/bin/avenix-sfu"]
