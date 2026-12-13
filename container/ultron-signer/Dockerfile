# ultron signer: IKA ed25519 signing with room for the ~1 GB protocol-parameter build.
# Build context is the repo root (wrangler image_build_context); only the signer's files are copied.
FROM oven/bun:1.3.9-slim
WORKDIR /app
COPY container/ultron-signer/package.json ./package.json
RUN bun install --production
COPY src/server/ultron-sol-withdraw.ts src/server/ultron-sol-withdraw.ts
COPY src/server/ultron-key.ts src/server/ultron-key.ts
COPY src/solana-cctp.ts src/solana-cctp.ts
COPY scripts/withdraw-sol-ultron.ts scripts/withdraw-sol-ultron.ts
COPY container/ultron-signer/server.ts container/ultron-signer/server.ts
ENV PASSKI_IKA_PP_CACHE=/tmp/passki-ika-pp-ed25519.bin
EXPOSE 8080
CMD ["bun", "container/ultron-signer/server.ts"]
