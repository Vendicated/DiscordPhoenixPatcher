import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { assertUnchanged, prepareGatePatch, resolveCanary, sha256 } from "./lib/installedCanary.ts";

function assertStopped(exe: string) {
    // Pass the path as data, never interpolate it into PowerShell source.
    const result = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "$ErrorActionPreference='Stop'; $p=@(Get-Process -Name DiscordCanary -ErrorAction SilentlyContinue); " +
        "foreach($item in $p) { if (!$item.Path -or $item.Path -eq $env:PHOENIX_PATCH_TARGET) { exit 10 } }"
    ], { env: { ...process.env, PHOENIX_PATCH_TARGET: exe }, stdio: "pipe" });
    return result;
}

async function apply(exe: string, originalHash: string, patched: Uint8Array) {
    assertStopped(exe);
    const stage = await mkdtemp(join(dirname(exe), ".phoenix-gate-"));
    const replacement = join(stage, "patched.exe");
    const previous = join(stage, "previous.exe");
    let keepStage = false;
    try {
        await writeFile(replacement, patched, { flag: "wx" });
        if (sha256(await readFile(replacement)) !== sha256(patched)) throw new Error("Staged file verification failed");
        assertStopped(exe);
        await assertUnchanged(exe, originalHash);
        await rename(exe, previous);
        try {
            await rename(replacement, exe);
            if (sha256(await readFile(exe)) !== sha256(patched)) throw new Error("Installed file verification failed");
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
}

async function main() {
    const { values } = parseArgs({ options: {
        root: { type: "string" },
        apply: { type: "boolean", default: false },
        help: { type: "boolean", short: "h" }
    } });
    if (values.help) {
        console.log("Usage: node scripts/patchInstalledCanary.ts [--root PATH] [--apply]");
        console.log("Defaults to %LOCALAPPDATA%\\DiscordCanary. Without --apply, inspects only.");
        console.log("Patches only the Phoenix access gate, not Experiments or Sunbird. Close the target before applying.");
        console.log("Discord updates can replace the executable; run this command again after an update.");
        console.log("Successful replacement leaves no backup. Patching invalidates the executable's signature.");
        return;
    }
    if (process.platform !== "win32") throw new Error("This command is for installed Windows Canary only");
    if (values.root === "") throw new Error("--root cannot be empty");
    if (!values.root && !process.env.LOCALAPPDATA) throw new Error("LOCALAPPDATA is unset; specify --root");
    const root = resolve(values.root ?? join(process.env.LOCALAPPDATA!, "DiscordCanary"));
    const exe = await resolveCanary(root);
    console.log(`Target: ${exe}`);
    const original = await readFile(exe);
    const originalHash = sha256(original);
    const patch = prepareGatePatch(original);
    console.log(`Original SHA256: ${originalHash}`);
    console.log(`Gate offsets: ${patch.offsets.map(offset => "0x" + offset.toString(16)).join(", ")}`);
    console.log(`Changed bytes: ${patch.changedBytes}`);
    if (!patch.changedBytes) {
        console.log("Gate patch already present; no files changed.");
        return;
    }
    if (!values.apply) {
        console.log("Inspection only; no files changed. Use --apply to patch this executable.");
        return;
    }
    await apply(exe, originalHash, patch.patched);
    console.log(`Applied SHA256: ${sha256(patch.patched)}`);
    console.log("Gate patch applied and verified. No Sunbird launcher or DLL is required.");
}

main().catch(error => {
    if (error.status === 10) console.error("Target Canary is running. Close it before applying the patch.");
    else console.error(error.message);
    process.exitCode = 1;
});
