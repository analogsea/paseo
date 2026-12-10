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
Open /Applications/Paseo.app. macOS may require you to reapprove the privacy
permissions you use because the new certificate changes the app's designated
requirement. Subsequent releases using the same designated requirement can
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

Use a fresh signing identity for the first CI-signed release. The retired
private key was previously tracked in Git. Deleting current copies cannot
revoke historical copies or make the old identity exclusive to CI.

Configure the protected GitHub environment `macos-release-signing` for the
release branch. Store the base64 PKCS#12 identity in `PASEO_MACOS_SIGNING_P12`,
its password in `PASEO_MACOS_SIGNING_PASSWORD`, and the expected certificate
SHA-1 fingerprint (40 hex digits) in the environment variable
`PASEO_MACOS_CERT_SHA1`. Keep an encrypted recovery copy. The fingerprint
identifies the certificate for codesign. SHA-256 authenticates the archive.

Keep the same release identity for routine upgrades. Treat future rotations
as another privacy-grant cutover. Provisioning secrets, retiring tracked
copies and publishing the cutover release are separate operator decisions.
