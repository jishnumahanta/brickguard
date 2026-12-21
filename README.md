# BrickGuard

BrickGuard checks ESP32 library builds across Arduino-ESP32 core versions and evaluates OTA image safety. The night runner uses Omega workflows and durable checkpoints to resume interrupted rounds.

## Quick start

Install dependencies with `npm install`, then run `npm test` and `npm run typecheck`.

## Running the night crew

Run `npm run build` once, then `npm run once -- --only GitReleaseOTA --boards esp32 --cores 3.3.13,4.0.0` for a selected matrix or `npm run night -- --hours 7 --poll-minutes 20` for watch mode. Resume an unfinished round and continue watching with `npm run night -- --resume <runId>`. Set `BRICKGUARD_CACHE` to the Arduino cache root to override `config/night.json`; expected directories are `core-<version>` and `user-<version>`, for example `core-3.3.13` and `user-3.3.13`. A missing requested core directory is an error rather than a fallback to another core. Evidence is under `runs/<runId>/`: `night.log` is the human-readable JSON-lines event log, each `round-<n>/checkpoint.json` is an Omega checkpoint, each round has an Omega tool journal and `MORNING_REPORT.md`, and `manifest.json` tracks watch progress. `npm run plug-test` performs the SIGKILL/resume integration check against real Arduino builds. `npm run tirion:ping` performs a read-only Tirion check.

## Other AI tools used

Claude, for research and planning. Tirion was the main tool used to build this project.
