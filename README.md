# Omaha Drain — TV Board

Live technician performance board, fed directly from the ServiceTitan Reporting API.

Replaces the old chain: ServiceTitan → Zapier → Google Drive → Apps Script → Google Sheets.

## Setup

### 1. Environment variables

In Netlify → Site settings → Environment variables, add these four.
**Never commit them to the repo.**

| Key | Value |
| --- | --- |
| `ST_CLIENT_ID` | from ServiceTitan → Settings → Integrations → API Application Access |
| `ST_CLIENT_SECRET` | same screen (shown once — regenerate if lost) |
| `ST_APP_KEY` | from developer.servicetitan.io → My Apps |
| `ST_TENANT_ID` | `4652044181` |
| `ST_SETTINGS_CLIENT_ID` | optional: the ST-auditor app's client ID, used only to read technicians and business units |
| `ST_SETTINGS_CLIENT_SECRET` | optional: the ST-auditor app's client secret |
| `ST_SETTINGS_APP_KEY` | optional: the ST-auditor app's app key |

### 2. Verify the connection

Deploy, then open:

```
https://rankingtvapp.netlify.app/api/report-meta
```

This returns every field and parameter the report exposes, with exact API names.
If it errors, the message tells you which of the four env vars is wrong.

### 3. Check the feed

```
https://rankingtvapp.netlify.app/api/feed?debug=1
```

`debug=1` shows which parameters were sent and how they were resolved.
Any parameter marked `REQUIRED but unmapped` needs an entry in
`config/board-config.json` → `report.parameterOverrides`.

## Changing the board

**ServiceTitan runs the roster.** `/api/config` reads every technician from ServiceTitan
(cached 15 minutes) and builds the board from it:

| On the board | Comes from ServiceTitan |
| --- | --- |
| Who is listed | Every technician |
| Shown or not | Active flag. Inactive techs leave the live boards but still appear as past monthly winners |
| Which board | The tech's business unit, matched by `boards.unitMatch` in `config/board-config.json` ("Service" → Service, "Install" → Install, "Sales" → Sales) |
| Title on the card | The tech's Position, worded by `positionTitles` in `config/board-config.json` |
| Left off | Anyone whose Position contains "manager", or whose business unit matches no board |

So: **add a tech** by adding them in ServiceTitan, **remove one** by setting them inactive,
**move one** by changing their business unit, **change a title** by changing their Position.

`/admin.html` is optional. Per tech it can override the title, the board and the photo, untick
"Always show", or hide someone. Blank fields follow ServiceTitan.

If ServiceTitan can't be reached the last good list is used. If it has never been reached, the
old admin roster is served so the TVs keep working.

Photos: ServiceTitan's API has no technician photo. Upload one on the admin page (click the
avatar) or commit it to `photos/` and list it under `photos` in `config/board-config.json`
by full ServiceTitan name.

Targets: edit `targets.<board>.monthlyRevenue`; turn off prorated goals with `prorateTargets: false`.
Commit the change. Netlify redeploys in about 30 seconds.

## Date ranges

`/api/feed` defaults to month-to-date. Also accepts `?range=wtd` and `?range=ytd`.

Note: the old scheduled export was running a rolling **week**, not MTD.
This function computes the range explicitly, so the board now matches its header.

## Monthly Winners slide

The fourth slide in the rotation (`?unit=winners` to lock a TV to it) shows the
#1 Service (revenue), Sales (total sold) and Install (revenue) tech for every
month since `winners.startMonth` in `config/board-config.json`. The current
month is labeled "Leading".

Data comes from `/api/winners`, which runs the same report once per month and
caches results in Netlify Blobs. Past months are re-pulled every 6 hours, so
late adjustments still change the winner. To respect the rate limit, each call
pulls at most 3 months, so a fresh deploy can take a minute or two to fill in.

## Notes

- Tokens last 15 minutes and are cached in memory between invocations.
- ServiceTitan rate limit is 5 calls of the same report per minute per tenant.
  A 15-minute board refresh is nowhere near that.
- The app has **read-only** scope: the `technician` report category plus Settings →
  Technicians and Settings → Business Units (read) for the roster. It cannot modify anything in ServiceTitan.

## Shop TV schedule feed

`/api/schedule` (`netlify/functions/schedule.mjs`) returns today's technician schedule for the
shop TV slide at od-slides.netlify.app (`?day=tomorrow` or `?date=YYYY-MM-DD` for other days).
Public, like `/api/config`, so it whitelists fields: tech name, board, photo, arrival window,
job type, business unit, status. No customer data. Cached 60 seconds in Netlify Blobs.
Needs read scopes on the ServiceTitan app it uses (ST_SETTINGS_* if set, else ST_*): JPM
Appointments, Jobs, Job Types; Dispatch Appointment Assignments, Non-Job Appointments.
