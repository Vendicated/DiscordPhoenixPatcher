import { readFile, writeFile } from "node:fs/promises";

const versionsUrl = "https://versions.thororen.com/index";
const androidBuildsPath = new URL("../src/android/builds.json", import.meta.url);
const desktopBuildsPath = new URL("../src/desktop/builds.json", import.meta.url);

const androidChannels = ["alpha", "beta", "stable"];
const desktopChannels = ["stable", "ptb", "canary", "development"];
const desktopPlatforms = ["linux", "osx", "win"];
const desktopArchitectures = ["x64", "arm64"];

function requireObject(value, name) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`Missing ${name}.`);
    }
    return value;
}

function requireString(value, name) {
    if (typeof value !== "string" || !value) {
        throw new Error(`Missing ${name}.`);
    }
    return value;
}

function requirePositiveInteger(value, name) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`Invalid ${name}.`);
    }
    return value;
}

async function fetchJson(url, description) {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`${description} returned HTTP ${response.status}.`);
    }
    return response.json();
}

async function updateAndroidBuilds(index) {
    const android = requireObject(index.android, "Android versions");
    const latest = requireObject(android.latest, "latest Android versions");
    const builds = JSON.parse(await readFile(androidBuildsPath, "utf8"));
    const known = new Set(builds.map(build => build.versionCode));

    for (const channel of androidChannels) {
        const release = requireObject(latest[channel], `latest Android ${channel} release`);
        const versionCode = requirePositiveInteger(release.versionCode, `Android ${channel} version code`);
        const fileSizeBytes = requirePositiveInteger(release.fileSizeBytes, `Android ${channel} file size`);
        if (fileSizeBytes < 200 * 1024 * 1024) {
            continue;
        }
        if (!known.has(versionCode)) {
            builds.push({
                version: requireString(release.version, `Android ${channel} version`),
                channel,
                versionCode,
                releasedAt: requireString(release.releasedAt, `Android ${channel} release date`),
                sizeMb: Number((fileSizeBytes / 1024 / 1024).toFixed(1))
            });
            known.add(versionCode);
        }
    }

    await writeFile(androidBuildsPath, JSON.stringify(builds, null, 2) + "\n");
}

async function updateDesktopBuilds(index) {
    const desktop = requireObject(index.desktop, "desktop versions");
    const phoenix = requireObject(desktop.phoenix, "Phoenix desktop versions");
    const releases = JSON.parse(await readFile(desktopBuildsPath, "utf8"));
    for (const build of releases) {
        build.latest = false;
    }

    for (const channel of desktopChannels) {
        const channelReleases = requireObject(phoenix[channel], `Phoenix ${channel} releases`);
        for (const platform of desktopPlatforms) {
            const platformReleases = requireObject(
                channelReleases[platform],
                `Phoenix ${channel} ${platform} releases`
            );
            for (const arch of desktopArchitectures) {
                const release = platformReleases[arch];
                if (release === null || release === undefined) {
                    continue;
                }
                const source = requireObject(release, `Phoenix ${channel} ${platform} ${arch} release`);
                const manifestUrl = new URL(
                    `https://updates.discord.com/distributions/phoenix/manifests/latest?${new URLSearchParams({
                        platform,
                        arch,
                        channel
                    })}`
                );
                const manifest = await fetchJson(manifestUrl, `${channel} ${platform} ${arch} manifest`);
                const full = requireObject(manifest.full, `${channel} ${platform} ${arch} full package`);
                const version = requireString(source.version, `${channel} ${platform} ${arch} version`);
                const url = new URL(requireString(full.url, `${channel} ${platform} ${arch} package URL`));
                const hostVersion = full.host_version;
                if (
                    !Array.isArray(hostVersion) ||
                    hostVersion.length === 0 ||
                    !hostVersion.every(part => Number.isSafeInteger(part) && part >= 0) ||
                    hostVersion.join(".") !== version
                ) {
                    throw new Error(`Invalid ${channel} ${platform} ${arch} host version.`);
                }
                if (
                    (url.hostname !== "dl.discordapp.net" && !url.hostname.endsWith(".dl2.discordapp.net")) ||
                    url.pathname !== `/distro/phoenix/${channel}/${platform}/${arch}/${version}/full.distro`
                ) {
                    throw new Error(
                        `Unexpected ${channel} ${platform} ${arch} package URL: ${url.href}; expected ${channel}/${platform}/${arch}/${version}.`
                    );
                }
                const manifestRelease = {
                    version,
                    url: url.href,
                    sha256: requireString(full.package_sha256, `${channel} ${platform} ${arch} SHA-256`),
                    size: requirePositiveInteger(full.package_size, `${channel} ${platform} ${arch} size`)
                };
                const existing = releases.find(
                    build =>
                        build.channel === channel &&
                        build.platform === platform &&
                        build.arch === arch &&
                        build.version === version
                );
                if (existing) {
                    Object.assign(existing, manifestRelease, { latest: true });
                } else {
                    releases.push({ channel, platform, arch, ...manifestRelease, latest: true });
                }
            }
        }
    }

    releases.sort((a, b) =>
        `${a.channel}/${a.version}/${a.platform}/${a.arch}`.localeCompare(
            `${b.channel}/${b.version}/${b.platform}/${b.arch}`
        )
    );
    await writeFile(desktopBuildsPath, JSON.stringify(releases, null, 2) + "\n");
}

const index = await fetchJson(versionsUrl, "Discord versions");
await updateAndroidBuilds(index);
await updateDesktopBuilds(index);
