#!/bin/sh
set -eu

state_dir=/var/lib/sisyphus
seed_config=/opt/sisyphus/defaults/gridbot.config.json
state_config=$state_dir/gridbot.config.json

# One path, whoever we are. The image sets USER sisyphus and a fresh named
# volume inherits the image directory's sisyphus ownership, so seeding needs no
# privilege at all.
#
# There used to be a root branch here that chowned the volume and re-executed
# through gosu. It could not work under compose.yaml's cap_drop: ALL — root
# without CAP_CHOWN and CAP_DAC_OVERRIDE can neither chown the volume nor
# traverse it — and once USER sisyphus was added it stopped being reachable at
# all. Removing it also removed gosu, a Go binary carrying every golang CVE in
# the image.
if [ ! -e "$state_config" ]; then
  cp "$seed_config" "$state_config"
  chmod 0600 "$state_config"
fi

if [ ! -r "$state_config" ]; then
  echo "sisyphus: state config is missing or unreadable: $state_config" >&2
  exit 1
fi
exec "$@"
