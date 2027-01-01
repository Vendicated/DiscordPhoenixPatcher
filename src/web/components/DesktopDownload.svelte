<script lang="ts">
    import { onDestroy } from "svelte";

    import { architectures, platforms } from "../../desktop/download.ts";
    import { saveDownload } from "../browser/saveDownload.ts";
    import type { DesktopRequest, DesktopMessage } from "../workers/desktop.worker.ts";

    let platform = $state<DesktopRequest["platform"]>("linux");
    let arch = $state<DesktopRequest["arch"]>("x64");
    let experiments = $state(true);
    let status = $state("");
    let error = $state("");
    let warnings = $state<string[]>([]);
    let download = $state<{ url: string; filename: string }>();
    let worker: Worker | undefined;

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
            worker.postMessage({ platform, arch, experiments } satisfies DesktopRequest);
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
</script>

<form onsubmit={submit}>
    <div class="form-fields">
        <label>
            Operating system
            <select bind:value={platform} disabled={!!status}>
                {#each Object.entries(platforms) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Architecture
            <select bind:value={arch} disabled={!!status}>
                {#each Object.entries(architectures) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
    </div>

    <label class="experiments-option">
        <input type="checkbox" bind:checked={experiments} disabled={!!status} />
        Enable Discord Experiments
    </label>

    <div>
        <p>
            Once you downloaded the zip, extract it to a place you can easily access. Make sure to keep all files
            together!
        </p>
        {#if platform === "osx"}
            <p>
                On macOS, double-click <strong>Sign and Launch.command</strong> in the extracted folder the first time. It
                signs the patched app locally and opens it.
            </p>
        {:else}
            <p>
                Run the app by opening
                <strong>
                    {#if platform === "win"}
                        DiscordDevelopment.exe
                    {:else}
                        DiscordDevelopment
                    {/if}
                </strong>
            </p>
        {/if}
    </div>

    <button type="submit" disabled={!!status}>Build patched desktop ZIP</button>
    {#if platform === "osx"}
        <small>Patching invalidates Discord's code signature. Sign and Launch.command re-signs the app ad-hoc.</small>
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
    }

    small {
        overflow-wrap: anywhere;
    }

    p {
        line-height: 1.5;
        color: var(--muted);
    }
</style>
