#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/../../site"
npx --no-install playwright install "$@" chromium

launch_chromium() {
  node --input-type=module <<'JS'
import { chromium } from "playwright";

const browser = await chromium.launch();
try {
    const page = await browser.newPage();
    await page.goto("about:blank");
} finally {
    await browser.close();
}
JS
}

if ! launch_chromium; then
  npx --no-install playwright install-deps chromium
  launch_chromium
fi
