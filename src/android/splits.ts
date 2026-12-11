import type { Progress } from "../shared/progress.ts";
import buildHistory from "./builds.json" with { type: "json" };

export const architectures = {
    arm64_v8a: "ARM64 (arm64-v8a)",
    armeabi_v7a: "ARM 32-bit (armeabi-v7a)",
    x86_64: "x86-64",
    x86: "x86"
};

export const densities = {
    hdpi: "HDPI (240 dpi)",
    xxhdpi: "XXHDPI (480 dpi)"
};

export const languages = {
    en: "English"
};

export const androidChannels = {
    alpha: "Alpha",
    beta: "Beta",
    stable: "Stable"
};

export interface AndroidBuild {
    version: string;
    channel: keyof typeof androidChannels;
    versionCode: number;
    releasedAt?: string;
    sizeMb?: number;
}

export const tracker = "https://tracker.vendetta.rocks/tracker";

export function selectedSplits(architecture: string, density: string, language: string) {
    if (
        !Object.hasOwn(architectures, architecture) ||
        !Object.hasOwn(densities, density) ||
        !Object.hasOwn(languages, language)
    ) {
        throw new Error("Choose a supported architecture, screen density and language.");
    }
    return ["base", `config.${architecture}`, `config.${density}`, `config.${language}`];
}

export function androidBuildOptions(): AndroidBuild[] {
    return [...(buildHistory as AndroidBuild[])].reverse();
}

export function latestAndroidBuild(channel: keyof typeof androidChannels): AndroidBuild {
    const build = (buildHistory as AndroidBuild[]).findLast(candidate => candidate.channel === channel);
    if (!build) {
        throw new Error(`Missing Discord Android ${androidChannels[channel]} build.`);
    }
    return build;
}

export async function downloadSplits(
    splits: string[],
    fetchSplit: (split: string) => Promise<Response>,
    progress: (update: Progress) => void
) {
    let completed = 0;
    function report() {
        progress({ status: "Downloading APKs…", completed, total: splits.length });
    }

    report();
    return Promise.all(
        splits.map(async split => {
            const response = await fetchSplit(split);
            if (!response.ok) {
                throw new Error("Could not download " + split + ".apk");
            }
            const file = await response.blob();
            completed++;
            report();
            return file;
        })
    );
}
