FROM node:22-alpine

WORKDIR /app
COPY package.json server.js providers.pricing.json ./
COPY lib ./lib
COPY public ./public

ENV HOST=0.0.0.0
ENV PORT=7860
# Hugging Face Spaces: mount a Storage Bucket at /data to keep keys/users across restarts.
ENV STATE_FILE=/data/state.json

RUN mkdir -p /data && chown -R node:node /app /data
USER node
EXPOSE 7860

CMD ["node", "server.js"]
