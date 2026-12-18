{ config, lib, pkgs, ... }:

let
  cfg = config.programs.discord-phoenix;
in
{
  options.programs.discord-phoenix = {
    enable = lib.mkEnableOption "the patched Discord Phoenix desktop build";

    experiments = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Patch the build to show Experiments in Settings.";
    };

    package = lib.mkOption {
      type = lib.types.package;
      default = pkgs.callPackage ./package.nix { inherit (cfg) experiments; };
      defaultText = lib.literalExpression "pkgs.callPackage ./nix/package.nix { }";
      description = "The Discord Phoenix package to install.";
    };
  };

  config = lib.mkIf cfg.enable {
    home.packages = [ cfg.package ];

    xdg.configFile."discord-phoenix/openh264" = {
      source = cfg.package.openh264;
      recursive = true;
    };
  };
}
