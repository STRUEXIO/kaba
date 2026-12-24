# Prüfung der KaBa-App ohne Gerät: Typen, Tests der Kernlogik, JS-Bundle für Android und iOS.
# Läuft in der normalen Linux-CI (docker build), native Builds machen der Mac-Runner bzw. scripts/.
FROM node:22-bookworm-slim
WORKDIR /src
ENV CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/mobile/package.json apps/mobile/
RUN pnpm install --frozen-lockfile --filter @kaba/mobile...
COPY packages/shared packages/shared
COPY apps/mobile apps/mobile
RUN pnpm --filter @kaba/shared build \
 && pnpm --filter @kaba/mobile typecheck \
 && pnpm --filter @kaba/mobile test \
 && cd apps/mobile && npx expo export --platform android --platform ios --output-dir /tmp/export \
 && ls /tmp/export/_expo/static/js/android /tmp/export/_expo/static/js/ios
