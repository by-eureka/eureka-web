#!/usr/bin/env bash
# Install Bubblewrap on this host and let it create user namespaces (Ubuntu 24.04's AppArmor
# policy forbids that to ordinary programs), so the harness's verifier can run directly and
# the worker stops using the container shim in this directory.
#
#   ~/eureka-web/verify-shim/install-bubblewrap.sh        (asks for your sudo password)
#
# Safe to run again. It changes nothing but the bubblewrap package and /etc/apparmor.d/bwrap.
set -euo pipefail

sudo apt-get install -y bubblewrap
sudo tee /etc/apparmor.d/bwrap >/dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap

if bwrap --unshare-all --ro-bind / / true; then
    echo "OK: Bubblewrap works on this host."
    echo "Restart the worker to use it:  cd ~/eureka-web && ./stop.sh && ./start.sh"
else
    echo "Bubblewrap is installed but still cannot create a user namespace; the worker keeps using the container shim." >&2
    exit 1
fi
