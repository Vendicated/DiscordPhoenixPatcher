<script lang="ts">
    import { onDestroy, onMount } from "svelte";

    import { defaultPackage, validatePackage } from "../../android/manifest.ts";
    import { generateKey } from "../../android/sign.ts";
    import { androidBuildOptions, androidChannels, architectures, densities } from "../../android/splits.ts";
    import type { Progress } from "../../shared/progress.ts";
    import { detectAndroidArchitecture } from "../browser/architecture.ts";
    import { saveDownload } from "../browser/saveDownload.ts";
    import type { BuildMessage, BuildRequest, SplitProgress } from "../workers/android.worker.ts";
    import DetailsCard from "./DetailsCard.svelte";

    const localKeyStorage = "discord-phoenix-patcher-local-signing-key";

    let architecture = $state("arm64_v8a");
    let architectureEdited = false;
    let density = $state("xxhdpi");
    let channel = $state<keyof typeof androidChannels>("alpha");
    let version = $state(0);
    const builds = androidBuildOptions();
    const availableVersions = $derived(builds.filter(build => build.channel === channel));
    let packageName = $state(defaultPackage);
    let downloads = $state<SplitProgress[]>([]);
    let progress = $state<Progress>();
    let error = $state("");
    let busy = $state(false);
    let usingLocalKey = $state(false);
    let generatingKey = $state(false);
    let download = $state<{ url: string; filename: string }>();
    let worker: Worker | undefined;

    function readLocalKey(): string | null {
        try {
            return localStorage.getItem(localKeyStorage);
        } catch {
            return null;
        }
    }

    function updateSigningStatus(event: StorageEvent) {
        if (event.key === localKeyStorage || event.key === null) {
            usingLocalKey = readLocalKey() !== null;
        }
    }

    function clearDownload() {
        if (download) {
            URL.revokeObjectURL(download.url);
            download = undefined;
        }
    }

    async function generateLocalKey() {
        if (busy || generatingKey) {
            return;
        }
        generatingKey = true;
        error = "";
        try {
            await navigator.locks.request(localKeyStorage, async () => {
                if (localStorage.getItem(localKeyStorage) === null) {
                    const key = await generateKey();
                    localStorage.setItem(localKeyStorage, JSON.stringify(key));
                }
            });
            usingLocalKey = true;
            clearDownload();
        } catch {
            error = "Could not generate and save a local signing key in this browser.";
        } finally {
            generatingKey = false;
        }
    }

    function finish() {
        worker?.terminate();
        worker = undefined;
        busy = false;
        downloads = [];
        progress = undefined;
    }

    function submit(event: SubmitEvent) {
        event.preventDefault();
        if (busy || generatingKey) {
            return;
        }
        busy = true;
        error = "";
        clearDownload();
        try {
            validatePackage(packageName);
            const savedKey = readLocalKey();
            usingLocalKey = savedKey !== null;
            const key: JsonWebKey | undefined = savedKey === null ? undefined : JSON.parse(savedKey);
            worker = new Worker(new URL("../workers/android.worker.ts", import.meta.url), { type: "module" });
            worker.onmessage = ({ data }: MessageEvent<BuildMessage>) => {
                if ("downloads" in data) {
                    downloads = data.downloads;
                    return;
                }
                if ("download" in data) {
                    downloads = downloads.map(file => (file.split === data.download.split ? data.download : file));
                    return;
                }
                if ("status" in data) {
                    downloads = [];
                    progress = data;
                    return;
                }
                if ("error" in data) {
                    error = data.error;
                } else {
                    download = saveDownload(data.apk, data.filename);
                }
                finish();
            };
            worker.onerror = event => {
                error = event.message || "The build worker stopped.";
                finish();
            };
            worker.postMessage({ architecture, density, packageName, version, key } satisfies BuildRequest);
        } catch (cause) {
            error = cause instanceof Error ? cause.message : "Could not start the build.";
            finish();
        }
    }

    function formatSize(bytes: number) {
        if (bytes < 1024 * 1024) {
            return `${Math.round(bytes / 1024)} KiB`;
        }
        return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
    }

    onDestroy(() => {
        worker?.terminate();
        clearDownload();
    });

    onMount(async () => {
        usingLocalKey = readLocalKey() !== null;
        density = window.devicePixelRatio * 160 < 360 ? "hdpi" : "xxhdpi";

        version = availableVersions[0]?.versionCode ?? 0;

        const detected = await detectAndroidArchitecture(navigator);
        if (detected && !architectureEdited && !busy) {
            architecture = detected;
        }
    });

    function selectChannel() {
        version = availableVersions[0]?.versionCode ?? 0;
    }

    function selectVersion() {
        channel = builds.find(build => build.versionCode === version)?.channel ?? channel;
    }
