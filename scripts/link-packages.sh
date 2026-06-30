#!/bin/bash
# Link all CLI packages from the monorepo for local development

set -e

cd "$(dirname "$0")/.."

echo "Building packages..."
npm run build

echo ""
echo "Linking CLI packages globally..."

# Link packages with binaries
for pkg in packages/coding-agent packages/pods packages/ai packages/mom; do
  if [ -f "$pkg/package.json" ]; then
    bin=$(cd "$pkg" && node -p "require('./package.json').bin" 2>/dev/null || echo "null")
    if [ "$bin" != "null" ] && [ "$bin" != "undefined" ]; then
      echo "  Linking $pkg..."
      (cd "$pkg" && npm link --silent)
    fi
  fi
done

echo ""
echo "Available commands:"
echo "  pi        - Coding agent (@mariozechner/pi-coding-agent)"
echo "  pi-pods   - Pod management (@mariozechner/pi)"
echo "  pi-ai     - AI provider CLI (@mariozechner/pi-ai)"
echo "  mom       - Mom CLI (@mariozechner/pi-mom)"
echo ""
echo "Run 'npm unlink -g <package>' to remove links."
