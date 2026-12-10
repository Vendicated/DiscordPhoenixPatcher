import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, openAsBlob } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createBrotliDecompress } from "node:zlib";

import { desktopFiles, type DesktopPatchOptions, desktopZip } from "../src/desktop/archive.ts";
import {
    type architectures,
    downloadDesktopPackage,
    getDesktopPackage,
    isArchitecture,
    isPlatform,
    type platforms
} from "../src/desktop/download.ts";
import { patchCanaryX64 } from "../src/desktop/canary/x64.ts";
import { writeArchive } from "./lib/archiveOutput.ts";
import { checkOutput } from "./lib/output.ts";
import { createProgressDisplay, trackBytes } from "./lib/progress.ts";

const progress = createProgressDisplay();

async function extractDesktop(
    tar: Blob,
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    directory: string,
    options: DesktopPatchOptions
) {
    const total = tar.size;
    for await (const { name, file, permissions, start } of desktopFiles(tar, platform, arch, options)) {
        const parts = name.split("/");
        if (process.platform === "win32" && parts.some(part => /[ .]$/.test(part))) {
            throw new Error(`Invalid Windows file path: ${name}`);
        }
        const destination = join(directory, ...parts);
        await mkdir(dirname(destination), { recursive: true });

        const status = `Extracting ${name}`;
        const stream = file.pipeThrough(
            trackBytes(bytesRead => progress.update({ status, completed: start + bytesRead, total }))
        );
        await pipeline(stream, createWriteStream(destination, { flags: "wx", mode: permissions }));
    }
}

async function writeDesktopDirectory(
    tar: Blob,
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    destination: string,
    force: boolean,
    options: DesktopPatchOptions
) {
    const stagingDirectory = await mkdtemp(join(dirname(destination), ".discord-phoenix-"));
    const staging = join(stagingDirectory, "app");
    const backup = join(stagingDirectory, "previous");
    let keepBackup = false;
    try {
        await extractDesktop(tar, platform, arch, staging, options);
        const replacing = checkOutput(destination, force, "directory");
        if (replacing) {
            await rename(destination, backup);
        }
        try {
            await rename(staging, destination);
        } catch (error) {
            if (replacing) {
                try {
                    await rename(backup, destination);
                } catch (restoreError) {
                    keepBackup = true;
                    throw new Error(`Could not replace or restore ${destination}. Previous output is at ${backup}.`, {
                        cause: new AggregateError([error, restoreError])
                    });
                }
            }
            throw error;
        }
    } finally {
        if (!keepBackup) {
            await rm(stagingDirectory, { recursive: true, force: true });
        }
    }
}

function parseSha256(value: string) {
    if (/^[a-f0-9]{64}$/i.test(value)) {
        return value.toLowerCase();
    }
    const sri = /^sha256-([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (sri) {
        const digest = Buffer.from(sri[1], "base64");
        if (digest.length === 32) {
            return digest.toString("hex");
        }
    }
    throw new Error("--sha256 must be a 64-character hex digest or a sha256-<base64> SRI hash.");
}

async function openLocalArchive(input: string, sha256?: string) {
    const path = resolve(input);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile()) {
        throw new Error(`Input archive not found: ${input}`);
    }
    const archive = await openAsBlob(path);
    return {
        body: archive.stream(),
        sha256,
        size: archive.size
    };
}

async function regularFile(path: string) {
    const info = await lstat(path).catch(() => undefined);
    return info?.isFile() === true;
}

async function resolveCanary(root: string) {
    const directory = await realpath(root);
    const builds = (await readdir(directory, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && /^phoenix-\d+(?:\.\d+)*$/.test(entry.name))
        .map(entry => ({ name: entry.name, version: entry.name.slice(8).split(".").map(BigInt) }))
        .sort((a, b) => {
            for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
                const left = a.version[i] ?? 0n;
                const right = b.version[i] ?? 0n;
                if (left !== right) return left > right ? -1 : 1;
            }
            return a.name.localeCompare(b.name);
        });
    if (!builds.length) throw new Error(`No phoenix-<version> build in ${directory}`);
    // Do not silently fall back to an older build if the newest is incomplete.
    const app = join(directory, builds[0].name);
    const exe = join(app, "DiscordCanary.exe");
    if (!(await regularFile(exe)) || !(await regularFile(join(app, "discord_media.exe")))) {
        throw new Error(`The newest build is not a complete Canary Phoenix installation: ${app}`);
    }
    if (await lstat(join(app, "Update.exe")).catch(() => undefined)) {
        throw new Error(`Refusing an Electron/Squirrel directory: ${app}`);
    }
    return exe;
}

function sha256(bytes: Uint8Array) {
    return createHash("sha256").update(bytes).digest("hex");
}

async function assertUnchanged(exe: string, expectedHash: string) {
    if (sha256(await readFile(exe)) !== expectedHash) {
        throw new Error("The executable changed during patching; refusing to overwrite it. Run again.");
    }
}

function assertStopped(exe: string) {
    try {
        execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
            "$ErrorActionPreference='Stop'; $p=@(Get-Process -Name DiscordCanary -ErrorAction SilentlyContinue); " +
            "foreach($item in $p) { if (!$item.Path -or $item.Path -eq $env:PHOENIX_PATCH_TARGET) { exit 10 } }"
        ], { env: { ...process.env, PHOENIX_PATCH_TARGET: exe }, stdio: "pipe" });
    } catch (error) {
        if (typeof error === "object" && error !== null && "status" in error && error.status === 10) {
            throw new Error("Target Canary is running. Close it before applying the patch.");
        }
        throw error;
    }
}

