#!/usr/bin/env bash
set -u

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$ROOT_DIR" || exit 1

PRECHECK_ONLY=0
RESUME=0
RUN_ID="official-$(date -u '+%Y-%m-%dT%H-%M-%SZ')"
while [[ "$#" -gt 0 ]]; do
  case "$1" in
    --preflight-only) PRECHECK_ONLY=1; shift ;;
    --resume)
      RESUME=1
      shift
      if [[ "$#" -gt 0 ]]; then RUN_ID=$1; shift; fi
      ;;
    --run-id)
      shift
      if [[ "$#" -gt 0 ]]; then RUN_ID=$1; shift; fi
      ;;
    --run-id=*) RUN_ID=${1#--run-id=}; shift ;;
    *) shift ;;
  esac
done

RUN_DIR="runs/$RUN_ID"
PREFLIGHT_FILE="$RUN_DIR/preflight.txt"
FAILURES=0
CLEANUP_RUN_DIR=0
cleanup_preflight() {
  if [[ "$PRECHECK_ONLY" -eq 1 && "$CLEANUP_RUN_DIR" -eq 1 ]]; then rm -rf "$RUN_DIR"; fi
}
trap cleanup_preflight EXIT
if git diff --quiet && git diff --cached --quiet && [[ -z "$(git status --porcelain)" ]]; then
  INITIAL_GIT_CLEAN=1
else
  INITIAL_GIT_CLEAN=0
fi

if [[ ! -e "$RUN_DIR" ]]; then CLEANUP_RUN_DIR=1; fi
mkdir -p "$RUN_DIR"
: > "$PREFLIGHT_FILE"
exec > >(tee -a "$PREFLIGHT_FILE") 2>&1
printf 'BrickGuard official preflight: %s\n' "$RUN_ID"
printf 'Started: %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')"

check_command() {
  NAME=$1
  shift
  if OUTPUT=$("$@" 2>&1); then
    printf 'PASS %s: %s\n' "$NAME" "$(printf '%s' "$OUTPUT" | tail -1)"
  else
    printf 'FAIL %s: %s\n' "$NAME" "$(printf '%s' "$OUTPUT" | tail -1)"
    FAILURES=$((FAILURES + 1))
  fi
}

if command -v tirion >/dev/null 2>&1; then
  printf 'PASS tirion on PATH: %s\n' "$(command -v tirion)"
  check_command 'tirion version' tirion --version
else
  printf 'FAIL tirion on PATH: install tirion or add it to PATH\n'
  FAILURES=$((FAILURES + 1))
fi
if command -v omega >/dev/null 2>&1; then
  printf 'PASS omega on PATH: %s\n' "$(command -v omega)"
  check_command 'omega version' omega --version
else
  printf 'FAIL omega on PATH: install omega or add it to PATH\n'
  FAILURES=$((FAILURES + 1))
fi
for TOOL in arduino-cli caffeinate; do
  if command -v "$TOOL" >/dev/null 2>&1; then
    printf 'PASS %s on PATH: %s\n' "$TOOL" "$(command -v "$TOOL")"
  else
    printf 'FAIL %s on PATH: install it or add it to PATH\n' "$TOOL"
    FAILURES=$((FAILURES + 1))
  fi
done
check_command 'arduino-cli version' arduino-cli version

PROFILE=${BRICKGUARD_TIRION_PROFILE:-openai}
MODEL=${BRICKGUARD_TIRION_MODEL:-gpt-5.6-luna}
printf 'INFO Tirion route: profile=%s model=%s\n' "$PROFILE" "$MODEL"
check_command 'Tirion provider ping' npm run tirion:ping --silent
check_command 'Omega architecture/provider check' npm run check:omega --silent
check_command 'Omega provider ping' npm run omega:ping --silent
check_command 'build artifacts for Sonar client' npm run build --silent

CACHE_ROOT=${BRICKGUARD_CACHE:-/Volumes/MacStorage/Coding/brickguard-cache}
for CORE in 3.3.13 4.0.0; do
  if [[ -d "$CACHE_ROOT/core-$CORE" ]]; then
    printf 'PASS core data directory: %s\n' "$CACHE_ROOT/core-$CORE"
  else
    printf 'FAIL core data directory missing: %s\n' "$CACHE_ROOT/core-$CORE"
    FAILURES=$((FAILURES + 1))
  fi
done

AVAILABLE_KB=$(df -Pk "$CACHE_ROOT" 2>/dev/null | tail -1 | awk '{print $4}')
if [[ -n "${AVAILABLE_KB:-}" && "$AVAILABLE_KB" -ge $((20 * 1024 * 1024)) ]]; then
  printf 'PASS free disk: %s KiB available\n' "$AVAILABLE_KB"
else
  printf 'FAIL free disk: need at least 20 GiB under %s\n' "$CACHE_ROOT"
  FAILURES=$((FAILURES + 1))
fi
check_command 'network reachable' curl -fsS --max-time 10 https://sonarcloud.io/api/system/status

if [[ "$INITIAL_GIT_CLEAN" -eq 1 ]]; then
  printf 'PASS repository git status: clean at launch\n'
else
  printf 'FAIL repository git status: working tree is not clean\n'
  FAILURES=$((FAILURES + 1))
fi

if SONAR_RESULT=$(node --input-type=module -e "import { SonarClient } from './dist/sonar.js'; const result = await new SonarClient().projectStatus('jishnumahanta_brickguard', 'main'); if (result.gate.status !== 'OK') throw new Error('gate=' + result.gate.status); console.log('gate=OK openIssues=' + result.issues.length);" 2>&1); then
  printf 'PASS SonarQube gate: %s\n' "$SONAR_RESULT"
else
  printf 'FAIL SonarQube gate: %s\n' "$(printf '%s' "$SONAR_RESULT" | tail -1)"
  FAILURES=$((FAILURES + 1))
fi

printf 'Preflight result: %s (%d failure(s))\n' "$(if [[ "$FAILURES" -eq 0 ]]; then printf PASS; else printf FAIL; fi)" "$FAILURES"
printf 'Resume command: bash scripts/official-resume.sh %s\n' "$RUN_ID"
if [[ "$PRECHECK_ONLY" -eq 1 ]]; then
  if [[ "$FAILURES" -eq 0 ]]; then exit 0; else exit 1; fi
fi
if [[ "$FAILURES" -ne 0 ]]; then
  printf 'Official run not started: fix every failed preflight check.\n'
  exit 1
fi

LOCK_FILE="$RUN_DIR/.lock"
if [[ -f "$LOCK_FILE" ]]; then
  PID=$(cat "$LOCK_FILE")
  if kill -0 "$PID" 2>/dev/null; then
    printf 'Official run refused: %s is already live with pid %s.\n' "$RUN_ID" "$PID"
    exit 1
  fi
  rm -f "$LOCK_FILE"
fi
printf '%s\n' "$$" > "$LOCK_FILE"
trap 'rm -f "$LOCK_FILE"; cleanup_preflight' EXIT
LOG_FILE="$RUN_DIR/stdout.log"
printf 'Starting official run; output is appended to %s\n' "$LOG_FILE"
printf 'Exact resume command: bash scripts/official-resume.sh %s\n' "$RUN_ID"
caffeinate -dims npm run night -- --hours 7 --run-id "$RUN_ID" --no-input >> "$LOG_FILE" 2>&1
