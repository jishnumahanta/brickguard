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
- Error during build: Cannot create build directory: mkdir <path>: operation not permitted: TFT_eSPI/Animated_Eyes_1/esp32/3.3.13, TFT_eSPI/Animated_Eyes_1/esp32/4.0.0

## Fixes accepted / rejected
- Accepted: None recorded.
- Rejected: Error during build: Cannot create build directory: mkdir <path>: operation not permitted: Root cause: Error during build: Cannot create build directory: mkdir <path>: operation not permitted. Affected files: /Volumes/MacStorage/Coding/brickguard-cache/build, /Volumes/MacStorage/Coding/brickguard-cache/build, /Volumes/MacStorage/Coding/brickguard-cache/build, /Volumes/MacStorage/Coding/brickguard-cache/build. Change only the failing code or configuration; preserve unrelated behavior. (modelUsed: false)

## Cost and runtime
- Cost: Budget cap: $1; requests: 3
- Runtime: 0 round(s)

## Needs a human
- None recorded.

## Skipped or retried
- Skipped: Fixer: not implemented yet; Verifier: not implemented yet
- Retried: core growth unknown bytes (unknown%)
