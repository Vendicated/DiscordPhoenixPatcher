import { type Bytes, utf8 } from "../shared/binary.ts";

const desktopEntry = `[Desktop Entry]
Type=Application
Name=Discord Phoenix
GenericName=Internet Messenger
Comment=All-in-one voice and text chat for gamers that's free, secure, and works on both your desktop and phone.
Exec=discord-phoenix %u
Icon=com.discord.libdiscord
StartupWMClass=com.discord.libdiscord
Categories=Network;InstantMessaging;
MimeType=x-scheme-handler/discord;
StartupNotify=true
Terminal=false
`;

function bytesStream(bytes: Bytes) {
    return new ReadableStream<Bytes>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        }
    });
}

export function* linuxDesktopFiles(start: number, icon: Bytes) {
    yield {
        name: "share/applications/com.discord.libdiscord.desktop",
        file: bytesStream(utf8.encode(desktopEntry)),
        permissions: 0o644,
        start
    };
    yield {
        name: "share/icons/hicolor/256x256/apps/com.discord.libdiscord.png",
        file: bytesStream(icon),
        permissions: 0o644,
        start
    };
}
