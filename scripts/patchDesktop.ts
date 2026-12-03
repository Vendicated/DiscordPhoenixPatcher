import { readFile, writeFile } from "fs/promises";

import { patchPhoenixHost } from "../src/lib/apk/native.ts";

const arch = (() => {
    switch (process.arch) {
        case "x64":
            return "x86_64";
        case "arm64":
            return "arm64-v8a";
        case "arm":
            return "armeabi-v7a";
        default:
            throw new Error("Unsupported desktop architecture: " + process.arch);
    }
})();

let file = "./discord-phoenix";
if (process.platform === "win32") {
    file = "./Discord.exe";
} else if (process.platform === "darwin") {
    file = "./Discord";
    console.warn("Patching invalidates Discord's code signature. macOS may refuse to run the modified app.");
}

const bytes = await readFile(file);
patchPhoenixHost(bytes, arch);
await writeFile(file, bytes);
