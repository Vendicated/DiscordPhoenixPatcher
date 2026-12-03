# Phoenix Patcher

## Website

Run with `pnpm dev`. Only supports Android

## Node CLI

Use Node.js 24 or newer.

### Desktop

- Open the manifest for your platform:
    - Linux: [x64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=x64&channel=development&platform=linux), [arm64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=arm64&channel=development&platform=linux)
    - macOS: [x64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=x64&channel=development&platform=osx), [arm64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=arm64&channel=development&platform=osx)
    - Windows: [x64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=x64&channel=development&platform=win), [arm64](https://updates.discord.com/distributions/phoenix/manifests/latest?arch=arm64&channel=development&platform=win)
- Download the `full.distro`, which is a brotli'd tarball
- Run `brotli -d full.distro -o full.tar` then `tar -xvf full.tar` to extract it. Or 7zip can probably do it too
- Put `bin/discord-phoenix` (Linux), `Discord Phoenix.app/Contents/MacOS/Discord` (macOS) or `Discord.exe` (Windows) in this directory
- Run `node scripts/patchDesktop.ts` to patch in-place
- Replace the actual binary with the patched one
- You should be able to login

On macOS, the CLI expects a copy of the single-architecture executable named `Discord`. Patching invalidates Discord's code signature, and macOS may refuse to run the modified app. An ad-hoc signature can verify the modified code locally, but only Discord can sign it with its Developer ID. The CLI leaves re-signing to the user.

### Android

```sh
node scripts/patch.ts --architecture arm64_v8a --density xxhdpi --language en \
    --package com.example.phoenix --output phoenix.apk
```

To use APKs already on disk, add `--input DIRECTORY`. The directory must contain `base.apk` and the three selected `config.*.apk` files. Run `pnpm patch-apk --help` for all options.

The CLI generates a private signing key at `$XDG_STATE_HOME/phoenix-android-patcher/cli-signing-key.json`, defaulting to `~/.local/state/phoenix-android-patcher/cli-signing-key.json`. Existing installations continue using their key in the old `discord-phoenix` directory. Use `--key FILE` to choose another location. Keep this file for updates. Browser profiles and the CLI generate independent keys.
