#!/bin/sh
set -e
# Un volume de données neuf (volume Docker, dossier de l'hôte) appartient souvent à root :
# on corrige ses droits, puis l'application tourne sous l'utilisateur « node », sans privilèges.
if [ "$(id -u)" = "0" ]; then
  DATA_DIR="$(dirname "${DATABASE_PATH:-/app/data/boutique.db}")"
  mkdir -p "$DATA_DIR"
  chown -R node:node "$DATA_DIR"
  exec su-exec node "$@"
fi
exec "$@"
