<script lang="ts">
    import { onDestroy } from "svelte";

    import { architectures, channels, desktopBuildOptions, platforms } from "../../desktop/download.ts";
    import { saveDownload } from "../browser/saveDownload.ts";
    import type { DesktopRequest, DesktopMessage } from "../workers/desktop.worker.ts";

    let platform = $state<DesktopRequest["platform"]>("linux");
    let arch = $state<DesktopRequest["arch"]>("x64");
    let channel = $state<DesktopRequest["channel"]>("canary");
    let version = $state(desktopBuildOptions("linux", "x64").find(build => build.channel === "canary")?.version ?? "");
    let experiments = $state(true);
    let status = $state("");
    let error = $state("");
    let warnings = $state<string[]>([]);
    let download = $state<{ url: string; filename: string }>();
    let worker: Worker | undefined;
    const availableVersions = $derived(desktopBuildOptions(platform, arch).filter(build => build.channel === channel));

    function finish() {
        worker?.terminate();
        worker = undefined;
        status = "";
    }

    function submit(event: SubmitEvent) {
        event.preventDefault();
        if (worker) {
            return;
        }
        if (download) {
            URL.revokeObjectURL(download.url);
            download = undefined;
        }
        error = "";
        warnings = [];
        status = "Downloading the desktop app…";
        try {
            worker = new Worker(new URL("../workers/desktop.worker.ts", import.meta.url), { type: "module" });
            worker.onmessage = ({ data }: MessageEvent<DesktopMessage>) => {
                if ("status" in data) {
                    status = data.status;
                    return;
                }
                if ("warning" in data) {
                    warnings.push(data.warning);
                    return;
                }
                finish();
                if ("error" in data) {
                    error = data.error;
                    return;
                }
                download = saveDownload(data.zip, data.filename);
            };
            worker.onerror = event => {
                error = event.message || "The desktop download worker stopped.";
                finish();
            };
            worker.postMessage({ platform, arch, channel, version, experiments } satisfies DesktopRequest);
        } catch (cause) {
            error = cause instanceof Error ? cause.message : "Could not start the desktop download.";
            finish();
        }
    }

    onDestroy(() => {
        worker?.terminate();
        if (download) {
            URL.revokeObjectURL(download.url);
        }
    });

    function selectChannel() {
        version = desktopBuildOptions(platform, arch).find(build => build.channel === channel)?.version ?? "";
    }

    function selectVersion() {
        channel = availableVersions.find(build => build.version === version)?.channel ?? channel;
    }

    function selectPlatform() {
        const options = desktopBuildOptions(platform, arch);
        const selected = options.find(build => build.channel === channel);
        if (!selected) {
            version = options[0]?.version ?? "";
            channel = options[0]?.channel ?? channel;
        } else {
            version = selected.version;
        }
    }

    function executableName() {
        return `Discord${channel === "stable" ? "" : channel === "ptb" ? "PTB" : channel === "canary" ? "Canary" : "Development"}`;
    }
</script>

<form onsubmit={submit}>
    <div class="form-fields">
        <label>
            Operating system
            <select bind:value={platform} onchange={selectPlatform} disabled={!!status}>
                {#each Object.entries(platforms) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Architecture
            <select bind:value={arch} onchange={selectPlatform} disabled={!!status}>
                {#each Object.entries(architectures) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Branch
            <select bind:value={channel} onchange={selectChannel} disabled={!!status}>
                {#each Object.entries(channels) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Desktop version
            <select bind:value={version} onchange={selectVersion} disabled={!!status}>
                {#each availableVersions as build}
                    <option value={build.version}>{build.version}</option>
                {/each}
            </select>
        </label>

        <label class="experiments-option">
            <input type="checkbox" bind:checked={experiments} disabled={!!status} />
            Enable Discord Experiments
        </label>
    </div>

    <div>
        <p>
            Once you downloaded the zip, extract it to a place you can easily access. Make sure to keep all files
            together!
        </p>
        <p>
            Run the app by opening
            <strong>
                {#if platform === "osx"}
                    {executableName()}.app
                {:else if platform === "win"}
                    {executableName()}.exe
                {:else}
                    {executableName()}
                {/if}
            </strong>
        </p>
    </div>

    <button type="submit" disabled={!!status}>Build patched desktop ZIP</button>
    {#if platform === "osx"}
        <small>Patching invalidates Discord's code signature. macOS may refuse to run the modified app.</small>
    {/if}
    {#if status}
        <small role="status">{status}</small>
    {/if}
    {#if error}
        <small role="alert">{error}</small>
    {/if}
    {#each warnings as warning}
        <small role="status">{warning}</small>
    {/each}
    {#if download}
        <a href={download.url} download={download.filename}>Save {download.filename}</a>
    {/if}
</form>

<style>
    .experiments-option {
        display: flex;
        align-items: center;
        align-self: end;
        min-height: 3rem;
        gap: 0.75rem;
    }

    .experiments-option input {
        width: 1.25rem;
        height: 1.25rem;
        margin: 0;
        accent-color: var(--accent);
    }

    small {
        overflow-wrap: anywhere;
    }

    p {
        line-height: 1.5;
        color: var(--muted);
    }
</style>
