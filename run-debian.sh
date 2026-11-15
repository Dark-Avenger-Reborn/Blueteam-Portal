#!/usr/bin/env bash
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")"

runtime_dir="$PWD/.runtime"
local_node="$runtime_dir/node24"

has_node_24() {
    command -v node >/dev/null &&
        [[ $(node -p 'process.versions.node.split(".")[0]' 2>/dev/null) == 24 ]] &&
        command -v npm >/dev/null
}

download() {
    curl --fail --silent --show-error --location --proto '=https' \
        --proto-redir '=https' --connect-timeout 10 --retry 2 "$@"
}

install_node() (
    local arch tool staging manifest checksum archive version
    if [[ $(uname -s) != Linux ]]; then
        printf 'Install Node.js 24 and npm before running this launcher.\n' >&2
        return 1
    fi

    case "$(uname -m)" in
        x86_64) arch=x64 ;;
        aarch64) arch=arm64 ;;
        *) printf 'Install Node.js 24 and npm for this architecture first.\n' >&2; return 1 ;;
    esac

    for tool in curl xz tar sha256sum; do
        if ! command -v "$tool" >/dev/null; then
            printf 'Missing %s. See DEBIAN-QUICKSTART.md for prerequisites.\n' "$tool" >&2
            return 1
        fi
    done

    mkdir -p -- "$runtime_dir"
    staging=$(mktemp -d "$runtime_dir/node-download.XXXXXX")
    trap 'rm -rf -- "$staging"' EXIT
    cd -- "$staging"

    printf 'Downloading Node.js 24 for Linux %s from nodejs.org…\n' "$arch"
    manifest=$(download 'https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt')
    read -r checksum archive < <(awk -v arch="$arch" '$2 ~ ("^node-v24[.][0-9]+[.][0-9]+-linux-" arch "[.]tar[.]xz$") {print $1, $2; exit}' <<< "$manifest") || {
        printf 'The Node.js release manifest did not contain the expected archive.\n' >&2
        return 1
    }
    if [[ ! $checksum =~ ^[a-fA-F0-9]{64}$ ]]; then
        printf 'The Node.js release checksum is invalid.\n' >&2
        return 1
    fi
    version=${archive#node-}
    version=${version%-linux-$arch.tar.xz}
    download "https://nodejs.org/dist/$version/$archive" --output "$archive"
    printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status || {
        printf 'Node.js archive checksum verification failed.\n' >&2
        return 1
    }
    tar -xJf "$archive"
    mv -T -n -- "${archive%.tar.xz}" "$local_node"
)

if ! has_node_24; then
    if [[ -x "$local_node/bin/node" ]]; then
        export PATH="$local_node/bin:$PATH"
    else
        nvm_dir="${NVM_DIR:-${XDG_CONFIG_HOME:+$XDG_CONFIG_HOME/nvm}}"
        nvm_dir="${nvm_dir:-$HOME/.nvm}"
        if [[ -s "$nvm_dir/nvm.sh" ]]; then
            set +u
            source "$nvm_dir/nvm.sh" --no-use
            nvm use 24 >/dev/null 2>&1 || true
            set -u
        fi
        if ! has_node_24; then
            install_node
            export PATH="$local_node/bin:$PATH"
        fi
    fi
fi

if ! has_node_24; then
    printf 'Node.js 24 and npm could not start. See DEBIAN-QUICKSTART.md.\n' >&2
    exit 1
fi

if [[ ! -d node_modules/esbuild || ! -f dist/app.js || ! -f dist/lockdown-server.tar.gz ]]; then
    npm ci --include=dev
    npm run build
fi

if [[ ! -e .env ]]; then
    printf 'First-time setup\n'
    read -r -p 'Proxmox HTTPS URL (e.g. https://pve.example.org:8006): ' proxmox_url
    if ! proxmox_url=$(node -e '
        try {
            const url = new URL(process.argv[1]);
            if (url.protocol !== "https:" || url.username || url.password ||
                url.pathname !== "/" || url.search || url.hash) process.exit(1);
            console.log(url.origin);
        } catch { process.exit(1); }
    ' -- "$proxmox_url"); then
        printf 'Enter an HTTPS origin with an optional port.\n' >&2
        exit 1
    fi

    read -r -p 'Absolute path to a trusted Proxmox CA PEM (Enter to use the default trust store): ' ca_path
    if [[ -n "$ca_path" && ( $ca_path != /* || $ca_path == *\"* || ! -f "$ca_path" || ! -r "$ca_path" ) ]]; then
        printf 'Enter the absolute path to a readable PEM file without double quotes.\n' >&2
        exit 1
    fi

    read -r -s -p 'Choose an organizer password (at least 12 characters): ' organizer_password
    printf '\n'
    read -r -s -p 'Confirm organizer password: ' organizer_confirmation
    printf '\n'
    if [[ $organizer_password != "$organizer_confirmation" ]]; then
        printf 'Passwords differed. Run bash run-debian.sh to try again.\n' >&2
        exit 1
    fi
    admin_hash=$(printf '%s' "$organizer_password" | node scripts/hash-password.mjs)
    unset organizer_password organizer_confirmation
    session_secret=$(node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))')

    (
        set -o noclobber
        printf '%s\n' \
            "PROXMOX_URL=$proxmox_url" \
            'PROXMOX_OIDC_REALM=' \
            "PROXMOX_CA_FILE=\"$ca_path\"" \
            'PUBLIC_ORIGIN=http://localhost:3000' \
            "SESSION_SECRET=$session_secret" \
            'ADMIN_USERNAME=organizer' \
            "ADMIN_PASSWORD_HASH=$admin_hash" \
            'FOLDER_TAG_ORDER=highschoollockdown,team-01,team-02,linux,windows,services' \
            'DATABASE_PATH=data/lockdown.sqlite' \
            'HOST=127.0.0.1' \
            'PORT=3000' \
            'TRUST_PROXY_HOPS=0' \
            'COOKIE_SECURE=false' > .env
    )
    printf 'Setup complete. Organizer username is organizer.\n'
fi

printf 'Starting portal. Use the browser address set by PUBLIC_ORIGIN in .env.\n'
exec node --env-file=.env server/index.mjs
