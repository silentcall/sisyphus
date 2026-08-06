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

# The normal path: the image sets USER sisyphus, and a fresh named volume
# inherits the image directory's sisyphus ownership, so seeding needs no
# privilege. Doing it here rather than in the root branch above is what keeps
# the container compatible with cap_drop: ALL.
if [ ! -e "$state_config" ]; then
  cp "$seed_config" "$state_config"
  chmod 0600 "$state_config"
fi

if [ ! -r "$state_config" ]; then
  echo "sisyphus: state config is missing or unreadable: $state_config" >&2
  exit 1
fi
exec "$@"
