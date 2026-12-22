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

| Requirement             | Status  | Link |
| ----------------------- | ------- | ---- |
| Built with Tirion       | pending | TBD  |
| Public repo and licence | pending | TBD  |
| SonarQube gate          | pending | TBD  |
| Runs on Omega           | pending | TBD  |
| 6-hour unattended log   | pending | TBD  |
| Pull-the-plug test      | pending | TBD  |
| Demo video              | pending | TBD  |
| Feedback form           | pending | TBD  |

## Other AI tools used

Claude, for research and planning. Tirion was the main tool used to build this project.
