# Judge runbook

BrickGuard answers: **does this Arduino library/example still build on the new ESP32 core, and is the resulting image safe to ship OTA?** The demo is intentionally real: it uses Arduino CLI, installed cores, Tirion, Git worktrees, SonarQube Cloud and the configured GitHub checkouts. It does not substitute fake runners.

## Prerequisites

- Node.js 22.18 or newer and npm.
- `arduino-cli` available on `PATH`.
- Tirion installed and signed in for headless build-mode sessions. The worker runs `tirion --prompt ... --cd <worktree> --mode build --access workspace --prompt-permission-mode fail-on-ask`.
- If `~/.omega` is not writable, set `OMEGA_HOME` to a private writable directory before running; BrickGuard forwards only that explicit optional setting alongside `PATH` and `HOME` to the worker.
- Git configured with `user.name` and `user.email`; GitHub CLI `gh` is optional and only used when pushing is explicitly enabled.
- Network access to GitHub, the configured model provider and public SonarQube Cloud.

Install both ESP32 cores into separate Arduino data folders. From the repository root, the helper below installs them into the expected cache layout:

```sh
BRICKGUARD_CACHE=/Volumes/MacStorage/Coding/brickguard-cache scripts/setup-cores.sh
```

The equivalent commands are:

```sh
mkdir -p /Volumes/MacStorage/Coding/brickguard-cache/core-3.3.13 /Volumes/MacStorage/Coding/brickguard-cache/user-3.3.13
ARDUINO_DIRECTORIES_DATA=/Volumes/MacStorage/Coding/brickguard-cache/core-3.3.13 ARDUINO_DIRECTORIES_USER=/Volumes/MacStorage/Coding/brickguard-cache/user-3.3.13 arduino-cli core update-index
ARDUINO_DIRECTORIES_DATA=/Volumes/MacStorage/Coding/brickguard-cache/core-3.3.13 ARDUINO_DIRECTORIES_USER=/Volumes/MacStorage/Coding/brickguard-cache/user-3.3.13 arduino-cli core install esp32:esp32@3.3.13

mkdir -p /Volumes/MacStorage/Coding/brickguard-cache/core-4.0.0 /Volumes/MacStorage/Coding/brickguard-cache/user-4.0.0
ARDUINO_DIRECTORIES_DATA=/Volumes/MacStorage/Coding/brickguard-cache/core-4.0.0 ARDUINO_DIRECTORIES_USER=/Volumes/MacStorage/Coding/brickguard-cache/user-4.0.0 arduino-cli core update-index
ARDUINO_DIRECTORIES_DATA=/Volumes/MacStorage/Coding/brickguard-cache/core-4.0.0 ARDUINO_DIRECTORIES_USER=/Volumes/MacStorage/Coding/brickguard-cache/user-4.0.0 arduino-cli core install esp32:esp32@4.0.0
```

BrickGuard reads the same cache layout:

```text
$BRICKGUARD_CACHE/
├── core-3.3.13/    # Arduino data directory with esp32:esp32@3.3.13
├── user-3.3.13/    # per-core Arduino user directory
├── core-4.0.0/     # Arduino data directory with esp32:esp32@4.0.0
├── user-4.0.0/     # per-core Arduino user directory
└── build/          # clean per-cell build outputs
```

The default is `/Volumes/MacStorage/Coding/brickguard-cache`. A missing data directory is a hard error, not a fallback to another core.

## Install and run

```sh
npm install
npm run demo
npm run plug-test
npm test
```

`npm run demo` builds and runs only TFT_eSPI's `esp32` board example against cores 3.3.13 and 4.0.0. It allows one real repair attempt, never pushes, and writes to a fresh `runs/demo-<timestamp>/` directory. A typical run takes about 10–15 minutes, depending on core downloads, model response and compiler time. The exact duration and result are in the run artifacts; do not infer success from the demo command starting.

The expected scenario is a pass on 3.3.13 and a `VSPI_HOST` failure on 4.0.0. Tirion receives a worktree on a `brickguard/fix-<signature8>` branch. The Verifier then clean-builds the fixed core and baseline core, checks OTA slot/headroom/chip/header evidence, checks changed files and scans the diff for secrets. If any check fails, the report says `REJECTED`, preserves the worktree and names the failing evidence. It never converts a failed or unavailable check into a pass.

## Where to look

- `runs/demo-<timestamp>/MORNING_REPORT.md` is the final whole-night summary.
- `runs/demo-<timestamp>/MORNING_REPORT.html` is the self-contained report page.
- `runs/demo-<timestamp>/report.json` is structured final evidence.
- `runs/demo-<timestamp>/round-1/` contains the round report, checkpoint and Omega tool journal.
- `runs/demo-<timestamp>/fixes/<signature8>/proof.json` and `fix.patch` contain verifier evidence and the exact patch.
- `runs/demo-<timestamp>/night.log` is the JSON-lines event log, including workflow steps, worker session IDs and token usage.
- Rejected worktrees remain under `work/worktrees/` for review.

The run log uses IST timestamps and sequence numbers. Look for `step_started` / `step_finished` and `workflow_event` to follow Scout, Builder, Triage, Fixer, Verifier and Reporter. A `fixer.session` event records the Tirion session id and usage. A `fixer.rejected` event records the reasons; the report's named check evidence is authoritative for acceptance. A reported skipped Sonar check means no target mapping was configured, not that the gate passed.

## Unit tests and quality checks

```sh
npm test
npm run coverage
npm run check:omega
npm run typecheck
npm run lint
npm run format:check
npm run build
npm audit --audit-level=high
```

The plug test is an integration test: it interrupts and resumes a real Arduino build. It needs the configured cache and can take several minutes. Do not run it as a replacement for the unit tests.

For reference, the unattended official-run helpers are `bash scripts/official-run.sh` (preflight, seven-hour launch and resume command) and `bash scripts/official-resume.sh official-<run-id>` (resume after a crash or reboot). They are operational helpers, not additional judge steps.
