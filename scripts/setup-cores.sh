#!/usr/bin/env bash
set -euo pipefail

CACHE_ROOT="${BRICKGUARD_CACHE:-/Volumes/MacStorage/Coding/brickguard-cache}"
CORES=(3.3.13 4.0.0)

for CORE in "${CORES[@]}"; do
  DATA_DIR="$CACHE_ROOT/core-$CORE"
  USER_DIR="$CACHE_ROOT/user-$CORE"
  mkdir -p "$DATA_DIR" "$USER_DIR"
  echo "Installing esp32:esp32@$CORE into $DATA_DIR"
  ARDUINO_DIRECTORIES_DATA="$DATA_DIR" \
  ARDUINO_DIRECTORIES_USER="$USER_DIR" \
    arduino-cli core update-index
  ARDUINO_DIRECTORIES_DATA="$DATA_DIR" \
  ARDUINO_DIRECTORIES_USER="$USER_DIR" \
    arduino-cli core install "esp32:esp32@$CORE"
done

printf '\nArduino cores are ready under %s\n' "$CACHE_ROOT"