async function patchInstalledCanary(root: string, apply: boolean) {
    if (process.platform !== "win32") throw new Error("Installed Canary patching is supported on Windows only");
    const exe = await resolveCanary(root);
    const original = await readFile(exe);
    const originalHash = sha256(original);
    const { patched, offsets, changedBytes } = patchCanaryX64(original);
    console.log(`Target: ${exe}`);
    console.log(`Original SHA256: ${originalHash}`);
    console.log(`Gate offsets: ${offsets.map(offset => "0x" + offset.toString(16)).join(", ")}`);
    console.log(`Changed bytes: ${changedBytes}`);
    if (!changedBytes) {
        console.log("Gate patch already present; no files changed.");
        return;
    }
    if (!apply) {
        console.log("Inspection only; no files changed. Use --apply to patch this executable.");
        return;
    }
    const patchedHash = sha256(patched);
    assertStopped(exe);
    const stage = await mkdtemp(join(dirname(exe), ".phoenix-gate-"));
    const replacement = join(stage, "patched.exe");
    const previous = join(stage, "previous.exe");
    let keepStage = false;
    try {
        await writeFile(replacement, patched, { flag: "wx" });
        if (sha256(await readFile(replacement)) !== patchedHash) throw new Error("Staged file verification failed");
        assertStopped(exe);
        await assertUnchanged(exe, originalHash);
        await rename(exe, previous);
        try {
            await rename(replacement, exe);
            if (sha256(await readFile(exe)) !== patchedHash) throw new Error("Installed file verification failed");
        } catch (error) {
            try {
                await rm(exe, { force: true });
                await rename(previous, exe);
            } catch (restoreError) {
                keepStage = true;
                throw new Error(`Restore failed. Original executable is at ${previous}`, {
                    cause: new AggregateError([error, restoreError])
                });
            }
            throw error;
        }
    } finally {
        if (!keepStage) await rm(stage, { recursive: true, force: true });
    }
    console.log(`Applied SHA256: ${patchedHash}`);
    console.log("Gate patch applied and verified. No Sunbird launcher or DLL is required.");
}

