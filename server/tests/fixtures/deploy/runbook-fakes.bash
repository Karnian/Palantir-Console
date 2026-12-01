#!/bin/bash
root="$HOME/.local/share/palantir"
node=fake_node
tool=deploy.mjs
sha="$TEST_SHA"
export root node tool sha

function git {
  printf 'git %s\n' "$*"
  return "${GIT_RESULT:-0}"
}

function systemctl {
  printf '%s\n' "systemctl $*" >&2
  case "$*" in
    *' -p ActiveState '*) printf '%s\n' "${APP_STATE:-inactive}" ;;
    *' -p LoadState '*) printf 'loaded\n' ;;
    *' -p MainPID '*) printf '123\n' ;;
    *' -p ControlGroup '*) printf '/%s\n' "${*: -1}" ;;
  esac
}

function fake_node {
  if [ "$1" = "$tool" ] && [ "$2" = maintenance ]; then
    printf 'maintenance %s\n' "$*" >&2
    return "${MAINTENANCE_RESULT:-0}"
  fi
  if [ "$1" = '-e' ]; then cat >/dev/null; fi
}

function sqlite3 {
  printf 'sqlite3 %s\n' "$*" >&2
  local command="${*: -1}"
  case "$command" in
    '.backup "'*)
      local target="${command#'.backup "'}"
      target="${target%\"}"
      printf 'fake database\n' > "$target"
      ;;
    'PRAGMA integrity_check;') printf '%s\n' "${INTEGRITY_RESULT:-ok}" ;;
    *) return 2 ;;
  esac
}

function npm {
  printf 'npm %s\n' "$*" >&2
}

source "$1" <<< "$TEST_SHA"
