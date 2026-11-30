# Build stage
FROM node:20-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json ./
ENV CI=true
RUN npm ci --legacy-peer-deps || npm install --legacy-peer-deps

COPY . .

# Same-origin defaults so the built bundle works behind ANY domain via nginx.conf reverse proxy
ARG VITE_POSTGRES_API_URL=""
ARG VITE_POSTGRES_DB_INFO="postgresql/cahy_cyberwatch"
ARG VITE_N8N_WEBHOOK_BASE="/webhook/"
ARG VITE_N8N_WEBHOOK_URL="/webhook/chat/competitions"
ARG VITE_OPENAI_API_KEY=""
ARG VITE_OPENAI_MODEL="gpt-4o-mini"
ARG VITE_OPENAI_BASE_URL="https://api.openai.com/v1"
ARG VITE_SERPER_API_KEY=""

ENV VITE_POSTGRES_API_URL=$VITE_POSTGRES_API_URL
ENV VITE_POSTGRES_DB_INFO=$VITE_POSTGRES_DB_INFO
ENV VITE_N8N_WEBHOOK_BASE=$VITE_N8N_WEBHOOK_BASE
ENV VITE_N8N_WEBHOOK_URL=$VITE_N8N_WEBHOOK_URL
ENV VITE_OPENAI_API_KEY=$VITE_OPENAI_API_KEY
ENV VITE_OPENAI_MODEL=$VITE_OPENAI_MODEL
ENV VITE_OPENAI_BASE_URL=$VITE_OPENAI_BASE_URL
ENV VITE_SERPER_API_KEY=$VITE_SERPER_API_KEY

RUN npm run build

# Production stage
FROM nginx:alpine

COPY --from=builder /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
