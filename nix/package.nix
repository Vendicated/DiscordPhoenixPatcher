{
  lib,
  stdenv,
  fetchurl,
  nodejs,
  autoPatchelfHook,
  makeWrapper,
  makeDesktopItem,
  copyDesktopItems,
  runCommand,
  writeText,
  corefonts,
  alsa-lib,
  at-spi2-atk,
  cairo,
  cups,
  dbus,
  expat,
  fontconfig,
  glib,
  gst_all_1,
  libgbm,
  libGL,
  libnotify,
  libpulseaudio,
  libva,
  libx11,
  libxcb,
  libxcomposite,
  libxdamage,
  libxext,
  libxfixes,
  libxkbcommon,
  libxrandr,
  nspr,
  nss,
  pango,
  pipewire,
  systemd,
  vulkan-loader,
  wayland,
  experiments ? true,
}:

let
  source = lib.importJSON ./source.json;
  runtimeLibs = [
    fontconfig
    gst_all_1.gstreamer
    gst_all_1.gst-plugins-base
    libGL
    libnotify
    libpulseaudio
    libva
    pipewire
    systemd
    vulkan-loader
    wayland
  ];
  gstPlugins = lib.makeSearchPathOutput "lib" "lib/gstreamer-1.0" (
    with gst_all_1;
    [
      gstreamer
      gst-plugins-base
      gst-plugins-good
      gst-plugins-bad
      gst-libav
    ]
  );
  openh264 = runCommand "openh264-2.7.0" { } ''
    mkdir $out
    bzip2 -dc ${
      fetchurl {
        url = "https://ciscobinary.openh264.org/libopenh264-2.7.0-linux64.8.so.bz2";
        hash = "sha256-RK0N0sWvK6yE0m+J8utOJocIuHOTI9FdM4N/ciHOSYA=";
      }
    } > $out/libopenh264-2.7.0-linux64.8.so
  '';
  fontsConf = writeText "discord-phoenix-fonts.conf" ''
    <?xml version="1.0"?>
    <!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">
    <fontconfig>
      <include ignore_missing="yes">/etc/fonts/fonts.conf</include>
      <dir>${corefonts}/share/fonts</dir>
    </fontconfig>
  '';
in
stdenv.mkDerivation {
  pname = "discord-phoenix";
  inherit (source) version;

  src = fetchurl {
    url = "https://development.dl2.discordapp.net/distro/phoenix/development/linux/x64/${source.version}/full.distro";
    inherit (source) hash;
  };

  patcher = lib.fileset.toSource {
    root = ../.;
    fileset = lib.fileset.unions [
      ../scripts
      ../src/desktop
      ../src/native
      ../src/shared
    ];
  };

  dontUnpack = true;

  nativeBuildInputs = [
    nodejs
    autoPatchelfHook
    makeWrapper
    copyDesktopItems
  ];

  buildInputs = [
    alsa-lib
    at-spi2-atk
    cairo
    cups
    dbus
    expat
    glib
    libgbm
    libx11
    libxcb
    libxcomposite
    libxdamage
    libxext
    libxfixes
    libxkbcommon
    libxrandr
    nspr
    nss
    pango
    stdenv.cc.cc
  ] ++ runtimeLibs;

  buildPhase = ''
    runHook preBuild
    node $patcher/scripts/patchDesktop.ts --input $src --output app ${lib.optionalString (!experiments) "--no-experiments"}
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -r app/bin app/lib app/share $out/
    patchelf --add-needed libstdc++.so.6 $out/lib/discord-phoenix/discord-openh264-helper
    wrapProgram $out/bin/discord-phoenix \
      --prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath runtimeLibs} \
      --prefix GST_PLUGIN_SYSTEM_PATH_1_0 : ${gstPlugins} \
      --set-default FONTCONFIG_FILE ${fontsConf}
    runHook postInstall
  '';

  passthru = { inherit openh264; };

  desktopItems = [
    (makeDesktopItem {
      name = "discord-phoenix";
      desktopName = "Discord Phoenix";
      exec = "discord-phoenix %U";
      icon = "discord";
      categories = [
        "Network"
        "InstantMessaging"
      ];
    })
  ];

  meta = {
    description = "Discord Phoenix desktop build with the access gate removed";
    homepage = "https://github.com/Vendicated/DiscordPhoenixPatcher";
    license = lib.licenses.unfree;
    sourceProvenance = [ lib.sourceTypes.binaryNativeCode ];
    platforms = [ "x86_64-linux" ];
    mainProgram = "discord-phoenix";
  };
}
