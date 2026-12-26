{
  description = "FreeLLMAPI: one OpenAI-compatible endpoint for free LLM tiers";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      forAllSystems = f:
        lib.genAttrs [ "x86_64-linux" "aarch64-linux" "aarch64-darwin" ]
          (system: f nixpkgs.legacyPackages.${system});

      package = pkgs: pkgs.buildNpmPackage {
        pname = "freellmapi";
        # The release version lives in desktop/package.json
        version = (lib.importJSON ./desktop/package.json).version;
        src = self;

        nodejs = pkgs.nodejs_24; # same major as the Dockerfile
        npmDepsFetcherVersion = 2; # required for npm workspaces
        # Update whenever package-lock.json changes
        npmDepsHash = "sha256-WjTrx0poseI9qXCmUfBVI1b3ghYTQ0JsFKniMWmfi/c=";

        nativeBuildInputs = [ pkgs.makeWrapper pkgs.python3 ]
          ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [ pkgs.cctools ];

        buildPhase = ''
          runHook preBuild
          patchShebangs node_modules */node_modules
          npm run build -w server
          npm run build -w client
          runHook postBuild
        '';

        installPhase = ''
          runHook preInstall

          # Reinstall only server runtime deps (same approach as the Dockerfile)
          npm pkg delete devDependencies workspaces
          npm pkg set 'workspaces[0]=shared' 'workspaces[1]=server'
          npm ci --omit=dev --ignore-scripts
          patchShebangs node_modules */node_modules
          npm_config_build_from_source=true npm rebuild

          # better-sqlite3 is optional in package.json: fail loudly if it is missing
          (cd server && node -e "const D = require('better-sqlite3'); new D(':memory:').close()")
          # Drop node-gyp leftovers, keep only the compiled addon
          find node_modules/better-sqlite3/build -type f ! -name '*.node' -delete

          app=$out/lib/freellmapi
          mkdir -p $app/server $app/client $app/desktop
          cp -r package.json node_modules shared $app/
          cp -r server/package.json server/dist $app/server/
          if [ -d server/node_modules ]; then cp -r server/node_modules $app/server/; fi
          cp -r client/dist $app/client/
          cp desktop/package.json $app/desktop/

          # The Nix store is read-only, so the database must live elsewhere
          makeWrapper ${lib.getExe pkgs.nodejs_24} $out/bin/freellmapi \
            --add-flags $app/server/dist/index.js \
            --set-default HOST 127.0.0.1 \
            --set-default FREELLMAPI_UPDATE_CHECK off \
            --run 'export FREEAPI_DB_PATH="''${FREEAPI_DB_PATH:-''${XDG_DATA_HOME:-$HOME/.local/share}/freellmapi/freeapi.db}"'

          runHook postInstall
        '';

        meta = {
          description = "OpenAI-compatible proxy for free LLM providers";
          homepage = "https://github.com/tashfeenahmed/freellmapi";
          license = lib.licenses.mit;
          mainProgram = "freellmapi";
        };
      };
    in
    {
      packages = forAllSystems (pkgs: { default = package pkgs; });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = lib.getExe self.packages.${pkgs.stdenv.hostPlatform.system}.default;
        };
      });

      nixosModules.default = { config, lib, pkgs, ... }:
        let cfg = config.services.freellmapi;
        in {
          options.services.freellmapi = {
            enable = lib.mkEnableOption "FreeLLMAPI";
            package = lib.mkOption {
              type = lib.types.package;
              default = self.packages.${pkgs.stdenv.hostPlatform.system}.default;
              description = "FreeLLMAPI package to run.";
            };
            port = lib.mkOption {
              type = lib.types.port;
              default = 3001;
              description = "Port for the API and dashboard.";
            };
            host = lib.mkOption {
              type = lib.types.str;
              default = "127.0.0.1";
              description = "Listen address.";
            };
            environmentFile = lib.mkOption {
              # A string, not a path, so the secret is never copied into the store
              type = lib.types.str;
              example = "/etc/freellmapi.env";
              description = "Env file containing ENCRYPTION_KEY (64 hex characters).";
            };
          };

          config = lib.mkIf cfg.enable {
            systemd.services.freellmapi = {
              description = "FreeLLMAPI";
              wantedBy = [ "multi-user.target" ];
              after = [ "network.target" ];
              environment = {
                NODE_ENV = "production";
                HOST = cfg.host;
                PORT = toString cfg.port;
                FREEAPI_DB_PATH = "/var/lib/freellmapi/freeapi.db";
              };
              serviceConfig = {
                ExecStart = lib.getExe cfg.package;
                EnvironmentFile = cfg.environmentFile;
                DynamicUser = true;
                StateDirectory = "freellmapi";
                StateDirectoryMode = "0700";
                Restart = "on-failure";
              };
            };
          };
        };
    };
}
