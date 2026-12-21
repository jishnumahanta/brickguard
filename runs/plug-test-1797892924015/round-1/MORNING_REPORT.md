# Is my firmware safe to ship on core 4.0.0?

## Build matrix

| Target / example | Core | Board | Result | Image bytes | Program limit |
|---|---|---|---|---:|---:|
| TFT_eSPI/Animated_Eyes_1 | 3.3.13 | esp32 | PASS | 484548 | 1310720 |
| TFT_eSPI/Animated_Eyes_1 | 4.0.0 | esp32 | FAIL | unknown | unknown |

## OTA checks

| Cell | Check | Status | Detail |
|---|---|---|---|
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | app_image | pass | Candidate app image |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | fits_ota_slot | pass | 484704 / 1310720 bytes |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | slot_headroom | pass | 37.0% used |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | chip_matches_board | pass | ESP32 vs esp32 |
| TFT_eSPI/Animated_Eyes_1/esp32/3.3.13 | valid_image_header | pass | Valid ESP image header |

## Failure groups
- <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: TFT_eSPI/Animated_Eyes_1/esp32/4.0.0

## Fixes accepted / rejected
- Accepted: None recorded.
- Rejected: [{"cellId":"TFT_eSPI/Animated_Eyes_1/esp32/3.3.13","text":"Root cause: Build passed. Affected files: not identified in compiler output. Change only the failing code or configuration; preserve unrelated behavior.","modelUsed":false},{"cellId":"TFT_eSPI/Animated_Eyes_1/esp32/4.0.0","text":"Root cause: /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c:40:36: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?. Affected files: /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c, /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c. Change only the failing code or configuration; preserve unrelated behavior.","modelUsed":false}]

## Cost and runtime
- Cost: Budget cap: $1; requests: 3
- Runtime: Omega workflow plug-test-1797892924015-round-1

## Needs a human
- None recorded.

## Skipped or retried
- Skipped: Fixer and Verifier: not implemented yet (<path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?)
- Retried: core growth unknown bytes (unknown%)
