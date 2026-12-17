import { desktopZip } from "../../desktop/archive.ts";
import linuxIconUrl from "../../desktop/assets/com.discord.libdiscord.png?url";
import type { architectures, platforms } from "../../desktop/download.ts";

export interface DesktopRequest {
    platform: keyof typeof platforms;
    arch: keyof typeof architectures;
    experiments: boolean;
}

export type DesktopMessage =
    | { status: string }
    | { warning: string }
    | { error: string }
    | { zip: Blob; filename: string };

self.onmessage = async ({ data }: MessageEvent<DesktopRequest>) => {
    try {
        const query = new URLSearchParams({ platform: data.platform, arch: data.arch });
        const response = await fetch(`/api/desktop?${query}`);
        if (!response.ok) {
            throw new Error((await response.text()) || `Desktop download failed (HTTP ${response.status}).`);
        }
        const filename = response.headers.get("X-Zip-Filename");
        if (!filename) {
            throw new Error("Missing desktop download filename.");
        }
        if (!response.body) {
            throw new Error("Missing desktop download body.");
        }
        const linuxIcon =
            data.platform === "linux" ? new Uint8Array(await (await fetch(linuxIconUrl)).arrayBuffer()) : undefined;
        const zip = await desktopZip(response.body, data.platform, data.arch, {
            compress: false,
            experiments: data.experiments,
            linuxIcon,
            onProgress: ({ status }) => {
                self.postMessage({ status } satisfies DesktopMessage);
            },
            onWarning: warning => {
                self.postMessage({ warning } satisfies DesktopMessage);
            }
        });
        self.postMessage({ zip, filename } satisfies DesktopMessage);
    } catch (error) {
        self.postMessage({
            error: error instanceof Error ? error.message : "Could not package the desktop app."
        } satisfies DesktopMessage);
    }
};