</script>

<svelte:window onstorage={updateSigningStatus} />

<form onsubmit={submit}>
    <div class="form-fields">
        <label>
            Architecture
            <select name="architecture" bind:value={architecture} onchange={() => (architectureEdited = true)}>
                {#each Object.entries(architectures) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Screen density
            <select name="density" bind:value={density}>
                {#each Object.entries(densities) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Branch
            <select name="channel" bind:value={channel} onchange={selectChannel} disabled={busy}>
                {#each Object.entries(androidChannels) as [value, label]}
                    <option {value}>{label}</option>
                {/each}
            </select>
        </label>
        <label>
            Android version
            <select name="version" bind:value={version} onchange={selectVersion} disabled={busy || !version}>
                {#each availableVersions as build}
                    <option value={build.versionCode}>
                        {build.version} - {build.versionCode}
                    </option>
                {/each}
            </select>
        </label>
        <label>
            Package name
            <input bind:value={packageName} required maxlength="127" spellcheck="false" autocapitalize="none" />
        </label>
    </div>
    <DetailsCard title="APK signing" status={usingLocalKey ? "Local key" : "Shared key"}>
        <p>
            <strong>Shared key (default).</strong> Updates work across browsers, even after you clear site data. It's less
            secure because anyone can use the shared key to sign an APK that Android could accept as an update.
        </p>
        <p id="local-key-warning">
            <strong>Local key.</strong> Your browser creates and saves a key just for you. Android refuses updates signed
            with a different key. If you switch keys or lose your local key by clearing this site's data, you'll need to uninstall
            and reinstall the app.
        </p>
        {#if !usingLocalKey}
            <button
                type="button"
                onclick={generateLocalKey}
                disabled={busy || generatingKey}
                aria-describedby="local-key-warning"
            >
                {generatingKey ? "Generating local signing key…" : "Generate local signing key"}
            </button>
        {/if}
    </DetailsCard>
    <button type="submit" disabled={busy || generatingKey || !version}>Build and download APK</button>
    {#if downloads.length}
        <div class="downloads">
            {#each downloads as file (file.split)}
                <div>
                    <div class="download-label">
                        <small>{file.split}.apk</small>
                        <small>
                            {formatSize(file.loaded)}{file.total ? ` / ${formatSize(file.total)}` : ""}{file.done
                                ? " · Done"
                                : ""}
                        </small>
                    </div>
                    <progress
                        aria-label={`Downloading ${file.split}.apk`}
                        value={file.total ? file.loaded : undefined}
                        max={file.total}
                    ></progress>
                </div>
            {/each}
        </div>
    {:else if busy}
        <div>
            <small id="build-status" role="status">{progress?.status ?? "Preparing build…"}</small>
            <progress aria-labelledby="build-status" value={progress?.completed} max={progress?.total}></progress>
        </div>
    {/if}
    {#if error}
        <small role="alert">{error}</small>
    {/if}
    {#if download}
        <a href={download.url} download={download.filename}>Save {download.filename}</a>
    {/if}
</form>

<style>
    p {
        margin: 0;
    }

    button[type="button"] {
        justify-self: start;
        border: 1px solid var(--accent);
        background: transparent;
        color: var(--accent);
    }

    .downloads {
        display: grid;
        gap: 0.75rem;
    }

    .download-label {
        display: flex;
        justify-content: space-between;
        gap: 0.5rem;
    }

    progress {
        display: block;
        width: 100%;
        accent-color: var(--accent);
    }
</style>
