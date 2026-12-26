# [Discord Phoenix Patcher](https://discord-phoenix-patcher.vendicated.workers.dev/)

A tool to get a working Discord Phoenix build for both desktop and Android platforms.

It downloads Phoenix from Discord's server, then applies a patch to remove the account access gate.

## Website

You can use the live instance at https://discord-phoenix-patcher.vendicated.workers.dev/

Or run it yourself with

```sh
pnpm dev
```

## Run the patcher locally

1. Install [Node.js](https://nodejs.org/en/download) 24 or newer.
2. Download the [source code](https://github.com/Vendicated/DiscordPhoenixPatcher/archive/refs/heads/main.zip) and extract it.
3. Open a terminal in the extracted folder.

### Building for Desktop

Run the following command. Once done, it will print the folder containing the built app. Move this to a place you can remember, but keep all files together! Open the app by running the appropriate executable for your platform.

```sh
node scripts/patchDesktop.ts
```

The desktop patcher disables Phoenix's local build expiry timer. If your build has expired, run the patcher again and launch the new copy.

It also enables Experiments in Settings by default. Uncheck the option on the website or pass `--no-experiments` in the CLI to skip it. If either patch fails, the build continues and shows a warning.

| Platform | Executable inside the output directory |
| -------- | -------------------------------------- |
| Linux    | `DiscordDevelopment`                   |
| macOS    | `Discord Development.app`              |
| Windows  | `DiscordDevelopment.exe`               |

#### macOS code signing

Patching changes the app and invalidates Discord's signature. If the app crashes with a code signing error, quit it and run this command on the Mac, replacing the path with the location of your patched app:

```sh
codesign --force --sign - "/path/to/Discord Development.app"
```

This applies an ad-hoc signature to the app without signing its bundled helpers again. It also removes Discord's original entitlements, so some features may behave differently. The same command can be used for an app downloaded from the website after extracting the ZIP.

To patch an already downloaded `full.distro` instead of downloading it again (works offline):

```sh
node scripts/patchDesktop.ts --input full.distro --sha256 sha256-... --output discord-phoenix
```

### Enabling Experiments

You can also just enable experiments without patching the gate. This is useful if you already have Phoenix access and just want to enable Experiments.

```sh
node scripts/patchExperimentSettings.ts ./DiscordPhoenix.AppImage ./output
```

### Building for Android

Discord 361.4 and 361.5 route Rich Presence requests to Phoenix’s built-in RPC service. The patcher no longer copies your session token into the legacy cache. If an older build [signed you out on restart](https://github.com/Vendicated/DiscordPhoenixPatcher/issues/72), update and sign in again.

Run the following command. Adjust the architecture, density, package name, and output file as needed.

```sh
node scripts/patchAndroid.ts --architecture arm64_v8a --density xxhdpi --language en --package com.discord.phoenix --output phoenix.apk
```
