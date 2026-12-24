#!/usr/bin/env bash
# Paperclip Helper installer for Linux and macOS.
#
#   curl -fsSL https://raw.githubusercontent.com/DevEnterpriseSoftware/paperclip-helper/main/install.sh | bash
#
# Re-run it any time to change settings: it offers your current values and keeps
# your board key and webhook secret. Unattended installs take every answer from
# environment variables (see the README):
#
#   curl -fsSL …/install.sh | PCH_NONINTERACTIVE=1 GITHUB_OWNER_LOGIN=me … bash
#
# It never uses sudo. It writes only to the install directory and, for the `pch`
# alias, your shell's rc file.

set -euo pipefail

DEFAULT_IMAGE="ghcr.io/deventerprisesoftware/paperclip-helper:1"
IMAGE="${PCH_IMAGE:-$DEFAULT_IMAGE}"
REPO_URL="https://github.com/DevEnterpriseSoftware/paperclip-helper"
NONINTERACTIVE="${PCH_NONINTERACTIVE:-}"

# ------------------------------------------------------------------ output and input

# Colour on a terminal, unless NO_COLOR is set (https://no-color.org). Red and black
# for the sections, green for what went right, yellow for warnings.
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != dumb ]; then
  C_RESET=$'\033[0m' C_BOLD=$'\033[1m' C_DIM=$'\033[2m' C_RED=$'\033[31m' C_GREEN=$'\033[32m' C_YELLOW=$'\033[33m' C_CYAN=$'\033[36m'
else
  C_RESET='' C_BOLD='' C_DIM='' C_RED='' C_GREEN='' C_YELLOW='' C_CYAN=''
fi

bold() { printf '%s%s%s\n' "$C_BOLD" "$*" "$C_RESET"; }
say() { printf '%s\n' "$*"; }
note() { printf '  %s\n' "$*"; }
ok() { printf '  %s✓%s %s\n' "$C_GREEN" "$C_RESET" "$*"; }
warn() { printf '%s! %s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
die() { printf '%s%sx %s%s\n' "$C_BOLD" "$C_RED" "$*" "$C_RESET" >&2; exit 1; }
step() { printf '\n%s%s==%s %s%s%s\n' "$C_BOLD" "$C_RED" "$C_RESET" "$C_BOLD" "$*" "$C_RESET"; }
# The question itself, then its default in brackets.
prompt() {
  if [ -n "$2" ]; then printf '%s%s%s %s[%s]%s%s ' "$C_BOLD" "$1" "$C_RESET" "$C_CYAN" "$2" "$C_RESET" "$3" >/dev/tty
  else printf '%s%s%s%s ' "$C_BOLD" "$1" "$C_RESET" "$3" >/dev/tty; fi
}

# ask VAR "Question" "default": reads from the terminal, even under `curl | bash`.
# A blank line after each answer keeps one question apart from the next.
ask() {
  local var="$1" question="$2" default="${3:-}" answer=""
  if [ -n "$NONINTERACTIVE" ]; then
    printf -v "$var" '%s' "$default"
    return
  fi
  prompt "$question" "$default" ":"
  IFS= read -r answer </dev/tty || true
  printf '\n' >/dev/tty
  printf -v "$var" '%s' "${answer:-$default}"
}

# ask_secret VAR "Question" "current": like ask, but typing is hidden and the
# current value is shown masked. Enter keeps the current value.
ask_secret() {
  local var="$1" question="$2" current="${3:-}" answer=""
  if [ -n "$NONINTERACTIVE" ]; then
    printf -v "$var" '%s' "$current"
    return
  fi
  prompt "$question" "${current:+keep $(mask "$current")}" ":"
  IFS= read -rs answer </dev/tty || true
  printf '\n\n' >/dev/tty
  answer="$(printf '%s' "$answer" | tr -d '[:space:]')"
  printf -v "$var" '%s' "${answer:-$current}"
}

# confirm "Question" y|n: returns 0 for yes.
confirm() {
  local question="$1" default="${2:-y}" answer=""
  if [ -n "$NONINTERACTIVE" ]; then [ "$default" = y ]; return; fi
  local hint="Y/n"; [ "$default" = n ] && hint="y/N"
  prompt "$question" "$hint" ""
  IFS= read -r answer </dev/tty || true
  printf '\n' >/dev/tty
  answer="$(printf '%s' "${answer:-$default}" | tr '[:upper:]' '[:lower:]')"
  [ "${answer#y}" != "$answer" ]
}

truthy() { case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in 1|true|yes|on) return 0 ;; *) return 1 ;; esac; }

# A value from the existing .env, if any.
env_get() {
  [ -f "$DIR/.env" ] || return 0
  sed -n "s/^$1=//p" "$DIR/.env" | tail -n 1 | sed -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# The first non-empty of: environment variable, existing .env, fallback.
pick() {
  local name="$1" fallback="${2:-}" value
  value="$(printenv "$name" 2>/dev/null || true)"
  [ -n "$value" ] || value="$(env_get "$name")"
  printf '%s' "${value:-$fallback}"
}

random_hex() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex 32
  elif [ -r /dev/urandom ]; then od -An -tx1 -N32 /dev/urandom | tr -d ' \n'
  else docker run --rm "$IMAGE" secret </dev/null
  fi
}

