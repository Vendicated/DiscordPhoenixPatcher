import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";

import { patchPhoenixHost } from "../../src/native/host.ts";
import { readNativeImage } from "../../src/native/image.ts";

async function regularFile(path: string) {
    const info = await lstat(path).catch(() => undefined);
    return info?.isFile() === true;
}

export async function resolveCanary(root: string) {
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

export function sha256(bytes: Uint8Array) {
    return createHash("sha256").update(bytes).digest("hex");
}

export function prepareGatePatch(original: Uint8Array) {
    const patched = new Uint8Array(original);
    const native = readNativeImage(patched);
    if (native.format !== "PE") throw new Error("Expected a Windows PE executable");
    const abi = native.image.machine === 0x8664 ? "x86_64"
        : native.image.machine === 0xaa64 ? "arm64-v8a" : undefined;
    if (!abi) throw new Error("Unsupported Windows architecture");
    const patch = patchPhoenixHost(patched, abi);
    const offsets = [...new Set(patch.offsets)].sort((a, b) => a - b);
    for (const offset of offsets) {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset + patch.length > original.length) {
            throw new Error("Patch points outside the executable");
        }
    }
    let changedBytes = 0;
    let range = 0;
    for (let i = 0; i < original.length; i++) {
        if (original[i] === patched[i]) continue;
        while (range < offsets.length && i >= offsets[range] + patch.length) range++;
        if (range === offsets.length || i < offsets[range]) throw new Error("Unexpected change outside gate functions");
        changedBytes++;
    }
    return { patched, offsets, length: patch.length, changedBytes };
}

export async function assertUnchanged(exe: string, expectedHash: string) {
    if (sha256(await readFile(exe)) !== expectedHash) {
        throw new Error("The executable changed during patching; refusing to overwrite it. Run again.");
    }
}
