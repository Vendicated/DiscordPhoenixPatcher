# Patch an installed Windows Canary

This local extension uses the upstream Phoenix host gate patch on the newest
`phoenix-<version>\DiscordCanary.exe` inside `%LOCALAPPDATA%\DiscordCanary`.
It does not download Discord, inject Sunbird, enable Experiments, modify account
settings, or touch Electron's `app-*` directories, plugins, or user data.
The upstream patch engine is unchanged. The installed-Canary flow is selected through the regular desktop command when `--input` names a directory.

Node.js 24 or newer is required. No package installation is needed for this command.

Inspect without writing:

```powershell
node scripts/patchDesktop.ts --input "$env:LOCALAPPDATA\DiscordCanary"
```

Close the target Phoenix client, then apply:

```powershell
node scripts/patchDesktop.ts --input "$env:LOCALAPPDATA\DiscordCanary" --apply
```

An explicit installation root is also supported:

```powershell
node scripts/patchDesktop.ts --input "C:\path\to\DiscordCanary" --apply
```

The command prints the selected executable, hashes and patch offsets. Launch the
printed executable directly, not `Sunbird.exe` or `Sunbird.lnk`.

Only known gate functions identified by the upstream patch engine are changed.
An unsupported or incomplete build is rejected rather than falling back to an
older build or guessing an address. Replacement is staged on the same volume,
checked against the original hash, and rolled back on a replacement failure.
The temporary original is deleted after a successful replacement; no persistent
backup is kept. If rollback fails, its path is printed and retained.

Patching invalidates the executable's digital signature. Discord's updater may
replace the patched executable, and newly installed versions are not patched
automatically. Re-run the command after updates. There is no scheduled task or
persistent watcher. Reinstalling a clean official build restores the original.

Tests:

```powershell
node --test scripts/lib/installedCanary.test.ts
```
