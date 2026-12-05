import { createHash } from "node:crypto";
import { createWriteStream, existsSync, openAsBlob } from "node:fs";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { createBrotliDecompress } from "node:zlib";

import { desktopFiles, desktopZip } from "../src/lib/desktop/archive.ts";
import {
    type architectures,
    downloadDesktop,
    isArchitecture,
    isPlatform,
    type platforms
} from "../src/lib/desktop/download.ts";
import { writeArchive } from "./archiveOutput.ts";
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

async function main() {
    const { values } = parseArgs({
        options: {
            platform: { type: "string" },
            architecture: { type: "string", default: process.arch },
            input: { type: "string" },
            sha256: { type: "string" },
            output: { type: "string" },
            help: { type: "boolean", short: "h" }
        }
    });
    if (values.help) {
        console.log(`
Usage: pnpm patch-desktop [--input FILE.distro] [--sha256 HASH] [--platform linux|osx|win] [--architecture x64|arm64] [--output PATH]

Without --input, downloads the latest Phoenix build for this computer's platform and architecture.
With --input, patches an already downloaded full.distro archive instead, which also works offline.
--sha256 accepts a hex digest or an SRI hash (sha256-…) and verifies the input archive.
Saves the patched app to a new directory. Use --output FILE.zip to write a ZIP and replace any existing file at that path.`.trim()
        );
        return;
    }
    const hostPlatforms: Record<string, string> = { darwin: "osx", win32: "win", linux: "linux" };
    const platform = values.platform ?? hostPlatforms[process.platform];
    const arch = values.architecture;
    if (!isPlatform(platform) || !isArchitecture(arch)) {
        throw new Error("Choose --platform linux|osx|win and --architecture x64|arm64.");
    }

    if (values.input === "") throw new Error("--input cannot be empty");
    if (values.sha256 === "") throw new Error("--sha256 cannot be empty");
    if (values.sha256 && !values.input) throw new Error("--sha256 cannot be used without --input");

    const expectedSha256 = values.sha256 ? parseSha256(values.sha256) : undefined;
    const input = values.input;
    progress.message(
        input
            ? `Patching the existing build for ${platform} ${arch}…`
            : `Looking up the latest Phoenix desktop build for ${platform} ${arch}…`
    );
    const source = input
        ? await (async () => {
            const path = resolve(input);
            const info = await stat(path).catch(() => undefined);
            if (!info?.isFile()) {
                throw new Error(`Input archive not found: ${input}`);
            }
            const archive = await openAsBlob(path);
            return {
                body: archive.stream(),
                sha256: expectedSha256,
                size: archive.size,
                filename: `discord-phoenix-${platform}-${arch}.zip`
            };
        })()
        : await downloadDesktop(platform, arch);

    const { body, sha256, filename, size } = source;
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
        if (zip) {
            progress.message("Patching and compressing the app…");
            const archive = await desktopZip(tar, platform, arch, { onProgress: progress.update });
            const writeStatus = "Writing the ZIP";
            progress.message(writeStatus);
            await writeArchive(archive, destination, writeStatus, progress.update);
        } else {
            progress.message("Patching and extracting the app…");
            await mkdir(dirname(destination), { recursive: true });
            await mkdir(destination);
            try {
                await extractDesktop(tar, platform, arch, destination);
            } catch (error) {
                await rm(destination, { recursive: true, force: true }).catch(() => {});
                throw error;
            }
        }
        progress.update({ status: "Desktop patch complete", completed: 1, total: 1 });
        progress.finish();
        if (platform === "osx") {
            console.warn("Patching invalidates Discord's code signature. macOS may refuse to run the modified app.");
        }
        console.log(output);
    } finally {
        await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
}

main().catch(error => {
    progress.clear();
    console.error(error.message);
    process.exitCode = 1;
});
