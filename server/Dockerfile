# Every Tongue as one container: the site, the api/ functions and an in-memory
# store (selfhost/serve.ts). No Vercel, Upstash or Supabase needed.
#
#   docker compose up -d          (compose.yaml, beside this file)
#
# Vercel never reads this file; production is still built by Vercel from
# package.json (DEPLOY.md).

FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
# Optional build-time settings (DEPLOY.md, "The domain and address the app
# shows"). Leave them empty for a plain self-hosted copy.
ARG VITE_PUBLIC_SITE_HOST=""
ARG VITE_CONTACT_EMAIL=""
ARG VITE_SUPABASE_URL=""
ARG VITE_SUPABASE_PUBLISHABLE_KEY=""
# Plans and billing: off unless "true" (DEPLOY.md, "Billing is off by default").
# Pass it as a build arg: it is copied into the runtime env below, so the
# pages and the server always agree. Setting it only at `docker run -e`
# would turn the server's side on and leave the pages' side off.
ARG VITE_BILLING_ENABLED=""
RUN npm run build:selfhost

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=8080
# The server reads the same switch at run time; keep the two in step.
ARG VITE_BILLING_ENABLED=""
ENV VITE_BILLING_ENABLED=${VITE_BILLING_ENABLED}
COPY --from=build /app/selfhost/dist ./selfhost/dist
COPY --from=build /app/web/dist ./web/dist
USER node
EXPOSE 8080
CMD ["node", "selfhost/dist/serve.mjs"]
