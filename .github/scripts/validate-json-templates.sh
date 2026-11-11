#!/bin/bash

set -euo pipefail

echo "🔍 Validating JSON templates..."

DATA_FILE="${1:-.github/ci-chezmoi-data.json}"

if [[ ! -f "$DATA_FILE" ]]; then
  echo "❌ Data file not found: $DATA_FILE"
  exit 1
fi

# Render using the same source root as apply. A modify-template emits another
# template first; validate its result with an empty destination as initial input.
check_template() {
    local template="$1"
    local rendered

    echo "Checking $template..."
    if ! rendered=$(chezmoi execute-template --source home --config-format json --config "$DATA_FILE" --file "$template"); then
        return 1
    fi
    if [[ "$rendered" == *'{{/* chezmoi:modify-template */}}'* ]]; then
        if ! rendered=$(chezmoi execute-template --source home --config-format json --config "$DATA_FILE" --with-stdin "$rendered" < /dev/null); then
            return 1
        fi
    fi
    # -s also rejects empty output; jq empty alone accepts it as valid JSON.
    if ! printf '%s\n' "$rendered" | jq -e -s 'length == 1' > /dev/null; then
        return 1
    fi
    echo "✅"
}

# Check all JSON templates (excluding node_modules)
ERRORS=0
while IFS= read -r -d '' template; do
    if ! check_template "$template"; then
        ERRORS=$((ERRORS + 1))
    fi
done < <(find home -name "*.json.tmpl" -type f -not -path "*/node_modules/*" -print0)

if [ "$ERRORS" -gt 0 ]; then
    echo "❌ Found $ERRORS invalid template(s)"
    exit 1
else
    echo "✅ All JSON templates are valid"
fi
