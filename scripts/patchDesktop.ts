import { createHash } from "node:crypto";
import { createWriteStream, existsSync, openAsBlob } from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createBrotliDecompress } from "node:zlib";

import { compressFile, type Entry, pack } from "../src/lib/apk/zip.ts";
import { desktopFiles, desktopZip } from "../src/lib/desktop/archive.ts";
import {
    type architectures,
    downloadDesktop,
    isArchitecture,
    isPlatform,
    type platforms
} from "../src/lib/desktop/download.ts";
import type { Progress } from "../src/lib/progress.ts";
import { writeArchive } from "./archiveOutput.ts";
import { resignMacAppsInDirectory } from "./macosSign.ts";
import { createProgressDisplay, trackBytes } from "./progress.ts";

const progress = createProgressDisplay();

async function extractDesktop(
    tar: Blob,
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    directory: string
) {
    const total = tar.size;
    for await (const { name, file, permissions, start } of desktopFiles(tar, platform, arch, progress.update)) {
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

async function zipDirectory(root: string, status: string, onProgress: (progress: Progress) => void) {
    const files: { name: string; path: string; size: number; unixMode: number }[] = [];

    async function walk(directory: string, prefix: string) {
        const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
            a.name.localeCompare(b.name)
        );
        for (const entry of entries) {
            const fullPath = join(directory, entry.name);
            const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
                await walk(fullPath, relativePath);
            } else if (entry.isFile()) {
                const info = await stat(fullPath);
                files.push({
                    name: relativePath,
                    path: fullPath,
                    size: info.size,
                    unixMode: 0o100000 | (info.mode & 0o777)
                });
            } else {
                throw new Error(`Unsupported file type in bundle: ${relativePath}`);
            }
        }
    }

    await walk(root, "");
    const total = Math.max(
        1,
        files.reduce((sum, file) => sum + file.size, 0)
    );
    let completed = 0;
    const entries: Entry[] = [];
    for (const file of files) {
        const blob = await openAsBlob(file.path);
        entries.push(
            await compressFile(file.name, blob.stream(), file.unixMode, bytesRead => {
                onProgress({ status, completed: completed + bytesRead, total });
            })
        );
        completed += file.size;
    }

    const { files: data, directory: centralDirectory, end } = pack(entries);
    return new Blob([data, centralDirectory, end], { type: "application/zip" });
}

async function main() {
    const { values } = parseArgs({
        options: {
            platform: { type: "string" },
            architecture: { type: "string", default: process.arch },
            output: { type: "string" },
            help: { type: "boolean", short: "h" }
        }
    });
    if (values.help) {
        console.log(`Usage: pnpm patch-desktop [--platform linux|osx|win] [--architecture x64|arm64] [--output PATH]

Defaults to this computer's platform and architecture. Saves the patched app to a new directory.
Use --output FILE.zip to write a ZIP and replace any existing file at that path.`);
        return;
    }
    const hostPlatforms: Record<string, string> = { darwin: "osx", win32: "win", linux: "linux" };
    const platform = values.platform ?? hostPlatforms[process.platform];
    const arch = values.architecture;
    if (!isPlatform(platform) || !isArchitecture(arch)) {
        throw new Error("Choose --platform linux|osx|win and --architecture x64|arm64.");
    }

    progress.message(`Looking up the latest Phoenix desktop build for ${platform} ${arch}…`);
    const { body, sha256, filename, size } = await downloadDesktop(platform, arch);
    const output = values.output ?? basename(filename, ".zip");
    const destination = resolve(output);
    const zip = output.toLowerCase().endsWith(".zip");
    if (!zip && existsSync(destination)) {
        await body.cancel();
        throw new Error(`Output path already exists: ${output}. Choose a new directory with --output.`);
    }
    const directory = await mkdtemp(join(tmpdir(), "discord-phoenix-"));
    try {
        const tarPath = join(directory, "full.tar");
        const hash = createHash("sha256");
        const downloadStatus = "Downloading and unpacking the build";
        progress.message(downloadStatus);
        const checked = body.pipeThrough(
            trackBytes(
                completed => progress.update({ status: downloadStatus, completed, total: size }),
                chunk => hash.update(chunk)
            )
        );
        await pipeline(checked, createBrotliDecompress(), createWriteStream(tarPath));
        progress.message("Verifying the download SHA-256…");
        if (hash.digest("hex") !== sha256) {
            throw new Error("The downloaded package does not match Discord's SHA-256 digest.");
        }

        const tar = await openAsBlob(tarPath);
        const canResignMacApp = platform === "osx" && process.platform === "darwin";
        if (zip && !canResignMacApp) {
            progress.message("Patching and compressing the app…");
            const archive = await desktopZip(tar, platform, arch, { onProgress: progress.update });
            const writeStatus = "Writing the ZIP";
            progress.message(writeStatus);
            await writeArchive(archive, destination, writeStatus, progress.update);
        } else {
            progress.message("Patching and extracting the app…");
            const stagingDirectory = await mkdtemp(join(zip ? directory : dirname(destination), ".discord-phoenix-"));
            try {
                const staging = join(stagingDirectory, "app");
                await extractDesktop(tar, platform, arch, staging);
                if (canResignMacApp) {
                    await resignMacAppsInDirectory(staging, name => progress.message(`Re-signing ${name}…`));
                }
                if (zip) {
                    const compressStatus = "Compressing the re-signed app…";
                    progress.message(compressStatus);
                    const archive = await zipDirectory(staging, compressStatus, progress.update);
                    const writeStatus = "Writing the ZIP";
                    progress.message(writeStatus);
                    await writeArchive(archive, destination, writeStatus, progress.update);
                } else {
                    await rename(staging, destination);
                }
            } finally {
                await rm(stagingDirectory, { recursive: true, force: true });
            }
        }
        progress.update({ status: "Desktop patch complete", completed: 1, total: 1 });
        progress.finish();
        if (platform === "osx" && !canResignMacApp) {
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
