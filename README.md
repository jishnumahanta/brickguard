# BrickGuard

BrickGuard is a work-in-progress toolkit for checking ESP32 library builds across Arduino-ESP32 core versions and evaluating OTA image safety. The core modules are being developed; no automated overnight runner is included yet.

## Quick start

Install dependencies with `npm install`, then run `npm test` and `npm run typecheck`.

## Running the night crew

Run `npm run build` once, then `npm run once` for a single pass or `npm run night -- --hours 7` for watch mode. Resume an Omega workflow with `npm run night -- --resume <runId>`. Set `BRICKGUARD_CACHE` to the Arduino cache root to override `config/night.json`; expected directories are `core-<version>` and `user-<version>`, for example `core-3.3.13` and `user-3.3.13`. A missing requested core directory is an error rather than a fallback to another core. `npm run tirion:ping` performs a read-only Tirion check.

## Other AI tools used

Claude, for research and planning. Tirion was the main tool used to build this project.
