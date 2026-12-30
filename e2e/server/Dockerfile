FROM oven/bun:1@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8
WORKDIR /opt/sandbox
COPY --chmod=0644 package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY --chmod=0644 server.ts cad-provider.ts ./
EXPOSE 9090
# The image's own unprivileged user. The server only reads its files and listens above 1024.
USER bun
CMD ["bun", "server.ts"]
