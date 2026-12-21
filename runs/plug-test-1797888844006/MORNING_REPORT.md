# Is my firmware safe to ship on core 4.0.0?

## Build matrix

| Target / example | Core | Board | Result |
|---|---|---|---|
| TFT_eSPI/Animated_Eyes_1 | 3.3.13 | esp32 | FAIL |
| TFT_eSPI/Animated_Eyes_1 | 4.0.0 | esp32 | FAIL |

## OTA checks

| Cell | Check | Status | Detail |
|---|---|---|---|

## Failure groups
- <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: TFT_eSPI/Animated_Eyes_1/esp32/4.0.0
- collect2: error: ld returned <n> exit status: TFT_eSPI/Animated_Eyes_1/esp32/3.3.13

## Fixes accepted / rejected
- Accepted: None recorded.
- Rejected: <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: Root cause: <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?. Affected files: /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c, /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c. Change only the failing code or configuration; preserve unrelated behavior. (modelUsed: false); collect2: error: ld returned <n> exit status: Root cause: collect2: error: ld returned <n> exit status. Affected files: not identified in compiler output. Change only the failing code or configuration; preserve unrelated behavior. (modelUsed: false)

## Cost and runtime
- Cost: Budget cap: $1; requests: 3
- Runtime: 0 round(s)

## Needs a human
- None recorded.

## Skipped or retried
- Skipped: Fixer: not implemented yet; Fixer: not implemented yet; Verifier: not implemented yet; Verifier: not implemented yet
- Retried: core growth unknown bytes (unknown%)