async function main() {
    const { values } = parseArgs({
        options: {
            platform: { type: "string" },
            architecture: { type: "string" },
            input: { type: "string" },
            apply: { type: "boolean", default: false },
            sha256: { type: "string" },
            output: { type: "string" },
            force: { type: "boolean", short: "f", default: false },
            "no-experiments": { type: "boolean" },
            help: { type: "boolean", short: "h" }
        }
    });
    if (values.help) {
        console.log(
            `
Usage: pnpm patch-desktop [--input FILE.distro|CANARY_DIRECTORY] [--sha256 HASH] [--platform linux|osx|win] [--architecture x64|arm64] [--output PATH] [--force|-f] [--no-experiments]

Without --input, downloads the latest Phoenix build for this computer's platform and architecture.
With a FILE.distro --input, patches an already downloaded archive instead, which also works offline.
With a CANARY_DIRECTORY --input on Windows, inspects the newest installed Canary Phoenix build. Add --apply to replace its executable after verification.
--sha256 accepts a hex digest or an SRI hash (sha256-…) and verifies an input archive.
--no-experiments skips the optional patch that enables Experiments in Settings.
Archive inputs save the patched app to a directory. Use --output FILE.zip to write a ZIP.
--force, -f replaces the existing output ZIP or the entire output directory.`.trim()
        );
        return;
    }
    if (values.input === "") {
        throw new Error("--input cannot be empty");
    }
    if (values.output === "") {
        throw new Error("--output cannot be empty");
    }
    if (values.sha256 === "") {
        throw new Error("--sha256 cannot be empty");
    }
    if (values.sha256 && !values.input) {
        throw new Error("--sha256 cannot be used without --input");
    }
    if (values.apply && !values.input) {
        throw new Error("--apply requires --input CANARY_DIRECTORY");
    }

    const input = values.input;
    const inputInfo = input ? await stat(resolve(input)).catch(() => undefined) : undefined;
    if (inputInfo?.isDirectory()) {
        if (values.sha256) throw new Error("--sha256 cannot be used with a Canary directory");
        if (values.output) throw new Error("--output cannot be used with a Canary directory");
        if (values.force) throw new Error("--force cannot be used with a Canary directory");
        if (values["no-experiments"]) throw new Error("--no-experiments cannot be used with a Canary directory");
        if (values.platform || values.architecture) {
            throw new Error("--platform and --architecture cannot be used with a Canary directory");
        }
        await patchInstalledCanary(input, values.apply);
        return;
    }
    if (values.apply) throw new Error("--apply requires --input to be a Canary installation directory");

    const hostPlatforms: Record<string, string> = { darwin: "osx", win32: "win", linux: "linux" };
    const platform = values.platform ?? hostPlatforms[process.platform];
    const arch = values.architecture ?? process.arch;
    if (!isPlatform(platform) || !isArchitecture(arch)) {
        throw new Error("Choose --platform linux|osx|win and --architecture x64|arm64.");
    }

    const expectedSha256 = values.sha256 ? parseSha256(values.sha256) : undefined;
    let output = values.output;
    let desktopPackage;
    if (output === undefined) {
        if (input) {
            output = `discord-phoenix-${platform}-${arch}`;
        } else {
            progress.message(`Looking up the latest Phoenix desktop build for ${platform} ${arch}…`);
            desktopPackage = await getDesktopPackage(platform, arch);
            output = basename(desktopPackage.filename, ".zip");
        }
    }
    const destination = resolve(output);
    const zip = output.toLowerCase().endsWith(".zip");
    checkOutput(destination, values.force, zip ? "file" : "directory");

    progress.message(
        input
            ? `Patching the existing build for ${platform} ${arch}…`
            : `Downloading the Phoenix desktop build for ${platform} ${arch}…`
    );
    const { body, sha256, size } = input
        ? await openLocalArchive(input, expectedSha256)
        : await downloadDesktopPackage(desktopPackage ?? (await getDesktopPackage(platform, arch)));

    const directory = await mkdtemp(join(tmpdir(), "discord-phoenix-"));
    try {
        const tarPath = join(directory, "full.tar");
        const hash = createHash("sha256");
        const downloadStatus = input ? "Reading and unpacking the build" : "Downloading and unpacking the build";
        progress.message(downloadStatus);
        const checked = body.pipeThrough(
            trackBytes(
                completed => progress.update({ status: downloadStatus, completed, total: size }),
                chunk => hash.update(chunk)
            )
        );
        await pipeline(checked, createBrotliDecompress(), createWriteStream(tarPath));
        const digest = hash.digest("hex");
        if (sha256) {
            progress.message("Verifying the SHA-256…");
            if (digest !== sha256) {
                throw new Error(
                    input
                        ? "The input archive does not match the expected SHA-256 digest."
                        : "The downloaded package does not match Discord's SHA-256 digest."
                );
            }
        }

        const tar = await openAsBlob(tarPath);
        const options: DesktopPatchOptions = {
            experiments: !values["no-experiments"],
            onProgress: progress.update,
            onWarning(message) {
                progress.clear();
                console.warn(message);
            }
        };
        if (zip) {
            progress.message("Patching and compressing the app…");
            const archive = await desktopZip(tar, platform, arch, options);
            const writeStatus = "Writing the ZIP";
            progress.message(writeStatus);
            await writeArchive(archive, destination, values.force, writeStatus, progress.update);
        } else {
            progress.message("Patching and extracting the app…");
            await writeDesktopDirectory(tar, platform, arch, destination, values.force, options);
        }
        progress.update({ status: "Desktop patch complete", completed: 1, total: 1 });
        progress.finish();
        if (platform === "osx") {
            console.warn("Patching invalidates Discord's code signature. macOS may refuse to run the modified app.");
        }
        console.log(output);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

main().catch(error => {
    progress.clear();
    console.error(error.message);
    process.exitCode = 1;
});
