# Site SENGA (senga.afri-soft.com) : site statique Next.js (output: "export").
# Sur Render il est servi en « Static Site » ; cette image sert out/ pour un hébergement Docker.
FROM node:22-alpine AS builder
WORKDIR /app
COPY web/package*.json ./
RUN npm ci
COPY web/ ./
ARG NEXT_PUBLIC_API_URL=https://api.afri-soft.com
ARG NEXT_PUBLIC_BUILD_ID
ARG RENDER_GIT_COMMIT
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_BUILD_ID=$NEXT_PUBLIC_BUILD_ID
ENV RENDER_GIT_COMMIT=$RENDER_GIT_COMMIT
RUN npm run build

FROM node:22-alpine AS production
WORKDIR /app
COPY --from=builder /app/out ./out
COPY --from=builder /app/scripts/serve-static.mjs ./scripts/serve-static.mjs
EXPOSE 3000
ENV PORT=3000
CMD ["node", "scripts/serve-static.mjs"]
