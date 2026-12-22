#!/usr/bin/env bash
set -u

if [ "$#" -ne 1 ] || [ -z "$1" ]; then
  printf 'Usage: bash scripts/official-resume.sh official-<run-id>\n' >&2
  exit 2
fi

RUN_ID=$1
case "$RUN_ID" in
  official-*) ;;
  *) printf 'Refusing to resume a non-official run id: %s\n' "$RUN_ID" >&2; exit 2 ;;
esac

exec bash "$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/official-run.sh" --resume "$RUN_ID"
