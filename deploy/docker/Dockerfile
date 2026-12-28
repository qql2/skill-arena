# 多阶段：Node 构建静态站 → nginx 托管 + 反代 PostgREST
FROM node:22-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

# 同源反代：前端用相对路径 /rest 打 PostgREST，天然没有 CORS
ARG VITE_DB_URL=/rest
ARG VITE_DB_KEY=
ARG VITE_TURNSTILE_SITE_KEY=
ENV VITE_DB_URL=$VITE_DB_URL \
    VITE_DB_KEY=$VITE_DB_KEY \
    VITE_TURNSTILE_SITE_KEY=$VITE_TURNSTILE_SITE_KEY
RUN npm run build

FROM nginx:1.27-alpine
COPY deploy/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
