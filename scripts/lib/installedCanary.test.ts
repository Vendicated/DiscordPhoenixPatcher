import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { assertUnchanged, prepareGatePatch, resolveCanary, sha256 } from "./installedCanary.ts";

async function fixture(run: (root: string) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), "canary-patch-test-"));
    try { await run(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function build(root: string, name: string) {
    const dir = join(root, name);
    await mkdir(dir);
    await writeFile(join(dir, "DiscordCanary.exe"), "fixture");
    await writeFile(join(dir, "discord_media.exe"), "fixture");
    return join(dir, "DiscordCanary.exe");
}

test("selects newest numeric Phoenix version, excluding Electron and partial downloads", async () => {
    await fixture(async root => {
        await build(root, "phoenix-2.0.9");
        const expected = await build(root, "phoenix-2.0.10");
        await build(root, "phoenix-2.0.99.partial");
        await build(root, "app-9.9.9999");
        assert.equal(await resolveCanary(root), expected);
    });
});

test("does not silently select an older build when the newest is incomplete", async () => {
    await fixture(async root => {
        await build(root, "phoenix-2.0.9");
        await mkdir(join(root, "phoenix-2.0.10"));
        await assert.rejects(resolveCanary(root), /not a complete/);
    });
});

test("rejects a Squirrel stub masquerading as Phoenix", async () => {
    await fixture(async root => {
        await build(root, "phoenix-2.0.9");
        await writeFile(join(root, "phoenix-2.0.9", "Update.exe"), "fixture");
        await assert.rejects(resolveCanary(root), /Electron\/Squirrel/);
    });
});

test("rejects a root with no Phoenix build", async () => {
    await fixture(async root => {
        await build(root, "app-1.0.1418");
        await assert.rejects(resolveCanary(root), /No phoenix/);
    });
});

test("detects a changed executable before replacement", async () => {
    await fixture(async root => {
        const exe = await build(root, "phoenix-2.0.1");
        await assertUnchanged(exe, sha256(Buffer.from("fixture")));
        await writeFile(exe, "updated");
        await assert.rejects(assertUnchanged(exe, sha256(Buffer.from("fixture"))), /changed during/);
    });
});

test("rejects malformed executable without changing the input", () => {
    const original = new Uint8Array(128);
    const before = original.slice();
    assert.throws(() => prepareGatePatch(original));
    assert.deepEqual(original, before);
});
