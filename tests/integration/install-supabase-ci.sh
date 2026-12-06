#!/usr/bin/env bash
set -euo pipefail
cd "$RUNNER_TEMP"
curl --fail --location --retry 3 https://github.com/supabase/cli/releases/download/v3.5.0/supabase_3.5.0_linux_amd64.tar.gz -o supabase.tar.gz
echo 'bde26c74b368a8f564e931fd2094c1549405ed62e047e42238eb8e38a9fa869c  supabase.tar.gz' | sha256sum --check -
tar -xzf supabase.tar.gz supabase
echo "$RUNNER_TEMP" >> "$GITHUB_PATH"
