#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

LOG_DIR="${HOME}/.openclaw/logs/soul-mirror"
CRON_TAG="# soul-mirror-scribe"
SCAN_EXPR_DEFAULT="*/5 * * * *"
UPDATE_EXPR_DEFAULT="*/30 * * * *"
EMBED_EXPR_DEFAULT="17 */6 * * *"

OPENCLAW_BIN="${OPENCLAW_BIN:-openclaw}"
QMD_BIN="${QMD_BIN:-qmd}"

usage() {
  cat <<'EOF'
Usage:
  sync.sh scan [-- <extra args for openclaw soul-mirror scan>]
  sync.sh update
  sync.sh embed
  sync.sh all [-- <extra args for scan>]
  sync.sh install-cron [--scan "<cron expr>"] [--update "<cron expr>"] [--embed "<cron expr>"]
  sync.sh uninstall-cron
  sync.sh show-cron
  sync.sh -h|--help

Defaults:
  scan cron   : */5 * * * *
  update cron : */30 * * * *
  embed cron  : 17 */6 * * *

Examples:
  ./scripts/sync.sh scan
  ./scripts/sync.sh scan -- --max-files 10 --quiet
  ./scripts/sync.sh all -- --max-files 5
  ./scripts/sync.sh install-cron
EOF
}

log() {
  printf '[soul-mirror-sync] %s\n' "$*"
}

ensure_log_dir() {
  mkdir -p "${LOG_DIR}"
}

run_scan() {
  ensure_log_dir
  log "running: ${OPENCLAW_BIN} soul-mirror scan $*"
  "${OPENCLAW_BIN}" soul-mirror scan "$@"
}

run_update() {
  ensure_log_dir
  log "running: ${QMD_BIN} update"
  "${QMD_BIN}" update
}

run_embed() {
  ensure_log_dir
  log "running: ${QMD_BIN} embed"
  "${QMD_BIN}" embed
}

run_all() {
  run_scan "$@"
  run_update
  run_embed
}

build_cron_line() {
  local expr="$1"
  local action="$2"
  local logfile="$3"
  local script_path
  script_path="$(cd "${SCRIPT_DIR}" && pwd)/sync.sh"
  printf '%s PATH=/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin %s %s >> %s 2>&1 %s\n' \
    "${expr}" "${script_path}" "${action}" "${logfile}" "${CRON_TAG}"
}

read_crontab() {
  crontab -l 2>/dev/null || true
}

write_crontab() {
  local content="$1"
  printf '%s\n' "${content}" | crontab -
}

install_cron() {
  local scan_expr="${SCAN_EXPR_DEFAULT}"
  local update_expr="${UPDATE_EXPR_DEFAULT}"
  local embed_expr="${EMBED_EXPR_DEFAULT}"

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --scan)
        scan_expr="${2:-}"
        shift 2
        ;;
      --update)
        update_expr="${2:-}"
        shift 2
        ;;
      --embed)
        embed_expr="${2:-}"
        shift 2
        ;;
      -h|--help)
        usage
        return 0
        ;;
      *)
        log "unknown option: $1"
        usage
        return 2
        ;;
    esac
  done

  ensure_log_dir
  local old_tab new_tab
  old_tab="$(read_crontab)"
  new_tab="$(printf '%s\n' "${old_tab}" | sed '/# soul-mirror-scribe$/d' | sed '/sync\.sh \(scan\|update\|embed\)/d')"

  local scan_log update_log embed_log
  scan_log="${LOG_DIR}/scan.log"
  update_log="${LOG_DIR}/update.log"
  embed_log="${LOG_DIR}/embed.log"

  local line_scan line_update line_embed
  line_scan="$(build_cron_line "${scan_expr}" "scan -- --quiet" "${scan_log}")"
  line_update="$(build_cron_line "${update_expr}" "update" "${update_log}")"
  line_embed="$(build_cron_line "${embed_expr}" "embed" "${embed_log}")"

  new_tab="$(printf '%s\n%s%s%s' "${new_tab}" "${line_scan}" "${line_update}" "${line_embed}" | sed '/^$/N;/^\n$/D')"
  write_crontab "${new_tab}"
  log "cron installed"
  show_cron
}

uninstall_cron() {
  local old_tab new_tab
  old_tab="$(read_crontab)"
  new_tab="$(printf '%s\n' "${old_tab}" | sed '/# soul-mirror-scribe$/d' | sed '/sync\.sh \(scan\|update\|embed\)/d')"
  write_crontab "${new_tab}"
  log "cron uninstalled"
}

show_cron() {
  read_crontab | grep 'soul-mirror-scribe' || true
}

main() {
  if [[ $# -lt 1 ]]; then
    usage
    exit 1
  fi

  local cmd="$1"
  shift || true

  case "${cmd}" in
    scan)
      if [[ "${1:-}" == "--" ]]; then
        shift
      fi
      run_scan "$@"
      ;;
    update)
      run_update
      ;;
    embed)
      run_embed
      ;;
    all)
      if [[ "${1:-}" == "--" ]]; then
        shift
      fi
      run_all "$@"
      ;;
    install-cron)
      install_cron "$@"
      ;;
    uninstall-cron)
      uninstall_cron
      ;;
    show-cron)
      show_cron
      ;;
    -h|--help|help)
      usage
      ;;
    *)
      log "unknown command: ${cmd}"
      usage
      exit 2
      ;;
  esac
}

main "$@"
