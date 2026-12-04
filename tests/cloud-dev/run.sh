#!/usr/bin/env bash
# Runs every cloud-dev test suite (docs/cloud-dev.md). Needs chezmoi, jq, openssl and python3 with yaml.
set -uo pipefail
TEST_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
status=0
for suite in run-templates.sh run-install.sh run-token.sh run-cli.sh run-cloud-init.sh; do
  echo "== $suite"
  bash "$TEST_DIR/$suite" || status=1
done
exit "$status"
