{
  description = "redvec - ESP32 (ESP-IDF) dev environment";

  inputs = {
    nixpkgs-esp-dev.url = "github:mirrexagon/nixpkgs-esp-dev";
    nixpkgs.follows = "nixpkgs-esp-dev/nixpkgs";
  };

  outputs = { self, nixpkgs, nixpkgs-esp-dev }:
    let
      system = "x86_64-linux";
      pkgs = import nixpkgs {
        inherit system;
        overlays = [ nixpkgs-esp-dev.overlays.default ];
        config.permittedInsecurePackages = [
          "python3.13-ecdsa-0.19.1"
        ];
      };
    in {
      devShells.${system}.default = pkgs.mkShell {
        name = "redvec-esp32";
        buildInputs = [
          pkgs.esp-idf-xtensa
          pkgs.tio
          pkgs.openssl
        ];
      };
    };
}
