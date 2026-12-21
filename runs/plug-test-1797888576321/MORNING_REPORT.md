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
- <path>: <path>: error reading Esp.cpp.o: file truncated: TFT_eSPI/Animated_Eyes_1/esp32/3.3.13
- <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: TFT_eSPI/Animated_Eyes_1/esp32/4.0.0

## Fixes accepted / rejected
- Accepted: None recorded.
- Rejected: <path>: <path>: error reading Esp.cpp.o: file truncated: Root cause: <path>: <path>: error reading Esp.cpp.o: file truncated. Affected files: /Volumes/MacStorage/Coding/brickguard-cache/core-3.3.13/packages/esp32/tools/esp-x32/2610/bin/../lib/gcc/xtensa-esp-elf/14.4.0/../../../../xtensa-esp-elf/bin/ar, /Volumes/MacStorage/Coding/brickguard-cache/build/TFT_eSPI_Animated_Eyes_1_esp32_3.3.13/core/core.a, /Volumes/MacStorage/Coding/brickguard-cache/core-3.3.13/packages/esp32/tools/esp-x32/2610/bin/../lib/gcc/xtensa-esp-elf/14.4.0/../../../../xtensa-esp-elf/bin/ar, /Volumes/MacStorage/Coding/brickguard-cache/build/TFT_eSPI_Animated_Eyes_1_esp32_3.3.13/core/core.a. Change only the failing code or configuration; preserve unrelated behavior. (modelUsed: false); <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?: Root cause: <path>:<n>:<n>: error: 'VSPI_HOST' was not declared in this scope; did you mean 'SPI3_HOST'?. Affected files: /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c, /Volumes/MacStorage/Coding/brickguard/work/TFT_eSPI/Processors/TFT_eSPI_ESP32.c. Change only the failing code or configuration; preserve unrelated behavior. (modelUsed: false)

## Cost and runtime
- Cost: Budget cap: $1; requests: 3
- Runtime: 0 round(s)

## Needs a human
- None recorded.

## Skipped or retried
- Skipped: Fixer: not implemented yet; Fixer: not implemented yet; Verifier: not implemented yet; Verifier: not implemented yet
- Retried: core growth unknown bytes (unknown%)
