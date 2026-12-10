import { patchPhoenixHost } from "../../native/host.ts";
import { readNativeImage } from "../../native/image.ts";

export function patchCanaryX64(original: Uint8Array) {
    const patched = new Uint8Array(original);
    const { format, image } = readNativeImage(patched);
    if (format !== "PE" || image.machine !== 0x8664 || !image.is64Bit) {
        throw new Error("Expected a Windows x64 Canary executable");
    }

    const { offsets, length } = patchPhoenixHost(patched, "x86_64");
    offsets.sort((a, b) => a - b);
    for (const offset of offsets) {
        if (!Number.isSafeInteger(offset) || offset < 0 || offset + length > original.length) {
            throw new Error("Patch points outside the executable");
        }
    }

    let changedBytes = 0;
    let range = 0;
    for (let i = 0; i < original.length; i++) {
        if (original[i] === patched[i]) continue;
        while (range < offsets.length && i >= offsets[range] + length) range++;
        if (range === offsets.length || i < offsets[range]) {
            throw new Error("Unexpected change outside gate functions");
        }
        changedBytes++;
    }
    return { patched, offsets, length, changedBytes };
}
