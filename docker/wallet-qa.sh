#!/bin/sh
set -eu

# Static export and regular Next use the same build directory, in this order.
npm run typecheck
npm run lint
npm run test:wallet
npm run build:worker
npm run test:worker
npm run test:worker-guard
npm run test:d1
npm run test:wallet:artifact
npm run build
npm run e2e:wallet
echo 'Docker development server (Chromium, loopback)'
./node_modules/.bin/playwright test --config scripts/docker-dev.config.ts
