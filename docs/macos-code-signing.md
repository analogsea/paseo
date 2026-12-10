# macOS code signing for the Nix-installed app

Install a release without importing a signing identity. The Nix output retains its
reproducible ad hoc signature. Release CI signs a separate copy of Paseo.app.
The signed release manifest authenticates the closure inventory, which names
the app archive, its digest and the signer's certificate fingerprint. The updater
checks the archive, the bundle signature and the sealed Nix output marker before
replacing the managed copy in /Applications.

## First update across the signing change

An older updater can stage the first CI-signed release because it already
authenticates the closure inventory. Its own restart command can still install
the historical ad hoc or locally signed copy. After activating the first new
release, quit the desktop app and run the updater from the **active profile**:

```sh
"$HOME/Library/Application Support/Paseo/nix-update/profile/bin/paseo-nix-update" install-app
```

This fetches the signed app if the older updater staged only the closure.
Open /Applications/Paseo.app. The release uses the existing local signing certificate. A Mac migrating
from an ad hoc installation may prompt for privacy permissions once. Subsequent releases using the same designated requirement can
reuse those grants. To inspect the installed requirement:

```sh
codesign --verify --deep --strict /Applications/Paseo.app
codesign -d -r- /Applications/Paseo.app
```

## Rollback

The updater caches the signed archive alongside the verified receipt for each
retained generation. Rollback between signed generations can run offline.
Rolling back across the cutover restores the older release from its verified
Nix closure. Its ad hoc requirement can require different privacy grants.
After reactivating a signed release with an older updater, repeat the active
profile installation above before reopening the app.

## Release identity

The release uses the original Paseo certificate to preserve grants for locally
signed installations. Its historical private Git copies preclude treating it
as exclusive to CI. The analogsea OpenTofu stack manages the GitHub environment
`macos-release-signing` and limits deployments to `dev`. Seal the PKCS#12 and
import password to that environment's GitHub Actions public key. Its public
certificate fingerprint is `PASEO_MACOS_CERT_SHA1`. The signing job imports the
identity into a temporary keychain on a fresh hosted Mac.

Keep the same release identity for routine upgrades. Treat future rotations
as another privacy-grant cutover. Provisioning secrets, retiring tracked
copies and publishing the cutover release are separate operator decisions.
