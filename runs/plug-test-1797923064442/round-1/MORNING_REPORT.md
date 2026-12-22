Safe to ship on core 4.0.0: YES. 0 of 2 cells fail; 1 fix verified, 0 needs you.

# BrickGuard morning report

Round: 1

## What happened last night
- 22 Dec 2026, 12:34:51 pm — Round 1 started; Scout pinned 2 matrix cell(s).
- 22 Dec 2026, 12:35:41 pm — Verified a fix for TFT_eSPI on 4.0.0.
- 22 Dec 2026, 12:35:42 pm — Builder completed 2 pass(es) and 0 failure(s).
- 22 Dec 2026, 12:35:42 pm — BrickGuard SonarQube gate OK; 1 open issue(s).
- 22 Dec 2026, 12:35:42 pm — Round 1 report completed.

## Build matrix

| Target / example | Core | Board | Result | Image bytes | Growth vs baseline |
|---|---|---|---|---:|---:|
| TFT_eSPI/Animated_Eyes_1 | 3.3.13 | esp32 | PASS | 484548 | not available |
| TFT_eSPI/Animated_Eyes_1 | 4.0.0 | esp32 | PASS | 496832 | 12284 B (2.5%) |

## OTA checks

| Cell | Check | Status | Detail |
|---|---|---|---|
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | app_image | pass | Candidate app image |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | fits_ota_slot | pass | 484720 / 1310720 bytes |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | slot_headroom | pass | 37.0% used |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | chip_matches_board | pass | ESP32 vs esp32 |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | valid_image_header | pass | Valid ESP image header |
| TFT_eSPI/Animated_Eyes_1/esp32/4.0.0 | app_image | pass | Candidate app image |
| TFT_eSPI/Animated_Eyes_1/esp32/4.0.0 | fits_ota_slot | pass | 496992 / 1310720 bytes |
| TFT_eSPI/Animated_Eyes_1/esp32/4.0.0 | slot_headroom | pass | 37.9% used |
| TFT_eSPI/Animated_Eyes_1/esp32/4.0.0 | chip_matches_board | pass | ESP32 vs esp32 |
| TFT_eSPI/Animated_Eyes_1/esp32/4.0.0 | valid_image_header | pass | Valid ESP image header |

## Failure groups
- error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: TFT_eSPI/Animated_Eyes_1/esp32/4.0.0

## Fixes and proof
- **ACCEPTED — error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?.** Previously committed fix passed all verifier checks again.
  - Checks: new_core_build:TFT_eSPI/Animated_Eyes_1/esp32/4.0.0: pass (clean build passed; exit 0; ); baseline_build:TFT_eSPI/Animated_Eyes_1/esp32/3.3.13: pass (baseline build passed; exit 0); ota_image_safety: pass (app_image=pass (Candidate app image); fits_ota_slot=pass (496992 / 1310720 bytes); slot_headroom=pass (37.9% used); chip_matches_board=pass (ESP32 vs esp32); valid_image_header=pass (Valid ESP image header)); small_source_diff: pass (6 changed lines (limit 60); Processors/TFT_eSPI_ESP32.c | 6 +++++-
 1 file changed, 5 insertions(+), 1 deletion(-)); allowed_files_only: pass (Processors/TFT_eSPI_ESP32.c); secrets_scan: pass (exit 0; complete; scanned 1 file(s); findings=0; reviewed examples=0); sonarqube_gate: skipped (not configured, skipped)
  - Session: sess_0f1f7bae8c4861d1; token usage: input_tokens=38145, output_tokens=318; branch: brickguard/fix-2034bb3b; PR: not pushed.
  - Proof: /Volumes/MacStorage/Coding/brickguard/runs/plug-test-1797923064442/fixes/2034bb3b/proof.json; patch: /Volumes/MacStorage/Coding/brickguard/runs/plug-test-1797923064442/fixes/2034bb3b/fix.patch.

## Needs you
- [ ] No human action is currently requested.

## Cost and runtime
- Cost: Tirion $0.0009; Omega not available; subscription-covered: yes.
- Model usage: 1 Tirion session(s): input_tokens=38145, output_tokens=318; Omega request budget 3, measured token totals unavailable..
- Runtime: 2026-12-22T07:04:51.325Z to 2026-12-22T07:05:42.401Z; 1 round(s); 0 heartbeats.

## Things that went wrong
- Skipped check: sonarqube_gate: not configured, skipped

## SonarQube gate
[jishnumahanta_brickguard (main): OK; 1 open issue(s)](https://sonarcloud.io/summary/overall?id=jishnumahanta_brickguard&branch=main).
- MAJOR typescript:S8786 (AaKaidaKr-7SsrgKkhn1:168): Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.
