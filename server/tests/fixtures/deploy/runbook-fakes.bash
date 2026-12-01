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

source "$1"
