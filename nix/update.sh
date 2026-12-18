#!/usr/bin/env sh
set -eu

manifest=$(curl -fsS 'https://updates.discord.com/distributions/phoenix/manifests/latest?platform=linux&arch=x64&channel=development')
version=$(printf '%s' "$manifest" | jq -r '.full.host_version | map(tostring) | join(".")')
hash=$(nix hash convert --hash-algo sha256 --to sri "$(printf '%s' "$manifest" | jq -r .full.package_sha256)")

jq -n --arg version "$version" --arg hash "$hash" '{ $version, $hash }' > "$(dirname "$0")/source.json"
echo "$version"
