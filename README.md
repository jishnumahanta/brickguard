# BrickGuard

BrickGuard checks whether an ESP32 Arduino library or example still builds on a newer ESP32 core and whether its firmware image is safe to ship over OTA. It compares clean builds across core versions, groups compiler failures, can ask Tirion for a narrowly constrained repair in an isolated Git worktree, independently verifies that repair, and leaves a morning report with evidence. It does not promise that every library is compatible; it answers **what passed, what regressed, and whether a repair was actually verified?**

## Quick start

Install dependencies with `npm install`, then run `npm test`, `npm run typecheck` and `npm run demo`. The real judge scenario and prerequisites are in [JUDGES.md](JUDGES.md).

## Running the night crew

Run `npm run build` once, then `npm run once -- --only GitReleaseOTA --boards esp32 --cores 3.3.13,4.0.0` for a selected matrix or `npm run night -- --hours 7 --poll-minutes 20` for watch mode. Resume an unfinished round and continue watching with `npm run night -- --resume <runId>`. Set `BRICKGUARD_CACHE` to the Arduino cache root to override `config/night.json`; expected directories are `core-<version>` and `user-<version>`, for example `core-3.3.13` and `user-4.0.0`. A missing requested core directory is an error rather than a fallback to another core. Evidence is under `runs/<runId>/`: final and per-round Markdown/HTML reports, structured `report.json`, `night.log`, Omega checkpoints and tool journals, and `fixes/<signature8>/proof.json` plus `fix.patch`. `npm run plug-test` performs the SIGKILL/resume integration check against real Arduino builds. `npm run tirion:ping` performs a read-only Tirion check. Pushing is disabled unless `--push` or `config/night.json`'s `push` option is enabled; push mode refuses a remote not owned by `jishnumahanta` and opens only a draft PR. For the unattended official run, `bash scripts/official-run.sh` performs and records the preflight, starts the seven-hour crew, and prints the exact resume command; `bash scripts/official-resume.sh official-<run-id>` resumes an interrupted run.

## Architecture

```mermaid
flowchart LR
  S[Scout: pin source commit and matrix] --> B[Builder: clean Arduino CLI builds]
  B --> O[OTA checks: size, headroom, chip, header]
  O --> T[Triage: group diagnostics and repair brief]
  T --> F[Fixer: Tirion in isolated worktree]
  F --> V[Verifier: rebuild, diff, secrets, Sonar]
  V --> R[Reporter: Markdown, HTML, JSON evidence]
  V -. next round if own Sonar gate is not OK .-> SF[Self-fix worktree: tests, lint, audit]
  SF --> R
```

Omega owns the durable workflow, named handoffs, checkpointing and run journal. Scout pins a target commit; Builder runs `arduino-cli compile --clean`; Triage forms cautious compiler repair briefs; Fixer only targets cells that fail on a new core but passed a baseline core; Verifier records named pass/fail/skipped checks; Reporter records final facts rather than inferred success. Rejected fixes retain their branch worktree and reasons.

## Tirion and SonarQube: tool by tool

- **Tirion build worker:** `src/tirion-worker.ts` launches Tirion through Omega's `SubagentSupervisor` with `--cd <worktree>`, build mode, workspace access, `fail-on-ask`, a per-call timeout and a model-request cap. Prompt calls explicitly carry the configured `--build-provider-profile` and `--build-base-model` (defaults `openai` / `gpt-5.6-luna`); subcommands such as secret scans do not receive provider flags; `BRICKGUARD_TIRION_PROFILE` and `BRICKGUARD_TIRION_MODEL` override them without exposing credentials. The prompt contains the failing build command, first compiler diagnostics, affected paths and compatibility constraints. Session id and available token/cost evidence go to the run log and proof.
- **Tirion secret scan:** `tirion secrets scan <worktree> --json --all --untracked --include <changed-path>` runs through the worker process seam, filtered to files in the patch. Any finding, incomplete coverage or nonzero scan rejects the patch; reports keep a short evidence summary rather than embedding scanner JSON.
- **SonarQube Cloud gate:** `src/sonar.ts` uses the public Web API `qualitygates/project_status` and `issues/search`, with injectable `fetch` and optional `SONAR_TOKEN` for private projects. The Verifier checks a target only when `sonarProjects` maps it; otherwise it marks that check skipped. The Reporter always fetches `jishnumahanta_brickguard` on `main`. A failing gate or open issue queues a Tirion self-fix for the next round in this repository's own worktree; tests, lint and high/critical audit must pass.
- **Push and pull request:** Disabled by default. If enabled, BrickGuard confirms the target origin belongs to `jishnumahanta`, pushes only that branch and opens a draft PR in that same fork. It never merges.

## Does it qualify?

| Requirement             | Status  | Link                                                                                                                                                     |
| ----------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Built with Tirion       | done    | [prompts and session ids](docs/BUILD-LOG.md), [prompts](docs/prompts/)                                                                                   |
| Public repo and licence | done    | MIT, this repository                                                                                                                                     |
| SonarQube gate          | done    | [gate on main](https://sonarcloud.io/summary/overall?id=jishnumahanta_brickguard&branch=main)                                                            |
| Runs on Omega           | done    | `npm run check:omega`, workflows in `src/night.ts`                                                                                                       |
| 6-hour unattended log   | done    | [night.log](runs/official-2026-12-22T12-00-39Z/night.log), 7 h 13 min, 12 rounds, [morning report](runs/official-2026-12-22T12-00-39Z/MORNING_REPORT.md) |
| Pull-the-plug test      | done    | [plug-test evidence](runs/plug-test-1797923064442), `npm run plug-test`                                                                                  |
| Demo video              | pending | TBD                                                                                                                                                      |
| Feedback form           | pending | TBD                                                                                                                                                      |

### About the official run

Run `official-2026-12-22T12-00-39Z` started 22 Dec 2026 17:31 IST and ended 23 Dec 00:44 IST (7 h 13 min, 12 rounds, 12 reports, 86 heartbeats, no failed rounds, nobody typed into it). Models: Tirion and Omega both used `gpt-5.4-mini`. Honest notes:

- Two earlier launches were stopped by me within minutes (wrong model and a shutdown bug) and one died after 26 minutes (the report step crashed on a build image removed from disk, fixed in commit `7131d41`). Their folders are not part of the evidence.
- 4 of 30 cells fail on core 4.0.0 (the LibSSH-ESP32 Mbed TLS 4 break). Tirion's repair attempts for that one were rejected by the verifier, and from about 17:57 IST (late in round 1) the model provider refused every Tirion call with `credit_balance_exhausted`, so no working LibSSH fix was produced. The log records every rejection. Omega's model-written triage brief fell back to the deterministic one in all 12 rounds (`modelUsed: false`, 0 Omega model calls); the workflows, checkpoints and tools still ran on Omega.
- The TFT_eSPI repair was verified in round 1 and re-verified in each later round without a new model call. The "12 fixes verified" headline in the morning report counts those re-verifications, not 12 different fixes.
- In the SonarQube Cloud project settings, duplication detection (`sonar.cpd.exclusions`) skips `runs/**`: the repeated per-round report HTML in the committed run evidence pushed new-code duplication over the gate's 3% limit. Those files are still analysed for everything else, and the gate conditions are unchanged.
- The SonarQube gate check inside the Verifier is skipped for third-party forks (no project mapping), and the report says so.

## Other AI tools used

Claude, for research and planning. Tirion was the main tool used to build this project.
