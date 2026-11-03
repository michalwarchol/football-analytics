# Prospective automation

Scheduling is prepared and left disabled. The supported single-user run is the manual command in [prospective operations](prospective-operations.md): `pnpm daily:check` and `pnpm daily`. Do not enable the timers below for that workflow. `scheduler_enabled` in `config/prospective.json` stays false. Example unit files under `ops/systemd/` and `ops/cron/` are not installed by the application.

## What each job does

| Job | Command | Suggested cadence | Provider calls |
| --- | --- | --- | --- |
| Sync | `pnpm data:current:sync --execute` | Every 6 hours | One league-matches request per available competition, then pagination. Five leagues plus the configured cups. Interval is `minIntervalMs` (350). |
| Predict | `pnpm ml:prospective:workflow --execute` | Every 30 minutes | None. Refuses to store rows when the latest fetch is older than 48 hours. |
| Results | `pnpm data:current:sync --execute` then `pnpm ml:prospective:evaluate` | Every 6 hours, including after match days | Same sync budget as the sync job. Evaluate only reads the database. |
| Monitor | `pnpm ml:prospective:report` and `pnpm ml:prospective:health` | Once a day | None. |

Discovery (`--discover`) is not on the timer. A full sync of 15 competitions at one request each is about 15 requests before extra pages, or about 60 requests per day at a 6-hour cadence. Do not lower the interval below the configured 350 ms, and do not run a second sync while the lock is held.

The prediction window is three hours wide. A 30-minute check sees a window more than once. If the computer is off through the whole window, the next health report marks the fixture `MISSED` when it had been observed in time. It does not invent an on-time timestamp.

## Install on a local Linux machine

Edit the working directory in the example files. Load secrets from an environment file, not from the command line.

```bash
sudo cp ops/systemd/football-analytics-sync.service /etc/systemd/system/
sudo cp ops/systemd/football-analytics-sync.timer /etc/systemd/system/
sudo cp ops/systemd/football-analytics-predict.service /etc/systemd/system/
sudo cp ops/systemd/football-analytics-predict.timer /etc/systemd/system/
sudo cp ops/systemd/football-analytics-monitor.service /etc/systemd/system/
sudo cp ops/systemd/football-analytics-monitor.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now football-analytics-sync.timer
sudo systemctl enable --now football-analytics-predict.timer
sudo systemctl enable --now football-analytics-monitor.timer
```

## Disable

```bash
sudo systemctl disable --now football-analytics-sync.timer
sudo systemctl disable --now football-analytics-predict.timer
sudo systemctl disable --now football-analytics-monitor.timer
```

Removing the timer stops the schedule. Stored predictions remain. Set `scheduler_enabled` back to false if it was changed. `pnpm ml:prospective:schedule` exits without a long-running process while that flag is false.

## Locks and logs

Each example service uses `flock -n` so a second start exits instead of overlapping. Standard output is appended under `/var/log/football-analytics/`. The commands do not print `FOOTYSTATS_API_KEY`. HTTP 429 stops the season import, records `HTTP_429` on the checkpoint summary, and leaves the season resumable.

## Restart

Start the machine, then run health before the next prediction window:

```bash
pnpm data:current:health
pnpm ml:prospective:health
pnpm ml:prospective:workflow
```

Run sync and `workflow --execute` only when you want those side effects. A missed window stays missed.
