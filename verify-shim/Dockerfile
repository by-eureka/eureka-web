# Runs the harness's verifier commands (Bubblewrap + Lake's comparator) for
# verify-shim/systemd-run on hosts where unprivileged user namespaces are
# blocked outside containers. The Lean toolchain itself is mounted from the host.
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends \
    bubblewrap uidmap git ca-certificates libc6-dev libgmp10 libuv1t64 \
    && rm -rf /var/lib/apt/lists/* \
    # Lake's sandbox expects the session's runtime directory, as on a logged-in host.
    && mkdir -p /run/user/0 && chmod 1777 /run/user && chmod 700 /run/user/0
ENV HOME=/tmp