mask() { local v="$1"; [ ${#v} -gt 8 ] && printf '%s…(%d chars)' "${v:0:4}" "${#v}" || printf '***'; }

# ------------------------------------------------------------------ docker

# Runs a one-off helper command with the network the service will use.
# NET_ARGS is deliberately unquoted: it holds zero or more arguments.
# shellcheck disable=SC2086
helper() {
  docker run --rm $NET_ARGS --user "$PCH_UID:$PCH_GID" -v "$DIR/data:/data" \
    -e PAPERCLIP_API="$PAPERCLIP_API" -e PAPERCLIP_PUBLIC_URL="$PAPERCLIP_PUBLIC_URL" \
    -e LOG_LEVEL=warn "$IMAGE" "$@" </dev/null
}

# probe URL NET_ARGS: one JSON line from inside a container on that network.
# shellcheck disable=SC2086
probe() { docker run --rm $2 "$IMAGE" probe "$1" </dev/null 2>/dev/null || true; }

json_field() { sed -n "s/.*\"$1\":\"\{0,1\}\([^\",}]*\).*/\1/p" | head -n 1; }

check_docker() {
  command -v docker >/dev/null 2>&1 || die "Docker is required: https://docs.docker.com/engine/install/"
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 (\`docker compose\`) is required: https://docs.docker.com/compose/install/"
  docker info >/dev/null 2>&1 </dev/null || die "Docker isn't answering. Start it, or add yourself to the docker group (then log in again), and re-run."
  local endpoint
  endpoint="${DOCKER_HOST:-$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null </dev/null || true)}"
  case "$endpoint" in
    ssh://*|tcp://*)
      warn "Docker here talks to a remote engine ($endpoint). The helper must run on the machine Paperclip runs on,"
      warn "and ./data would be a path on that machine. Run this installer there instead."
      confirm "Continue anyway?" n || exit 1 ;;
  esac
  local os
  os="$(docker info --format '{{.OperatingSystem}}' 2>/dev/null </dev/null || true)"
  VM_ENGINE=""
  if [ "$(uname -s)" = Darwin ] || printf '%s' "$os" | grep -qiE 'docker desktop|rancher|colima|orbstack|lima|podman'; then
    VM_ENGINE=1
  fi
  ok "Docker $(docker version --format '{{.Server.Version}}' 2>/dev/null </dev/null) on ${os:-unknown}${VM_ENGINE:+ (runs in a VM: bridge networking)}"
}

# ------------------------------------------------------------------ finding Paperclip

# Candidate "URL|MODE" lines, most likely first. MODE: host, bridge or net:<network>.
candidates() {
  local current_mode="$1"
  [ -n "${PAPERCLIP_API:-}" ] && printf '%s|%s\n' "$PAPERCLIP_API" "$current_mode"
  local mode=host base=127.0.0.1
  if [ -n "$VM_ENGINE" ]; then mode=bridge; base=host.docker.internal; fi
  printf 'http://%s:3100|%s\n' "$base" "$mode"
  local name port service net
  for name in $(docker ps --format '{{.Names}} {{.Image}}' </dev/null | awk 'tolower($2) ~ /paperclip/ && tolower($2) !~ /paperclip-helper/ {print $1}'); do
    port="$(docker port "$name" 3100/tcp 2>/dev/null </dev/null | head -n 1 | sed 's/.*://' || true)"
    [ -n "$port" ] && printf 'http://%s:%s|%s\n' "$base" "$port" "$mode"
    service="$(docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}' "$name" 2>/dev/null </dev/null || true)"
    for net in $(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$name" 2>/dev/null </dev/null); do
      [ "$net" = host ] || [ "$net" = none ] && continue
      printf 'http://%s:3100|net:%s\n' "${service:-$name}" "$net"
    done
  done
}

net_args_for() {
  case "$1" in
    host) printf -- '--network host' ;;
    bridge) printf -- '--add-host host.docker.internal:host-gateway' ;;
    net:*) printf -- '--network %s' "${1#net:}" ;;
  esac
}

find_paperclip() {
  local current_mode="$1" line url mode result guard_host="" tried="" refused
  while IFS= read -r line; do
    url="${line%%|*}"; mode="${line#*|}"
    case " $tried " in *" $url|$mode "*) continue ;; esac
    tried="$tried $url|$mode"
    result="$(probe "$url" "$(net_args_for "$mode")")"
    if printf '%s' "$result" | grep -q '"ok":true'; then
      PAPERCLIP_API="$url"; NET_MODE="$mode"
      ok "Found Paperclip at $url ($(printf '%s' "$result" | json_field deploymentMode) mode, ${mode/net:/network })"
      return 0
    fi
    if printf '%s' "$result" | grep -q hostname_guard; then
      refused="$(printf '%s' "$result" | json_field hostname)"
      note "$url answers, but Paperclip refuses the hostname \"$refused\"."
      # Prefer suggesting a container's own name over host.docker.internal.
      case "$mode" in
        net:*) guard_host="$refused" ;;
        *) [ -n "$guard_host" ] || guard_host="$refused" ;;
      esac
    else
      note "$url: $(printf '%s' "$result" | json_field code)"
    fi
  done < <(candidates "$current_mode")
  if [ -n "$guard_host" ]; then
    say ""
    warn "Paperclip only accepts hostnames it has been told about. Allow \"$guard_host\" where Paperclip runs:"
    say "    npx paperclipai allowed-hostname $guard_host        # then restart Paperclip"
    say "  For a Paperclip container, add it to PAPERCLIP_ALLOWED_HOSTNAMES in its environment and recreate it."
    say "  (That variable replaces the config file's list: include hostnames you already allowed.)"
  fi
  return 1
}

# ------------------------------------------------------------------ time zone

# Codex writes its usage-limit reset times ("try again at 3:45 PM") in local time,
# without naming the zone. The helper's container runs on UTC, so the installer
# writes this machine's time zone into .env as WATCHDOG_LIMIT_TIME_ZONE.

# An IANA time zone name from a TZ value, /etc/timezone or a zoneinfo path; empty otherwise.
iana_zone() {
  local z="${1#:}"
  z="${z##*zoneinfo/}"; z="${z#posix/}"; z="${z#right/}"
  z="$(printf '%s' "$z" | tr -d '[:space:]')"
  case "$z" in
    UTC|GMT|Etc/*) printf '%s' "$z" ;;
    */*) printf '%s' "$z" | grep -E '^[A-Z][A-Za-z_]+(/[A-Za-z0-9_+-]+)+$' || true ;;
  esac
}

# This machine's time zone, or empty when it can't be told.
machine_zone() {
  local z
  z="$(iana_zone "${TZ:-}")"
  [ -n "$z" ] || z="$(iana_zone "$(timedatectl show -p Timezone --value 2>/dev/null </dev/null || true)")"
  [ -n "$z" ] || z="$(iana_zone "$(cat /etc/timezone 2>/dev/null || true)")"
  [ -n "$z" ] || z="$(iana_zone "$(readlink /etc/localtime 2>/dev/null || true)")"
  [ -n "$z" ] || z="$(iana_zone "$(node -p 'Intl.DateTimeFormat().resolvedOptions().timeZone' 2>/dev/null </dev/null || true)")"
  printf '%s' "$z"
}

# Sets WATCHDOG_LIMIT_TIME_ZONE to this machine's time zone when .env doesn't have one.
detect_limit_zone() {
  if [ -n "$WATCHDOG_LIMIT_TIME_ZONE" ]; then
    note "Codex's reset times are read in $WATCHDOG_LIMIT_TIME_ZONE (WATCHDOG_LIMIT_TIME_ZONE in your settings)."
    return 0
  fi
  WATCHDOG_LIMIT_TIME_ZONE="$(machine_zone)"
  if [ -n "$WATCHDOG_LIMIT_TIME_ZONE" ]; then
    note "Codex's reset times will be read in $WATCHDOG_LIMIT_TIME_ZONE, this machine's time zone."
  else
    warn "Couldn't tell this machine's time zone. Set WATCHDOG_LIMIT_TIME_ZONE in $DIR/.env (e.g. Europe/London), or Codex agents at a usage limit may be resumed early or late."
  fi
}

# ------------------------------------------------------------------ files

write_compose() {
  local network_block ports=""
  if truthy "$RELAY"; then ports="    ports: [\"127.0.0.1:\${RELAY_PORT:-3110}:\${RELAY_PORT:-3110}\"]"; fi
  case "$NET_MODE" in
    host) network_block="    network_mode: host" ;;
    bridge) network_block="    extra_hosts: [\"host.docker.internal:host-gateway\"]${ports:+
$ports}" ;;
    net:*) network_block="    networks: [paperclip]${ports:+
$ports}" ;;
  esac
  # A token file is mounted by its folder, read-only: a renewed file replaces the old one by
  # rename, which a mount of the file itself would never see.
  local token_mount=""
  if truthy "$RELAY" && truthy "$RELAY_FIX_CONFLICTS" && [ -n "${GITHUB_TOKEN_HOST_FILE:-}" ]; then
    token_mount="
      - \"$(dirname "$GITHUB_TOKEN_HOST_FILE"):/run/github-token:ro\""
  fi
  {
    cat <<EOF
# Paperclip Helper: $REPO_URL
# Written by install.sh. Upgrade: docker compose pull && docker compose up -d
services:
  helper:
    image: \${PCH_IMAGE:-$DEFAULT_IMAGE}
    container_name: paperclip-helper
    restart: unless-stopped
    stop_grace_period: 30s
    user: "\${PCH_UID:-1000}:\${PCH_GID:-1000}"
$network_block
    env_file: .env
    volumes:
      - ./data:/data$token_mount
    read_only: true
    cap_drop: [ALL]
    security_opt: ["no-new-privileges:true"]
EOF
    case "$NET_MODE" in
      net:*) printf 'networks:\n  paperclip:\n    external: true\n    name: %s\n' "${NET_MODE#net:}" ;;
    esac
  } >"$1"
}

MANAGED="PCH_UID PCH_GID PCH_IMAGE PAPERCLIP_API PAPERCLIP_PUBLIC_URL RELAY GITHUB_WEBHOOK_SECRET GITHUB_OWNER_LOGIN GITHUB_REPOS ISSUE_PREFIXES RELAY_LINK_PRS RELAY_FIX_CONFLICTS RELAY_MERGE_QUEUE RELAY_REQUEUE_ON_INFRA_DROP RELAY_DONE_WITHOUT_STAGES RELAY_QUIET_NOTES GITHUB_TOKEN GITHUB_TOKEN_FILE GITHUB_TOKEN_HOST_FILE RELAY_HOST RELAY_PORT RELAY_PATH WATCHDOG WATCHDOG_INTERVAL_SEC WATCHDOG_STALL_SEC WATCHDOG_MAX_NUDGES WATCHDOG_HEAL_FAILED_FINALIZE WATCHDOG_RETRY_DEFERRED WATCHDOG_RELEASE_HOLDS WATCHDOG_KEEP_HOLDS_FOR_CI WATCHDOG_BOARD_CANCELLED_HOLDS WATCHDOG_DETACHED_RUNS WATCHDOG_CANCEL_DETACHED_RUNS WATCHDOG_CLEAR_DEAD_LINKS WATCHDOG_ROUTE_QUESTIONS WATCHDOG_PAUSED_ADDRESSEE_CARDS WATCHDOG_CI_RUNS WATCHDOG_CI_RERUN_JOBS WATCHDOG_CI_RERUN_MAX WATCHDOG_CI_BACKSTOP_MIN WATCHDOG_DELIVER_ANSWERS WATCHDOG_APPROVE_MERGED WATCHDOG_RETURN_ESCALATED_REVIEWS WATCHDOG_CANCELLED_BLOCKERS WATCHDOG_RESUME_SWEEP WATCHDOG_RESUME_SWEEP_LIMIT WATCHDOG_RESUME_SETTLE_MIN WATCHDOG_USAGE_LIMIT_PAUSE WATCHDOG_LIMIT_RESUME_GRACE_MIN WATCHDOG_LIMIT_TIME_ZONE WATCHDOG_NOTIFY_ISSUE WATCHDOG_STAGES_WIPE WATCHDOG_REPORT_READY_TO_MERGE WATCHDOG_WORKTREE_LINKS WATCHDOG_SELF_WAKES COST_SYNC COST_SYNC_SINCE"
# Old names of managed settings: read once (pick), then dropped from .env.
RETIRED="WATCHDOG_LIMIT_PAUSE"

write_env() {
  local key
  {
    say "# Paperclip Helper settings, written by install.sh. Every setting: $REPO_URL/blob/main/.env.example"
    say "# Change them by re-running the installer, or edit this file and run: docker compose up -d"
    for key in $MANAGED; do printf '%s=%s\n' "$key" "${!key:-}"; done
    if [ -f "$DIR/.env" ]; then
      # Keep settings the installer doesn't manage.
      local extra
      # The "(pattern)" form: bash 3.2 can't parse a bare "pattern)" inside $(...).
      extra="$({ grep -E '^[A-Z_][A-Z0-9_]*=' "$DIR/.env" || true; } | while IFS= read -r l; do
        case " $MANAGED $RETIRED " in (*" ${l%%=*} "*) ;; (*) printf '%s\n' "$l" ;; esac
      done)"
      if [ -n "$extra" ]; then printf '\n# Your other settings\n%s\n' "$extra"; fi
    fi
  } >"$1"
  chmod 600 "$1"
}

show_file() {
  say "---- $1"
  sed -e "s/^\(GITHUB_WEBHOOK_SECRET=\).\{8,\}$/\1$(mask "$GITHUB_WEBHOOK_SECRET")/" \
    -e "s/^\(GITHUB_TOKEN=\).\{8,\}$/\1$(mask "${GITHUB_TOKEN:-}")/" "$2" | sed 's/^/  /'
}

# pch.sh comes from the image. `pch update` runs it on the host; every other command
# goes to the container. An image older than 1.1 doesn't have it.
write_wrapper() {
  if docker run --rm --network none "$IMAGE" wrapper sh >"$DIR/pch.sh.new" </dev/null 2>/dev/null && [ -s "$DIR/pch.sh.new" ]; then
    mv "$DIR/pch.sh.new" "$DIR/pch.sh"
  else
    rm -f "$DIR/pch.sh.new"
    return 1
  fi
}

install_alias() {
  local rc="" line
  case "${SHELL:-}" in
    */zsh) rc="$HOME/.zshrc" ;;
    */bash) rc="$HOME/.bashrc"; [ "$(uname -s)" = Darwin ] && rc="$HOME/.bash_profile" ;;
  esac
  if write_wrapper; then
    line="alias pch='sh \"$DIR/pch.sh\"'"
  else
    line="alias pch='docker compose -f \"$DIR/compose.yml\" run --rm helper'"
  fi
  if [ -z "$rc" ]; then
    note "Add this alias to your shell's startup file: $line"
    return
  fi
  if [ -f "$rc" ] && grep -qF "$line" "$rc"; then
    note "The pch alias is already in $rc."
    return
  fi
  if [ -f "$rc" ] && grep -q "^alias pch=" "$rc"; then
    local tmp="$rc.pch-tmp"
    grep -v "^alias pch=" "$rc" >"$tmp" && cat "$tmp" >"$rc" && rm -f "$tmp"
  fi
  printf '\n# Paperclip Helper\n%s\n' "$line" >>"$rc"
  note "Added the pch alias to $rc (open a new terminal, or run: source $rc)."
}

# ------------------------------------------------------------------ webhook

test_webhook_url() {
  local url="$1" code body
  body="$(curl -s -m 15 -o - -w '\n%{http_code}' "$url" </dev/null 2>/dev/null || true)"
  code="$(printf '%s' "$body" | tail -n 1)"
  body="$(printf '%s' "$body" | sed '$d')"
  if [ "$code" = 405 ] && printf '%s' "$body" | grep -q 'POST only'; then
    note "$url reaches the relay."
    return 0
  fi
  if printf '%s' "$body" | grep -qiE 'cloudflareaccess|cf-access|<form|sign in|log in'; then
    warn "$url shows a login page: an access policy (e.g. Cloudflare Access) is in the way."
    note "Add a bypass for exactly this path. GitHub has no identity to log in with; the webhook signature is the lock."
  elif [ "$code" = 404 ] || printf '%s' "$body" | grep -qi '<html'; then
    warn "$url reached something other than the relay (HTTP $code)."
    note "Route this path to the relay (http://localhost:${RELAY_PORT}) in your tunnel or proxy, above Paperclip's own rule."
  else
    warn "$url didn't answer as expected (HTTP ${code:-no answer})."
  fi
  return 1
}

# gh_hook URL GH-API-ARGS...: gh api with the webhook's settings, to create or update it.
gh_hook() {
  local url="$1"; shift
  gh api "$@" -F active=true \
    -f 'events[]=pull_request' -f 'events[]=pull_request_review' -f 'events[]=issue_comment' \
    -f "config[url]=$url" -f 'config[content_type]=json' -f "config[secret]=$GITHUB_WEBHOOK_SECRET" </dev/null 2>&1
}

create_webhooks() {
  local url="$1" repo out id
  for repo in $(printf '%s' "$GITHUB_REPOS" | tr ',' ' '); do
    id="$(gh api "repos/$repo/hooks" --jq ".[] | select(.config.url == \"$url\") | .id" </dev/null 2>/dev/null | head -n 1 || true)"
    if [ -n "$id" ]; then
      out="$(gh_hook "$url" -X PATCH "repos/$repo/hooks/$id")" && note "$repo: updated the existing webhook." && continue
    else
      out="$(gh_hook "$url" "repos/$repo/hooks" -f name=web)" && note "$repo: webhook created (GitHub sends a ping now)." && continue
    fi
    warn "$repo: $(printf '%s' "$out" | tail -n 1)"
    if printf '%s' "$out" | grep -q 'HTTP 404'; then
      note "gh needs the admin:repo_hook scope, and you need admin rights on $repo: run"
      note "  gh auth refresh -h github.com -s admin:repo_hook"
      note "then re-run the installer."
    fi
  done
}

manual_webhook_steps() {
  say "  Add the webhook by hand in each repository: Settings → Webhooks → Add webhook"
  say "    Payload URL:   ${1:-https://<your public host>$RELAY_PATH}"
  say "    Content type:  application/json"
  say "    Secret:        $GITHUB_WEBHOOK_SECRET"
  say "    Events:        Pull requests, Pull request reviews, Issue comments"
}

# ------------------------------------------------------------------ main

main() {
  for arg in "$@"; do
    case "$arg" in
      --non-interactive|-y) NONINTERACTIVE=1 ;;
      -h|--help) sed -n '2,14p' "$0" 2>/dev/null || true; exit 0 ;;
    esac
  done
  if [ -z "$NONINTERACTIVE" ] && ! (: </dev/tty) 2>/dev/null; then
    die "No terminal to ask questions on. Run it in a terminal, or set PCH_NONINTERACTIVE=1 with your settings."
  fi

  printf '\n%s%sPaperclip Helper%s %sinstaller%s\n' "$C_BOLD" "$C_RED" "$C_RESET" "$C_BOLD" "$C_RESET"
  say "Fixes what a self-hosted Paperclip doesn't recover from by itself: approve agents' work by merging"
  say "their PRs, restart stalled work, pause agents at a usage limit, and record what subscription runs cost."
  printf '%sEnter keeps the value in [brackets]. Re-run the installer any time to change an answer.%s\n' "$C_DIM" "$C_RESET"

  step "Checking Docker"
  check_docker

  step "Install directory"
  ask DIR "Install into" "${PCH_DIR:-$HOME/paperclip-helper}"
  DIR="${DIR/#\~/$HOME}"
  mkdir -p "$DIR/data"
  chmod 700 "$DIR/data" 2>/dev/null || true
  [ -f "$DIR/.env" ] && note "Found an existing install: its settings are the defaults."
  PCH_UID="$(id -u)"; PCH_GID="$(id -g)"
  if [ "$PCH_UID" = 0 ]; then PCH_UID=1000; PCH_GID=1000; chown 1000:1000 "$DIR/data" 2>/dev/null || true; fi

  PCH_IMAGE="$(pick PCH_IMAGE)"
  IMAGE="${PCH_IMAGE:-$DEFAULT_IMAGE}"
  step "Pulling $IMAGE"
  local pull_out
  if ! pull_out="$(docker pull "$IMAGE" </dev/null 2>&1)"; then
    docker image inspect "$IMAGE" >/dev/null 2>&1 </dev/null || die "Couldn't pull $IMAGE: $(printf '%s' "$pull_out" | tail -n 1)"
    warn "Couldn't pull $IMAGE; using the copy already on this machine."
  fi
  ok "Image $(docker run --rm "$IMAGE" version </dev/null)"

  step "Finding Paperclip"
  PAPERCLIP_API="$(pick PAPERCLIP_API)"
  local current_mode=host
  if [ -f "$DIR/compose.yml" ]; then
    if grep -q 'network_mode: host' "$DIR/compose.yml"; then current_mode=host
    elif grep -q 'external: true' "$DIR/compose.yml"; then current_mode="net:$(sed -n 's/^ *name: //p' "$DIR/compose.yml" | tail -n 1)"
    else current_mode=bridge; fi
  elif [ -n "$VM_ENGINE" ]; then current_mode=bridge; fi
  [ -n "${PCH_NETWORK:-}" ] && current_mode="$PCH_NETWORK"
  NET_MODE=""
  until find_paperclip "$current_mode"; do
    [ -n "$NONINTERACTIVE" ] && die "Couldn't reach Paperclip. Set PAPERCLIP_API (and PCH_NETWORK=host|bridge|net:<network>)."
    say ""
    ask PAPERCLIP_API "Paperclip's URL as the helper container should reach it (Enter to retry)" "${PAPERCLIP_API:-}"
    ask current_mode "Network: host, bridge, or net:<docker network>" "$current_mode"
  done
  NET_ARGS="$(net_args_for "$NET_MODE")"
  local default_public
  default_public="$(pick PAPERCLIP_PUBLIC_URL)"
  if [ -z "$default_public" ]; then
    default_public="$(printf '%s' "$PAPERCLIP_API" | sed -e 's#host.docker.internal#localhost#' -e 's#127.0.0.1#localhost#')"
  fi
  ask PAPERCLIP_PUBLIC_URL "The address you open Paperclip at in your browser" "$default_public"
  PAPERCLIP_PUBLIC_URL="${PAPERCLIP_PUBLIC_URL%/}"

  step "Board API key"
  say "The helper acts as you in Paperclip, with a board API key of your own."
  if [ -n "${PCH_TOKEN:-}" ]; then
    printf '%s\n' "$PCH_TOKEN" >"$DIR/data/paperclip-token"
    chmod 600 "$DIR/data/paperclip-token"
  fi
  local have_key="" checked=""
  if [ -s "$DIR/data/paperclip-token" ] && checked="$(helper check 2>&1)"; then
    printf '%s\n' "$checked" | sed 's/^/  /'
    have_key=1
    confirm "Keep this key?" y || have_key=""
  fi
  if [ -z "$have_key" ]; then
    helper login || die "Login failed. Re-run the installer to try again."
    helper check | sed 's/^/  /'
  fi

  step "Relay: merge a PR to approve its issue"
  RELAY="$(pick RELAY)"
  GITHUB_OWNER_LOGIN="$(pick GITHUB_OWNER_LOGIN)"
  GITHUB_REPOS="$(pick GITHUB_REPOS)"
  GITHUB_WEBHOOK_SECRET="$(pick GITHUB_WEBHOOK_SECRET)"
  ISSUE_PREFIXES="$(pick ISSUE_PREFIXES)"
  RELAY_LINK_PRS="$(pick RELAY_LINK_PRS)"
  RELAY_FIX_CONFLICTS="$(pick RELAY_FIX_CONFLICTS)"
  # shellcheck disable=SC2034  # written to .env by write_env
  RELAY_MERGE_QUEUE="$(pick RELAY_MERGE_QUEUE true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  RELAY_REQUEUE_ON_INFRA_DROP="$(pick RELAY_REQUEUE_ON_INFRA_DROP false)"
  # shellcheck disable=SC2034  # written to .env by write_env
  RELAY_DONE_WITHOUT_STAGES="$(pick RELAY_DONE_WITHOUT_STAGES true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  RELAY_QUIET_NOTES="$(pick RELAY_QUIET_NOTES true)"
  GITHUB_TOKEN="$(pick GITHUB_TOKEN)"
  # shellcheck disable=SC2034  # written to .env by write_env
  GITHUB_TOKEN_FILE="$(pick GITHUB_TOKEN_FILE)"
  GITHUB_TOKEN_HOST_FILE="$(pick GITHUB_TOKEN_HOST_FILE)"
  RELAY_PORT="$(pick RELAY_PORT 3110)"
  RELAY_PATH="$(pick RELAY_PATH /hooks/github)"
  # shellcheck disable=SC2034  # written to .env by write_env
  if [ "$NET_MODE" = host ]; then RELAY_HOST=127.0.0.1; else RELAY_HOST=0.0.0.0; fi
  # Unattended installs set up the relay only when given a GitHub login.
  local relay_default=y
  if [ -n "$NONINTERACTIVE" ] && [ -z "$GITHUB_OWNER_LOGIN" ]; then relay_default=n; fi
  if [ -n "${RELAY:-}" ] && ! truthy "$RELAY"; then relay_default=n; fi
  say "It takes signed GitHub webhooks: merging an agent's PR approves the Paperclip issue waiting on you,"
  say "and \"Request changes\" sends it back to the engineer. It needs a public HTTPS route to one path."
  if confirm "Set up the relay?" "$relay_default"; then
    RELAY=true
    if [ -z "$GITHUB_OWNER_LOGIN" ] && command -v gh >/dev/null 2>&1; then
      GITHUB_OWNER_LOGIN="$(gh api user --jq .login </dev/null 2>/dev/null || true)"
    fi
    ask GITHUB_OWNER_LOGIN "Your GitHub login (only your merges and reviews decide)" "$GITHUB_OWNER_LOGIN"
    ask GITHUB_REPOS "Repositories, comma-separated (owner/repo)" "$GITHUB_REPOS"
    if [ -z "$GITHUB_OWNER_LOGIN" ] || [ -z "$GITHUB_REPOS" ]; then
      die "The relay needs your GitHub login and at least one repository."
    fi
    local detected
    detected="$(helper prefixes 2>/dev/null || true)"
    [ -n "$detected" ] && note "Your companies' issue prefixes: $detected (used when the next answer is empty)."
    ask ISSUE_PREFIXES "Issue prefixes to look for (empty = all of your companies')" "$ISSUE_PREFIXES"
    local link=y; if [ -n "$RELAY_LINK_PRS" ] && ! truthy "$RELAY_LINK_PRS"; then link=n; fi
    if confirm "Post each new PR's URL on its issue, so Paperclip links the PR?" "$link"; then RELAY_LINK_PRS=true; else RELAY_LINK_PRS=false; fi
    say "Each merge can leave other open PRs conflicting with the base branch. The relay can send those back"
    say "to their agents and say so on the PR. For that it needs a GitHub token."
    local fix=n; if truthy "$RELAY_FIX_CONFLICTS"; then fix=y; fi
    if confirm "Send PRs with merge conflicts back to their agents automatically?" "$fix"; then
      RELAY_FIX_CONFLICTS=true
      # Where the token comes from: pasted as it is, or a file another program keeps fresh
      # (a GitHub App installation token lasts an hour). paperclip-github-app's file is offered when found.
      local app_file="$HOME/.cache/paperclip-github-app/token" tsrc=1
      [ -n "$GITHUB_TOKEN_HOST_FILE" ] && tsrc=2
      if [ -z "$GITHUB_TOKEN_HOST_FILE" ] && [ -z "$GITHUB_TOKEN" ] && [ -s "$app_file" ]; then
        tsrc=2; GITHUB_TOKEN_HOST_FILE="$app_file"
        note "Found a GitHub App token that is kept fresh: $app_file"
      fi
      say "Where the relay gets its GitHub token:"
      say "  1) a token you paste here: a personal access token (yours or a machine account's)"
      say "  2) a file another program keeps fresh, e.g. a GitHub App installation token"
      ask tsrc "Token source (1 or 2)" "$tsrc"
      # shellcheck disable=SC2034  # GITHUB_TOKEN_FILE is written to .env by write_env
      if [ "$tsrc" = 2 ]; then
        ask GITHUB_TOKEN_HOST_FILE "Path of the token file on this machine" "${GITHUB_TOKEN_HOST_FILE:-$app_file}"
        [ -n "$GITHUB_TOKEN_HOST_FILE" ] || die "A token file is needed for option 2."
        case "$GITHUB_TOKEN_HOST_FILE" in /*) ;; *) GITHUB_TOKEN_HOST_FILE="$PWD/$GITHUB_TOKEN_HOST_FILE" ;; esac
        if [ ! -s "$GITHUB_TOKEN_HOST_FILE" ]; then
          warn "$GITHUB_TOKEN_HOST_FILE doesn't exist or is empty yet: the relay reports that until the program that writes it has run."
        else
          local owner
          owner="$(stat -c %u "$GITHUB_TOKEN_HOST_FILE" 2>/dev/null || stat -f %u "$GITHUB_TOKEN_HOST_FILE" 2>/dev/null || true)"
          if [ -n "$owner" ] && [ "$owner" != "$PCH_UID" ]; then
            warn "$GITHUB_TOKEN_HOST_FILE belongs to uid $owner, but the helper runs as $PCH_UID: it must be able to read the file and its folder."
          fi
        fi
        GITHUB_TOKEN_FILE="/run/github-token/$(basename "$GITHUB_TOKEN_HOST_FILE")"
        GITHUB_TOKEN=""
        note "Its folder is mounted into the container read-only, so each renewed token is used at once."
      else
        GITHUB_TOKEN_FILE=""; GITHUB_TOKEN_HOST_FILE=""
        if [ -z "$GITHUB_TOKEN" ]; then
          note "Create a fine-grained token at https://github.com/settings/personal-access-tokens/new"
          note "  Repository access: Only select repositories → $GITHUB_REPOS"
          note "  Repository permissions: Pull requests → Read and write; Actions → Read (for the watchdog's CI-run check)"
          note "  With CI_SECOND_GATES in .env (a second workflow that reports through a commit status): Commit statuses → Read"
          note "  (A classic token with the \"repo\" scope works too. Steps: $REPO_URL/blob/main/docs/relay.md#the-github-token)"
        fi
        ask_secret GITHUB_TOKEN "GitHub token" "$GITHUB_TOKEN"
        if [ -z "$GITHUB_TOKEN" ]; then
          warn "No token given: PRs with merge conflicts won't be sent back. Re-run the installer to add one."
          RELAY_FIX_CONFLICTS=false
        fi
      fi
    else
      RELAY_FIX_CONFLICTS=false
    fi
    ask RELAY_PORT "Relay port" "$RELAY_PORT"
    ask RELAY_PATH "Webhook path" "$RELAY_PATH"
    if [ -n "$GITHUB_WEBHOOK_SECRET" ]; then
      confirm "Keep the existing webhook secret?" y || GITHUB_WEBHOOK_SECRET=""
    fi
    [ -n "$GITHUB_WEBHOOK_SECRET" ] || GITHUB_WEBHOOK_SECRET="$(random_hex)"
  else
    RELAY=false
    RELAY_FIX_CONFLICTS=false
  fi

  step "Watchdog: wake agents whose work stalled"
  WATCHDOG="$(pick WATCHDOG true)"
  WATCHDOG_INTERVAL_SEC="$(pick WATCHDOG_INTERVAL_SEC 60)"
  WATCHDOG_STALL_SEC="$(pick WATCHDOG_STALL_SEC 180)"
  WATCHDOG_MAX_NUDGES="$(pick WATCHDOG_MAX_NUDGES 2)"
  WATCHDOG_HEAL_FAILED_FINALIZE="$(pick WATCHDOG_HEAL_FAILED_FINALIZE true)"
  WATCHDOG_RETRY_DEFERRED="$(pick WATCHDOG_RETRY_DEFERRED true)"
  WATCHDOG_RELEASE_HOLDS="$(pick WATCHDOG_RELEASE_HOLDS true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_KEEP_HOLDS_FOR_CI="$(pick WATCHDOG_KEEP_HOLDS_FOR_CI false)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_BOARD_CANCELLED_HOLDS="$(pick WATCHDOG_BOARD_CANCELLED_HOLDS true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_DETACHED_RUNS="$(pick WATCHDOG_DETACHED_RUNS true)"
  WATCHDOG_CANCEL_DETACHED_RUNS="$(pick WATCHDOG_CANCEL_DETACHED_RUNS false)"
  WATCHDOG_CLEAR_DEAD_LINKS="$(pick WATCHDOG_CLEAR_DEAD_LINKS true)"
  WATCHDOG_ROUTE_QUESTIONS="$(pick WATCHDOG_ROUTE_QUESTIONS true)"
  WATCHDOG_PAUSED_ADDRESSEE_CARDS="$(pick WATCHDOG_PAUSED_ADDRESSEE_CARDS true)"
  WATCHDOG_CI_RUNS="$(pick WATCHDOG_CI_RUNS true)"
  WATCHDOG_CI_RERUN_JOBS="$(pick WATCHDOG_CI_RERUN_JOBS)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_CI_RERUN_MAX="$(pick WATCHDOG_CI_RERUN_MAX 2)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_CI_BACKSTOP_MIN="$(pick WATCHDOG_CI_BACKSTOP_MIN 360)"
  WATCHDOG_DELIVER_ANSWERS="$(pick WATCHDOG_DELIVER_ANSWERS true)"
  WATCHDOG_APPROVE_MERGED="$(pick WATCHDOG_APPROVE_MERGED true)"
  WATCHDOG_RETURN_ESCALATED_REVIEWS="$(pick WATCHDOG_RETURN_ESCALATED_REVIEWS false)"
  WATCHDOG_CANCELLED_BLOCKERS="$(pick WATCHDOG_CANCELLED_BLOCKERS true)"
  WATCHDOG_RESUME_SWEEP="$(pick WATCHDOG_RESUME_SWEEP true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_RESUME_SWEEP_LIMIT="$(pick WATCHDOG_RESUME_SWEEP_LIMIT 0)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_RESUME_SETTLE_MIN="$(pick WATCHDOG_RESUME_SETTLE_MIN 10)"
  # WATCHDOG_LIMIT_PAUSE: the setting's name before 1.12.
  WATCHDOG_USAGE_LIMIT_PAUSE="$(pick WATCHDOG_USAGE_LIMIT_PAUSE "$(pick WATCHDOG_LIMIT_PAUSE true)")"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_LIMIT_RESUME_GRACE_MIN="$(pick WATCHDOG_LIMIT_RESUME_GRACE_MIN 5)"
  WATCHDOG_LIMIT_TIME_ZONE="$(pick WATCHDOG_LIMIT_TIME_ZONE)"
  WATCHDOG_NOTIFY_ISSUE="$(pick WATCHDOG_NOTIFY_ISSUE)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_STAGES_WIPE="$(pick WATCHDOG_STAGES_WIPE true)"
  WATCHDOG_REPORT_READY_TO_MERGE="$(pick WATCHDOG_REPORT_READY_TO_MERGE false)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_WORKTREE_LINKS="$(pick WATCHDOG_WORKTREE_LINKS true)"
  # shellcheck disable=SC2034  # written to .env by write_env
  WATCHDOG_SELF_WAKES="$(pick WATCHDOG_SELF_WAKES true)"
  say "Paperclip loses track of work in a few known ways: a hand-off whose wake is dropped, blockers that"
  say "finish without anything picking the issue up, holds nobody can release. Every minute the watchdog"
  say "looks for these and wakes the right agent. Below, each check can be turned off on its own."
  say ""
  local wd_default=y; truthy "$WATCHDOG" || wd_default=n
  if confirm "Turn the watchdog on?" "$wd_default"; then
    WATCHDOG=true
    if confirm "Adjust its timing?" n; then
      ask WATCHDOG_INTERVAL_SEC "Check every (seconds)" "$WATCHDOG_INTERVAL_SEC"
      ask WATCHDOG_STALL_SEC "Act after an issue has been quiet for (seconds)" "$WATCHDOG_STALL_SEC"
      ask WATCHDOG_MAX_NUDGES "Nudge comments per stalled issue" "$WATCHDOG_MAX_NUDGES"
    fi
    local heal=y; truthy "$WATCHDOG_HEAL_FAILED_FINALIZE" || heal=n
    say "A done blocker whose workspace clean-up failed keeps its dependants blocked for good."
    if confirm "Repair blockers stuck on a failed workspace clean-up?" "$heal"; then WATCHDOG_HEAL_FAILED_FINALIZE=true; else WATCHDOG_HEAL_FAILED_FINALIZE=false; fi
    local retry=y; truthy "$WATCHDOG_RETRY_DEFERRED" || retry=n
    say "A wake deferred behind a stopped run waits forever. Paperclip's \"send queued messages now\" retries it."
    if confirm "Press it for such wakes (never interrupts a running run)?" "$retry"; then WATCHDOG_RETRY_DEFERRED=true; else WATCHDOG_RETRY_DEFERRED=false; fi
    local holds=y; truthy "$WATCHDOG_RELEASE_HOLDS" || holds=n
    say "A run that stopped without a record Paperclip can verify, or that Paperclip cancelled before it started, leaves its issue held for good."
    if confirm "Release such holds (the run has stopped; the agent checks its branch before continuing)?" "$holds"; then WATCHDOG_RELEASE_HOLDS=true; else WATCHDOG_RELEASE_HOLDS=false; fi
    local links=y; truthy "$WATCHDOG_CLEAR_DEAD_LINKS" || links=n
    say "An issue created from another issue's work is linked to that issue's workspace. Once that"
    say "workspace is closed, every run on the issue fails at setup until the link is cleared."
    if confirm "Clear such links (the next run gets a new isolated workspace; live workspaces are never touched)?" "$links"; then WATCHDOG_CLEAR_DEAD_LINKS=true; else WATCHDOG_CLEAR_DEAD_LINKS=false; fi
    local questions=y; truthy "$WATCHDOG_ROUTE_QUESTIONS" || questions=n
    say "Paperclip never delivers a question card an agent addresses to a teammate who isn't the issue's"
    say "assignee: the card waits for good. \`pch blocked\` lists them either way."
    if confirm "Give the teammate an issue that asks it to answer the card (closed once it's answered)?" "$questions"; then WATCHDOG_ROUTE_QUESTIONS=true; else WATCHDOG_ROUTE_QUESTIONS=false; fi
    if truthy "$WATCHDOG_ROUTE_QUESTIONS"; then
      local paused_cards=y; truthy "$WATCHDOG_PAUSED_ADDRESSEE_CARDS" || paused_cards=n
      say "Paperclip refuses a card addressed to a paused agent, so the asker sends it to you instead"
      say "(\"Who can rule while <teammate> is paused?\")."
      if confirm "Once that teammate is running again, answer such a card for you: ask them directly?" "$paused_cards"; then WATCHDOG_PAUSED_ADDRESSEE_CARDS=true; else WATCHDOG_PAUSED_ADDRESSEE_CARDS=false; fi
    fi
    local ci=y; truthy "$WATCHDOG_CI_RUNS" || ci=n
    say "An agent that waits on a CI run often stops, or its monitor gives up, before the run finishes."
    say "This uses the GitHub token from the merge-conflict question above (it needs \"Actions: Read\"); without a token it stays off."
    say "If part of your CI reports through a commit status from a second workflow, set CI_SECOND_GATES in .env afterwards"
    say "(it needs \"Commit statuses: Read\" too; see $REPO_URL/blob/main/docs/watchdog.md#a-second-gate-on-a-run)."
    if confirm "Tell the agent once the CI run it named has finished?" "$ci"; then
      WATCHDOG_CI_RUNS=true
      say "Jobs you know to be flaky can be re-run before the agent is told (needs \"Actions: Read and write\")."
      ask WATCHDOG_CI_RERUN_JOBS "Flaky job names, as a regular expression (empty: never re-run)" "$WATCHDOG_CI_RERUN_JOBS"
    else
      WATCHDOG_CI_RUNS=false
    fi
    local answers=y; truthy "$WATCHDOG_DELIVER_ANSWERS" || answers=n
    say "When you answer an agent's card while its issue waits on your review, Paperclip wakes you, not the agent."
    if confirm "Return such an issue to the agent with your answer (your \"changes requested\")?" "$answers"; then WATCHDOG_DELIVER_ANSWERS=true; else WATCHDOG_DELIVER_ANSWERS=false; fi
    local merged=y; truthy "$WATCHDOG_APPROVE_MERGED" || merged=n
    say "Your merge approves an issue once. One the merge sent back for the rest of its work, handed back"
    say "to your approval stage after the merge, waits on you again. Only merges you made or queued count"
    say "(the relay remembers them; needs the GitHub token)."
    if confirm "Approve such an issue as your merge would have (only when its hand-off says nothing is left)?" "$merged"; then WATCHDOG_APPROVE_MERGED=true; else WATCHDOG_APPROVE_MERGED=false; fi
    local escalate=n; truthy "$WATCHDOG_RETURN_ESCALATED_REVIEWS" && escalate=y
    say "After 3 agent change requests in a row, Paperclip hands a review to you instead of back to the implementer."
    if confirm "Return such reviews to the implementer (at most $WATCHDOG_MAX_NUDGES times per issue)?" "$escalate"; then WATCHDOG_RETURN_ESCALATED_REVIEWS=true; else WATCHDOG_RETURN_ESCALATED_REVIEWS=false; fi
    local cancelled=y; truthy "$WATCHDOG_CANCELLED_BLOCKERS" || cancelled=n
    say "Paperclip never counts a cancelled blocker as resolved, so its dependants stay blocked."
    if confirm "Tell the dependant's agent why the blocker was cancelled, so it can remove or replace it?" "$cancelled"; then WATCHDOG_CANCELLED_BLOCKERS=true; else WATCHDOG_CANCELLED_BLOCKERS=false; fi
    local resume=y; truthy "$WATCHDOG_RESUME_SWEEP" || resume=n
    say "Pausing an agent with runs queued makes Paperclip block those issues, and resuming it restarts none of them."
    if confirm "Restore such issues when the agent is resumed (a few at a time; others are never touched)?" "$resume"; then WATCHDOG_RESUME_SWEEP=true; else WATCHDOG_RESUME_SWEEP=false; fi
    local limit=y; truthy "$WATCHDOG_USAGE_LIMIT_PAUSE" || limit=n
    say "When a plan hits its usage limit (Claude or Codex), every agent on it fails its next run, and Paperclip keeps retrying them."
    if confirm "Pause the agents on a plan that hits its usage limit (each once idle) and resume them when it resets?" "$limit"; then WATCHDOG_USAGE_LIMIT_PAUSE=true; else WATCHDOG_USAGE_LIMIT_PAUSE=false; fi
    if truthy "$WATCHDOG_USAGE_LIMIT_PAUSE"; then detect_limit_zone; fi
    local detached=n; truthy "$WATCHDOG_CANCEL_DETACHED_RUNS" && detached=y
    say "After this machine restarts (WSL shut down, say), Paperclip shows the runs it was executing as still"
    say "running until you cancel each, and their agents' other runs wait behind them."
    if confirm "Cancel such runs when the helper can prove this machine restarted under them (the helper must run on Paperclip's machine)?" "$detached"; then WATCHDOG_CANCEL_DETACHED_RUNS=true; else WATCHDOG_CANCEL_DETACHED_RUNS=false; fi
    local ready=n; truthy "$WATCHDOG_REPORT_READY_TO_MERGE" && ready=y
    say "Once every reviewer has approved, an issue waits at your approval stage, and nothing says its PR can be queued."
    if confirm "Tell you once such a PR is clean and green (on the issue; needs the GitHub token)?" "$ready"; then WATCHDOG_REPORT_READY_TO_MERGE=true; else WATCHDOG_REPORT_READY_TO_MERGE=false; fi
    say "Some things only you can settle: a usage-limit pause, wiped review stages, a merge-queue drop."
    say "The helper always logs them; it can also comment on an issue you watch (in the same company)."
    say "Pick one assigned to a person or to nobody: a comment wakes an agent assignee."
    ask WATCHDOG_NOTIFY_ISSUE "Issue for the helper's notes to you, e.g. ACM-12 (empty: the log only)" "$WATCHDOG_NOTIFY_ISSUE"
  else
    WATCHDOG=false
  fi

  step "Cost sync: what subscription runs would have cost"
  COST_SYNC="$(pick COST_SYNC true)"
  COST_SYNC_SINCE="$(pick COST_SYNC_SINCE)"
  say "Paperclip records \$0 for runs on a Claude or ChatGPT subscription. Cost sync posts each run's"
  say "API-equivalent cost (Claude Code's own figure; Codex estimated from tokens at OpenAI list prices)."
  say "Runs billed to an API key are never touched. Posted amounts count toward budgets and can't be deleted."
  say "What it would post now:"
  helper costs 2>&1 | sed 's/^/  /' || true
  local cs_default=y; truthy "$COST_SYNC" || cs_default=n
  if confirm "Turn cost sync on?" "$cs_default"; then
    COST_SYNC=true
    if [ -z "$COST_SYNC_SINCE" ] && [ ! -f "$DIR/data/cost-synced.json" ]; then
      # Unattended, nobody saw the preview: only runs from now on, unless COST_SYNC_SINCE says otherwise.
      local past=y; [ -n "$NONINTERACTIVE" ] && past=n
      confirm "Include runs that already finished (the list above)?" "$past" || COST_SYNC_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    fi
  else
    COST_SYNC=false
  fi

  step "Writing files"
  local tmp_env="$DIR/.env.new" tmp_compose="$DIR/compose.yml.new"
  write_env "$tmp_env"
  write_compose "$tmp_compose"
  show_file "$DIR/compose.yml" "$tmp_compose"
  show_file "$DIR/.env" "$tmp_env"
  if ! confirm "Write these files and start the helper?" y; then
    rm -f "$tmp_env" "$tmp_compose"
    die "Nothing written."
  fi
  mv "$tmp_env" "$DIR/.env"
  mv "$tmp_compose" "$DIR/compose.yml"

  step "Starting"
  (cd "$DIR" && docker compose up -d --remove-orphans </dev/null) || die "docker compose up failed."
  sleep 6
  (cd "$DIR" && docker compose logs --no-log-prefix --tail 20 helper </dev/null) | sed 's/^/  /'

  if truthy "$RELAY" && truthy "$RELAY_FIX_CONFLICTS"; then
    # Prints nothing with an image older than 1.2.
    (cd "$DIR" && docker compose run --rm helper check </dev/null 2>/dev/null) | grep '^GitHub:' | sed 's/^/  /' || true
  fi

  if truthy "$RELAY"; then
    step "Webhook"
    if curl -s -m 5 "http://127.0.0.1:$RELAY_PORT$RELAY_PATH" </dev/null 2>/dev/null | grep -q 'POST only'; then
      ok "The relay answers on this machine at http://localhost:$RELAY_PORT$RELAY_PATH."
    else
      warn "The relay doesn't answer on http://localhost:$RELAY_PORT$RELAY_PATH yet: check \`docker compose logs\`."
    fi
    say "GitHub must reach that path over HTTPS: forward exactly $RELAY_PATH to http://localhost:$RELAY_PORT"
    say "with a tunnel or reverse proxy (see $REPO_URL#networking)."
    local webhook_url="${PCH_WEBHOOK_URL:-}"
    [ -z "$webhook_url" ] && [ -n "$PAPERCLIP_PUBLIC_URL" ] && case "$PAPERCLIP_PUBLIC_URL" in https://*) webhook_url="$PAPERCLIP_PUBLIC_URL$RELAY_PATH" ;; esac
    ask webhook_url "Public webhook URL (empty to skip)" "$webhook_url"
    if [ -n "$webhook_url" ]; then
      test_webhook_url "$webhook_url" || true
      if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1 </dev/null; then
        if confirm "Create or update the webhook on $GITHUB_REPOS with gh?" y; then
          create_webhooks "$webhook_url"
          sleep 4
          if (cd "$DIR" && docker compose logs --no-log-prefix --since 30s helper </dev/null) | grep -q '"event":"ping"'; then
            ok "The relay received GitHub's ping."
          fi
        else
          manual_webhook_steps "$webhook_url"
        fi
      else
        manual_webhook_steps "$webhook_url"
      fi
    else
      manual_webhook_steps ""
    fi
  fi

  step "The pch command"
  if [ -z "${PCH_NO_ALIAS:-}" ]; then install_alias; else write_wrapper || true; fi

  step "Done"
  ok "Paperclip Helper is running. It runs in the background and restarts with Docker."
  say ""
  say "Try:"
  say "  pch status         what it's doing"
  say "  pch why ISSUE-1    why nobody is working on an issue"
  say "  pch help           every command"
  if [ -f "$DIR/pch.sh" ]; then
    say "Update:    pch update"
  else
    say "Update:    cd $DIR && docker compose pull && docker compose up -d"
  fi
  say "Settings:  re-run this installer, or edit $DIR/.env and run docker compose up -d"
}

main "$@"
