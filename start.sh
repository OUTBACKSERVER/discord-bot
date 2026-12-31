#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
npm install
npx prisma generate
while true; do
  npm start
  echo "Bot stopped — restarting in 5s…"
  sleep 5
done
