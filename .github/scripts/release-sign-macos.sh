#!/usr/bin/env bash
# Sign a copy after Nix fixup. The authenticated closure inventory identifies
# both the signed zip and the store output that its sealed marker refers to.
set -euo pipefail
umask 077
: "${PASEO_MACOS_SIGNING_P12:?missing release identity}"
: "${PASEO_MACOS_SIGNING_PASSWORD:?missing import password}"
[[ "${PASEO_MACOS_CERT_SHA1:?missing certificate pin}" =~ ^[0-9A-Fa-f]{40}$ ]]
pin=$(tr '[:upper:]' '[:lower:]' <<< "$PASEO_MACOS_CERT_SHA1")
policy="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/release-mac-signing-policy.cjs"
node "$policy" check-pin "$pin"
dir="$RUNNER_TEMP/paseo-release-macos"
name="paseo-$VERSION-macos-arm64-app.zip"
inventory="$dir/paseo-$VERSION-macos-arm64-nix-desktop.json"
work=$(mktemp -d "$RUNNER_TEMP/sign-app.XXXXXXXX")
keychain="$work/signing.keychain-db"
# Keep the original list, including paths with spaces. Bash on macOS is 3.2.
original_keychains=()
search_changed=false
cleanup() {
  local result=$?
  if [[ "$search_changed" == true ]]; then
    /usr/bin/security list-keychains -d user -s ${original_keychains[@]+"${original_keychains[@]}"} || result=1
  fi
  /usr/bin/security delete-keychain "$keychain" >/dev/null 2>&1 || result=1
  rm -rf "$work" || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
/usr/bin/security list-keychains -d user | sed -E 's/^[[:space:]]*"//; s/"$//' > "$work/keychains"
while IFS= read -r entry; do
  original_keychains+=("$entry")
done < "$work/keychains"
pw=$(/usr/bin/openssl rand -hex 32)
/usr/bin/security create-keychain -p "$pw" "$keychain"
/usr/bin/security unlock-keychain -p "$pw" "$keychain"
printf '%s' "$PASEO_MACOS_SIGNING_P12" | /usr/bin/base64 -D > "$work/key.p12"
unset PASEO_MACOS_SIGNING_P12
/usr/bin/security import "$work/key.p12" -k "$keychain" -P "$PASEO_MACOS_SIGNING_PASSWORD" -T /usr/bin/codesign >/dev/null
unset PASEO_MACOS_SIGNING_PASSWORD
rm "$work/key.p12"
/usr/bin/security set-key-partition-list -S apple-tool:,apple: -s -k "$pw" "$keychain" >/dev/null
# On hosted macOS, codesign also requires this keychain in the user search
# list even with --keychain. Limit discovery to the imported release identity.
search_changed=true
/usr/bin/security list-keychains -d user -s "$keychain"
app="$work/Paseo.app"
/usr/bin/ditto "${INPUT_APP:-$OUTPUT_PATH/Applications/Paseo.app}" "$app"
chmod -R u+w "$app"
requirement="identifier \"sh.paseo.desktop\" and certificate leaf = H\"$pin\""
/usr/bin/codesign --force --deep --keychain "$keychain" --sign "$pin" --timestamp=none "$app"
node "$policy" sign "$pin" "$app" "$keychain" "$work"
/usr/bin/codesign --verify --deep --strict "-R=$requirement" "$app"
/usr/bin/ditto -c -k --keepParent --norsrc "$app" "$work/$name"
/usr/bin/ditto -x -k "$work/$name" "$work/unpacked"
/usr/bin/codesign --verify --deep --strict "-R=$requirement" "$work/unpacked/Paseo.app"
node "$policy" verify "$pin" "$work/unpacked/Paseo.app"
jq -e --arg output "$OUTPUT_PATH" '.outputPath == $output' "$work/unpacked/Paseo.app/Contents/Resources/paseo-nix-managed.json" >/dev/null
jq --arg name "$name" --arg sha "$(shasum -a 256 "$work/$name" | cut -d' ' -f1)" \
  --argjson bytes "$(stat -f %z "$work/$name")" --arg pin "$pin" \
  '.signedApp = {name: $name, bytes: $bytes, sha256: $sha, certificateSha1: $pin}' "$inventory" > "$work/inventory"
mv "$work/$name" "$dir/$name"
mv "$work/inventory" "$inventory"
