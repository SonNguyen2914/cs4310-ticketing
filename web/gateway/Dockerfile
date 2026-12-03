# Live-inventory gateway plus the real C ticket server (CAS build) in one image.
# Build from the repo root:
#   docker build -f web/gateway/Dockerfile -t cs4310-gateway .
#   docker run --rm -p 8080:8080 cs4310-gateway
# Only the gateway's port is published; the C server listens inside the container.
FROM debian:bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends gcc make libc6-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
COPY Makefile ./
COPY src ./src
COPY fixed ./fixed
COPY broken ./broken
COPY loadgen ./loadgen
RUN make bin/server-cas

FROM node:22-bookworm-slim
WORKDIR /app
COPY --from=build /src/bin/server-cas /app/server-cas
COPY web/gateway/gateway.js web/gateway/server.js /app/gateway/
COPY web/public/venue.json /app/public/venue.json
# The page is served from this origin; browsers there may call the gateway.
ENV TICKET_SERVER_BIN=/app/server-cas PORT=8080 TRUST_PROXY=1 NODE_ENV=production \
    ALLOWED_ORIGINS=https://cs4310.namson.dev,https://cs4310-ticketing.vercel.app
USER node
EXPOSE 8080
CMD ["node", "gateway/server.js"]
