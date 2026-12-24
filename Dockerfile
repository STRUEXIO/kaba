# KaBa bundles the API, real-time service and web interface in one image.
# The build runs type checks and tests. The final image uses production dependencies.

FROM node:22-bookworm-slim AS build
WORKDIR /src
ENV CI=true
RUN corepack enable

# Install dependencies first to reuse cached layers.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/mobile/package.json apps/mobile/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile

COPY . .
ARG KABA_VERSION=0.108.1
ENV KABA_VERSION=${KABA_VERSION}
RUN node tools/source.mjs && pnpm --filter @kaba/shared build \
 && pnpm -r typecheck \
 && pnpm -r test \
 && pnpm --filter @kaba/web build \
 && pnpm --filter @kaba/server build \
 && pnpm --filter @kaba/server deploy --prod --legacy /out \
 && node tools/runtime.mjs /out /runtime

# Optional integration test target. No test dependencies enter the final image.
FROM build AS integration
RUN apt-get update && apt-get install -y --no-install-recommends chromium poppler-utils libheif-examples \
    libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-draw-nogui \
    fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea \
 && rm -rf /var/lib/apt/lists/*
ENV KABA_CHROMIUM_PATH=/usr/bin/chromium KABA_OFFICE=/usr/bin/soffice
CMD ["pnpm","--filter","@kaba/server","test"]

FROM node:22-bookworm-slim
# Use Debian Chromium and local fonts for PDF reports without runtime downloads.
# Decode HEIC with heif-convert because the bundled libvips lacks HEVC decoding.
# Use headless LibreOffice with Carlito and Caladea as metric-compatible fonts.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-dejavu-core \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui libreoffice-draw-nogui \
      fonts-crosextra-carlito fonts-crosextra-caladea \
      libheif-examples \
 && rm -rf /var/lib/apt/lists/*
ARG KABA_VERSION=0.108.1
ENV NODE_ENV=production \
    KABA_VERSION=${KABA_VERSION} \
    KABA_PORT=3000 \
    KABA_DATA_DIR=/data \
    KABA_PUBLIC_DIR=/app/public \
    KABA_CHROMIUM_PATH=/usr/bin/chromium \
    KABA_OFFICE=/usr/bin/soffice
WORKDIR /app
COPY --from=build /runtime/ /app/
COPY LICENSE THIRD_PARTY_NOTICES.txt SUPPLEMENTAL_NOTICES.txt /app/licenses/
COPY docs/licenses/ /app/licenses/
RUN dpkg-query -W -f='${binary:Package}\t${Version}\t${source:Package}\t${source:Version}\n' > /app/licenses/debian-runtime.tsv
COPY --from=build /src/apps/web/dist /app/public
COPY --from=build /src/kaba-source.tar.gz /app/public/kaba-source.tar.gz
# Smoke test PDF creation with Chromium and playwright-core.
RUN node -e "import('playwright-core').then(async ({ chromium }) => { const b = await chromium.launch({ executablePath: process.env.KABA_CHROMIUM_PATH, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); const p = await b.newPage(); await p.setContent('<p>Prüfung äöü</p>'); const pdf = await p.pdf(); await b.close(); if (pdf.length < 500) process.exit(1); console.log('PDF ok', pdf.length); })"
# Smoke test spreadsheet conversion with the Office preview settings.
RUN cd /tmp && printf 'Posten,Betrag\nBühne,1200\n' > t.csv \
 && soffice -env:UserInstallation=file:///tmp/lo --headless --convert-to 'pdf:calc_pdf_Export:{"SinglePageSheets":{"type":"boolean","value":"true"}}' --outdir /tmp/out t.csv \
 && test -s /tmp/out/t.pdf && rm -rf /tmp/lo /tmp/out /tmp/t.csv
RUN command -v heif-convert
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--enable-source-maps", "dist/index.js"]

LABEL org.opencontainers.image.title="KaBa" \
      org.opencontainers.image.description="Kanban for teams" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
