#!/usr/bin/env bash
# Sign a copy after Nix fixup. The authenticated closure inventory identifies
# both the signed zip and the store output that its sealed marker refers to.
set -euo pipefail
umask 077
: "${PASEO_MACOS_SIGNING_P12:?missing release identity}"
: "${PASEO_MACOS_SIGNING_PASSWORD:?missing import password}"
[[ "${PASEO_MACOS_CERT_SHA1:?missing certificate pin}" =~ ^[0-9A-Fa-f]{40}$ ]]
pin=$(tr '[:upper:]' '[:lower:]' <<< "$PASEO_MACOS_CERT_SHA1")
dir="$RUNNER_TEMP/paseo-release-macos"
name="paseo-$VERSION-macos-arm64-app.zip"
inventory="$dir/paseo-$VERSION-macos-arm64-nix-desktop.json"
work=$(mktemp -d "$RUNNER_TEMP/sign-app.XXXXXXXX")
keychain="$work/signing.keychain-db"
cert="$work/signer.pem"
trusted=false
cleanup() {
  local result=$?
  if [[ "$trusted" == true ]]; then
    sudo -n /usr/bin/security remove-trusted-cert -d "$cert" >/dev/null || result=1
  fi
  /usr/bin/security delete-keychain "$keychain" >/dev/null 2>&1 || result=1
  rm -rf "$work" || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
pw=$(/usr/bin/openssl rand -hex 32)
/usr/bin/security create-keychain -p "$pw" "$keychain"
/usr/bin/security unlock-keychain -p "$pw" "$keychain"
printf '%s' "$PASEO_MACOS_SIGNING_P12" | /usr/bin/base64 -D > "$work/key.p12"
unset PASEO_MACOS_SIGNING_P12
/usr/bin/security import "$work/key.p12" -k "$keychain" -P "$PASEO_MACOS_SIGNING_PASSWORD" -T /usr/bin/codesign >/dev/null
unset PASEO_MACOS_SIGNING_PASSWORD
rm "$work/key.p12"
/usr/bin/security set-key-partition-list -S apple-tool:,apple: -s -k "$pw" "$keychain" >/dev/null
# An imported self-signed identity may be ineligible for codesign on a fresh Mac.
# Trust only this environment's pinned leaf, for code signing on this runner.
/usr/bin/security find-certificate -p "$keychain" > "$cert"
actual=$(/usr/bin/openssl x509 -in "$cert" -noout -fingerprint -sha1 | cut -d= -f2 | tr -d ':' | tr '[:upper:]' '[:lower:]')
[[ "$actual" == "$pin" ]] || { echo "Imported certificate differs from the release pin" >&2; exit 1; }
sudo -n /usr/bin/security add-trusted-cert -d -r trustRoot -p codeSign -k "$keychain" "$cert"
trusted=true
/usr/bin/security find-identity -v -p codesigning "$keychain" | grep -Fi "$pin" >/dev/null || {
  echo "Pinned identity is unavailable for code signing in the temporary keychain" >&2
  exit 1
}
app="$work/Paseo.app"
/usr/bin/ditto "${INPUT_APP:-$OUTPUT_PATH/Applications/Paseo.app}" "$app"
chmod -R u+w "$app"
requirement="identifier \"sh.paseo.desktop\" and certificate leaf = H\"$pin\""
/usr/bin/codesign --force --deep --keychain "$keychain" --sign "$pin" --timestamp=none "$app"
/usr/bin/codesign --verify --deep --strict "-R=$requirement" "$app"
/usr/bin/ditto -c -k --keepParent --norsrc "$app" "$work/$name"
/usr/bin/ditto -x -k "$work/$name" "$work/unpacked"
/usr/bin/codesign --verify --deep --strict "-R=$requirement" "$work/unpacked/Paseo.app"
jq -e --arg output "$OUTPUT_PATH" '.outputPath == $output' "$work/unpacked/Paseo.app/Contents/Resources/paseo-nix-managed.json" >/dev/null
jq --arg name "$name" --arg sha "$(shasum -a 256 "$work/$name" | cut -d' ' -f1)" \
  --argjson bytes "$(stat -f %z "$work/$name")" --arg pin "$pin" \
  '.signedApp = {name: $name, bytes: $bytes, sha256: $sha, certificateSha1: $pin}' "$inventory" > "$work/inventory"
mv "$work/$name" "$dir/$name"
mv "$work/inventory" "$inventory"
