# MR LATE

## Description
This software is used to recover files from hdd with capability to slow down the copy process to recover files that from a damaged hdd/ssd.

I'm facing an issue with my ssd when I try to copy large number of files with normal copy process and the ssd will eventually disconnect and force eject itself. So I decided to create this software to control the copy process.

## Features
- Custom copy speed process
- Stateful copy process to stop and resume
- Filtering date of files to copy
- Live progress with ETA (elapsed time, average speed, remaining size, estimated completion)

## Configuration (src/app-config.json)
- `sourceFolder`: folder to scan (e.g. `/Volumes/SSD`)
- `destinationFolder`: where files are copied (e.g. `/Volumes/HDD/recovered`)
- `maxBwLimit`: throttle in KB/s for large files. `0` = no limit
- `delayBetweenCopies`: pause in ms between files. `0` = no pause
- `grabFileFromThisDate`: only copy files created on/after this date; empty = all files
- `includeExtensions`: only copy these extensions, e.g. `["jpg","jpeg","heic","png","mov","mp4"]`; empty = all files
- `stallTimeoutSec`: how long a file may show no progress before it is killed and reported (lower = skip bad areas faster)
- `maxAttempts`: how many times a failing file is retried before it is marked SKIPPED (stops a bad sector from looping the USB reset/replug cycle forever)

## Speed tuning
- `maxBwLimit: 0` and `delayBetweenCopies: 0` gives full speed (use only if the drive behaves)
- Files under 1 MB are never throttled, 1 MB to 1 GB get `maxBwLimit * 1.5`, larger files get `maxBwLimit`
- Progress output is only emitted when stdout is a TTY

## Heartbeat and stall alerts
- every `heartbeatIntervalSec` (default 10s) the app writes `logs/heartbeat.json` with current file, completed/total files, bytes, `lastProgressAt`
- if a file shows no progress for `stallTimeoutSec` (default 120s), the app logs STALLED, shows a macOS notification, POSTs an alert to `notifyWebhookUrl` (signed with `notifyWebhookSecret` as `X-Hub-Signature-256: sha256=...`), then kills the hung rsync and continues
- env vars `MR_LATE_WEBHOOK_URL` and `MR_LATE_WEBHOOK_SECRET` override the config values

## Security notes
- `find` is run with `execFile` (no shell interpolation of paths)
- File paths are validated to be inside `sourceFolder` before copying
- rsync is invoked with `--` so file names cannot be parsed as options

## Disclaimer
This software is still in development and not recommended to use in production environment. Use at your own risk. It only tested on MacOS.
