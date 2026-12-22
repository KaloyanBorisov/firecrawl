FROM node:26.15.0-slim@sha256:d1bc497dd8ceb2b022365a924f667bca16d1cfe64079911ede70f426a8346818

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ENV CI=true

RUN corepack enable && corepack prepare pnpm@11.4.0 --activate

WORKDIR /usr/src/app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY . .

ENV PLAYWRIGHT_BROWSERS_PATH=/usr/local/share/playwright

# Install Playwright dependencies
RUN pnpm exec playwright install chromium --with-deps

RUN pnpm run build

RUN chown -R node:node /usr/src/app \
  && chmod -R a+rX /usr/local/share/playwright

# Persistent login profiles (storageState JSON). A fresh named volume mounted
# here inherits this owner/mode, so the non-root service can write to it.
RUN mkdir -p /data/profiles && chown node:node /data/profiles && chmod 700 /data/profiles

ARG PORT
ENV PORT=${PORT}

EXPOSE ${PORT}

USER node

# Not through pnpm, so that the stop signal reaches the service.
CMD [ "node", "dist/api.js" ]
