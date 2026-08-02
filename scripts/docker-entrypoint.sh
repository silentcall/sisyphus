#!/bin/sh
set -eu

state_dir=/var/lib/sisyphus
backup_dir=/var/backups/sisyphus
seed_config=/opt/sisyphus/defaults/gridbot.config.json
state_config=$state_dir/gridbot.config.json

if [ "$(id -u)" -eq 0 ]; then
  chown -R sisyphus:sisyphus "$state_dir" "$backup_dir"
  chmod 0700 "$state_dir" "$backup_dir"
  if [ ! -e "$state_config" ]; then
    cp "$seed_config" "$state_config"
    chown sisyphus:sisyphus "$state_config"
    chmod 0600 "$state_config"
  fi
  exec gosu sisyphus "$@"
fi

if [ ! -r "$state_config" ]; then
  echo "sisyphus: state config is missing or unreadable: $state_config" >&2
  exit 1
fi
exec "$@"
