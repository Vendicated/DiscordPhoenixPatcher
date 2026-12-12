import desktopBuilds from "./builds.json" with { type: "json" };

export const platforms = { linux: "Linux", osx: "macOS", win: "Windows" };
export const architectures = { x64: "x64", arm64: "ARM64" };
export const channels = { stable: "Stable", ptb: "PTB", canary: "Canary", development: "Development" };

interface DesktopRelease {
    channel: keyof typeof channels;
    platform: keyof typeof platforms;
    arch: keyof typeof architectures;
    version: string;
    url: string;
    sha256?: string;
    size: number;
    latest: boolean;
}

export interface DesktopBuild {
    version: string;
    channel: keyof typeof channels;
    latest: boolean;
}

const releases = desktopBuilds as DesktopRelease[];

export function isPlatform(value: string): value is keyof typeof platforms {
    return Object.hasOwn(platforms, value);
}

export function isArchitecture(value: string): value is keyof typeof architectures {
    return Object.hasOwn(architectures, value);
}

export function isChannel(value: string): value is keyof typeof channels {
    return Object.hasOwn(channels, value);
}

function desktopRelease(
    channel: keyof typeof channels,
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    version: string
) {
    return releases.find(
        candidate =>
            candidate.channel === channel &&
            candidate.platform === platform &&
            candidate.arch === arch &&
            candidate.version === version
    );
}

export function desktopBuildOptions(
    platform?: keyof typeof platforms,
    arch?: keyof typeof architectures
): DesktopBuild[] {
    const builds = releases.map(build => ({
        version: build.version,
        channel: build.channel,
        latest: build.latest
    }));
    const unique = new Map(builds.map(build => [`${build.channel}/${build.version}`, build]));
    return [...unique.values()]
        .filter(build => !platform || !arch || desktopRelease(build.channel, platform, arch, build.version))
        .sort(
            (a, b) =>
                Number(b.latest) - Number(a.latest) ||
                b.version.localeCompare(a.version) ||
                channels[a.channel].localeCompare(channels[b.channel])
        );
}

export function desktopBuildForVersion(version: string): DesktopBuild {
    const build = desktopBuildOptions().find(candidate => candidate.version === version);
    if (!build) {
        throw new Error(`Unsupported Phoenix desktop version: ${version}.`);
    }
    return build;
}

export async function getDesktopPackage(
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    channel: keyof typeof channels,
    version: string
) {
    const release = desktopRelease(channel, platform, arch, version);
    if (!release || release.version !== version) {
        throw new Error(`No ${channel} Phoenix build is available for ${platform} ${arch}.`);
    }

    return {
        url: new URL(release.url),
        sha256: release.sha256,
        size: release.size,
        filename: `discord-phoenix-${channel}-${release.version}-${platform}-${arch}.zip`
    };
}

export async function downloadDesktopPackage(
    { url, sha256, size, filename }: Awaited<ReturnType<typeof getDesktopPackage>>,
    signal?: AbortSignal
) {
    const download = await fetch(url, { signal, redirect: "manual" });
    if (download.status !== 200 || !download.body) {
        throw new Error(`Discord's desktop package returned HTTP ${download.status}.`);
    }
    const length = download.headers.get("content-length");
    if (length !== null && Number(length) !== size) {
        await download.body.cancel();
        throw new Error("Discord's desktop package size differs from its manifest.");
    }
    return {
        body: download.body,
        sha256,
        size,
        filename
    };
}

export async function downloadDesktop(
    platform: keyof typeof platforms,
    arch: keyof typeof architectures,
    channel: keyof typeof channels,
    version: string,
    signal?: AbortSignal
) {
    const desktopPackage = await getDesktopPackage(platform, arch, channel, version);
    return downloadDesktopPackage(desktopPackage, signal);
}
