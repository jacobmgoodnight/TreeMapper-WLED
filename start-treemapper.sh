#!/bin/sh
# TreeMapper for Mac / Linux: installs what it needs on the first run, then starts the app.
cd "$(dirname "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Get version 22 or newer from https://nodejs.org and run this again."
  exit 1
fi
if [ ! -d node_modules/express ]; then
  echo "First start: installing what TreeMapper needs..."
  npm ci --omit=dev || { echo "The install failed. Check the internet connection and try again."; exit 1; }
fi
echo "Starting TreeMapper. Press Ctrl+C to stop (the tree goes back to WLED)."
exec node server/index.js
