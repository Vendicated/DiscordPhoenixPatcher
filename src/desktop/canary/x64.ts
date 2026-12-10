import { patchPhoenixHost } from "../../native/host.ts";
import type { Bytes } from "../../shared/binary.ts";

export function patchCanaryX64(bytes: Bytes) {
    // The shared patcher also accepts ELF and Mach-O; Canary requires PE.
    if (bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
        throw new Error("Expected a Windows PE executable");
    }
    return patchPhoenixHost(bytes, "x86_64");
}
