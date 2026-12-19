# <img src="admin/senec.png" width="36" align="top" alt=""> ioBroker.senec

[![NPM version](http://img.shields.io/npm/v/iobroker.senec.svg)](https://www.npmjs.com/package/iobroker.senec)
[![Downloads](https://img.shields.io/npm/dm/iobroker.senec.svg)](https://www.npmjs.com/package/iobroker.senec)
![Number of Installations (latest)](http://iobroker.live/badges/senec-installed.svg)
![Number of Installations (stable)](http://iobroker.live/badges/senec-stable.svg)
[![Known Vulnerabilities](https://snyk.io/test/github/nobl/ioBroker.senec/badge.svg)](https://snyk.io/test/github/nobl/ioBroker.senec)

[![NPM](https://nodei.co/npm/iobroker.senec.png?downloads=true)](https://nodei.co/npm/iobroker.senec/)

**Tests:** ![Test and Release](https://github.com/nobl/ioBroker.senec/workflows/Test%20and%20Release/badge.svg)

## SENEC adapter for ioBroker

[Dokumentation DE](docs/de/README.md) | [Documentation EN](docs/en/README.md)

> [!IMPORTANT]
> ### 🔎 Wanted: testers for the SENEC.Connect connector
>
> SENEC.Connect is the newest of the four connectors, and it is the one I have the least real-world data for — I cannot see what your subscription returns. **If SENEC.Connect reports anything at all for your account, please get in touch:** in the [ioBroker forum thread](https://forum.iobroker.net/topic/30620/neuer-adapter-senec-home-adapter) or via a [GitHub issue](https://github.com/nobl/ioBroker.senec/issues).
>
> Especially valuable:
> - **accounts holding more than one system** — a replaced appliance, or two systems at one address;
> - responses containing **more than `battery` and `meter`**, for instance `evse` (wallbox) or `bessNameplate`;
> - anything the adapter logs as `REPORT_TO_DEV`.
>
> The most useful thing you can send is the raw response: switch on *Log requests and responses* under the SENEC.Connect debug settings, set the log level to debug, and copy what the adapter writes out. **Please replace serial numbers and system ids with `***` before posting** — the rest is what matters.

Your SENEC system knows a great deal about itself. This adapter brings all of it into ioBroker — down to individual cell voltages and per-phase grid quality — and comes with a dashboard you do not have to build.

![Dashboard Overview](docs/en/media/dashboard-overview.png)

That screenshot is not a vis project someone assembled. It ships with the adapter, needs no extra adapters or widgets, and is running as soon as the instance is. Dark and light theme, 11 languages, usable on a phone.

### Four Ways In

The appliance answers on your own network, and SENEC runs three cloud services. The adapter speaks all four, independently.

**The local connector needs nothing but an IP address.** No account, no credentials, no request ever leaving your network — that is where this adapter started and it still works that way on its own. The cloud connectors are there when you want the measurement history and portal features that only exist online, or when your appliance has no local interface to talk to.

| Connector | Data source | Update speed | Key capabilities |
|-----------|------------|-------------|-----------------|
| **[Local](docs/en/README.md#local-connection-lalacgi)** | lala.cgi (LAN) | 10s real-time | Full BMS data, grid meter, wallbox, appliance control |
| **[SENEC App API](docs/en/README.md#senec-app-api)** | Cloud API | 6 min | Dashboard, measurements, system details |
| **[mein-senec.de](docs/en/README.md#mein-senecde)** | Web portal | 6 min | Measurements, emergency power, peak shaving, SG-Ready, sockets |
| **[SENEC.Connect](docs/en/README.md#senecconnect)** | Azure API | 5 min | Battery & meter data |

Replaced your appliance? Both systems stay on your mein-senec.de account, and the adapter finds [all of them](docs/en/README.md#additional-systems-on-the-account) — so the old one's history stays reachable next to the new one's live data.

One is enough to get started. Combining them is where it gets interesting: the local connection gives ten-second resolution and the deepest detail, while the cloud services hold years of measurement history and features that exist nowhere else — emergency power reserve, peak shaving, SG-Ready, switchable sockets. And if one source is down, or your appliance has no local interface at all, the others carry on regardless.

### Built-in Dashboard

**[Overview](docs/en/README.md#overview-tab)** — Live energy flow diagram with animated power paths, battery SOC gauge, operating mode, period totals with autarky. Event timeline showing today's warnings and errors.

**[Live power curve](docs/en/README.md#overview-tab)** — Drag through history and pinch to zoom, from a five-minute window out to thirty days, on a desktop or a tablet. If you log the power states with InfluxDB, SQL or History, the chart backfills from them and you can pan back through everything you have recorded.

![Live power curve](docs/en/media/dashboard-live-chart.png)

**[Battery](docs/en/README.md#battery-tab)** — State of health per pack, charge cycles, cell voltage heatmap (spot imbalance at a glance), temperatures.

![Cell voltage heatmap](docs/en/media/dashboard-heatmap.png)

**[Charts](docs/en/README.md#charts-tab)** — Measurement history (hourly/daily/monthly/yearly) with comparison mode, stacked view, battery level overlay, data table, PNG export.

![Measurement history](docs/en/media/dashboard-charts-year.png)

**[System](docs/en/README.md#system-tab)** — Grid quality (frequency, per-phase voltage/power/current), PV string details, wallbox info, feature flags, firmware versions.

**[Control](docs/en/README.md#control-tab)** — Force charge, appliance reboot, emergency power reserve, peak shaving, SG-Ready, switchable sockets, wallbox control. Available via Local and/or mein-senec.de.

**[Logs](docs/en/README.md#logs-tab)** — Browse device logs by date, filter by level/category, live mode, download.

**[Statistics](docs/en/README.md#statistics-tab)** — Browse the weekly 5-minute exports mein-senec.de keeps, going back years. Filter by day, switch between hourly and 5-minute resolution, chart or table, and export what you select.

### [External Energy Sources](docs/en/README.md#external-sources)

Integrate third-party PV inverters, consumers (wallbox, heat pump, etc.), and batteries from other ioBroker adapters into the SENEC dashboard. Values can be mapped directly from states or calculated via formulas (e.g. `{voltage.state} * {current.state}`). External sources appear in the energy flow diagram and live power chart — either added to SENEC totals or shown as separate nodes.

### Built to Keep Running

An adapter polling a battery every ten seconds runs unattended for years, so most of the work is in the parts you never see.

**It validates the connection to your appliance.** Local polling is HTTPS, and the certificate chain is verified against the CA you upload or one the adapter fetches from the portal for you. Where no CA can be obtained, the adapter falls back to recording the appliance's certificate fingerprint on first contact and warning you whenever it changes — continuity monitoring rather than full verification, chosen so a legitimate certificate change never leaves you disconnected. [How it works](docs/en/README.md#tls-certificate-validation)

**It backs off instead of hammering.** Cloud requests run through a queue that watches success rates, widens the gap between requests when the server rate-limits or times out, and narrows it again once things recover.

**It recovers on its own.** A failed poll does not end polling. Connectors retry with growing delays and pick up where they left off, and `info.connectionStatus` tells you at a glance which sources are currently live.

**It can rebuild what it missed.** The App API connector can reconstruct lifetime measurement history from scratch, working backwards year by year in the background. [History rebuild](docs/en/README.md#history-rebuild)

### Supported Systems

Practically every SENEC storage system works: the Home range from the early lead-acid and lithium
models through V2, V2.1 and V3, the current V4 | P4 | E4 generation, the Business models, and the
partner variants ADS Tec, OEM LG and Solarinvert.

Systems with a local web interface can use all four connectors. Those without one — the V4
generation among them — work through the SENEC App API, mein-senec.de and SENEC.Connect. Which
data points appear varies by model.

See the [full list of models](docs/SUPPORTED_SYSTEMS.md) to find your system by name.

### Requirements

- ioBroker running on Node.js 22 or newer
- For the local connector: the SENEC appliance reachable on your network, and its IP address
- For the cloud connectors: a mein-senec.de account
- For the dashboard: the ioBroker.web adapter (most installations already have it)

### Quick Start

Configure **at least one** connector on a new instance — you do not need all four, and you can add the others later.

**Local, for real-time data.** Open the *[Local Connection](docs/en/README.md#local-connection-lalacgi)* tab and enter the appliance's IP address. That is the whole setup. This connector polls every 10 seconds and provides the most detail: full battery management data, per-phase grid values, wallbox information and appliance control.

**Cloud, if the appliance has no local web interface** (the V4 generation, for example) **or you would rather not poll it directly.** Enter your mein-senec.de credentials in the *[SENEC Account](docs/en/README.md#senec-account)* tab, then enable the *[SENEC App API](docs/en/README.md#senec-app-api)* or *[mein-senec.de](docs/en/README.md#mein-senecde)* connector. Both use the same credentials, and both support accounts with [two-factor authentication](docs/en/README.md#two-factor-authentication-2fa). Data arrives every few minutes rather than in real time.

Once an instance is running, the dashboard is at `http://<your-iobroker>:8082/senec/`. Running more than one system? Create an instance per system — each dashboard follows its own instance. States appear under `senec.0` — the [state reference](docs/en/README.md#state-reference) lists them all — and can be logged with any history adapter.

Beyond that: [every setting explained](docs/en/README.md#configuration), the [complete state reference](docs/en/README.md#state-reference), [control features](docs/en/README.md#appliance-control) and [troubleshooting](docs/en/README.md#troubleshooting).

### Reporting a Problem

For questions, setups and comparing notes with other users, there is a [dedicated thread in the ioBroker forum](https://forum.iobroker.net/topic/30620/neuer-adapter-senec-home-adapter) — mainly German, and usually the quickest way to an answer. For something that looks like a bug, please open an issue on [GitHub](https://github.com/nobl/ioBroker.senec/issues). It helps to include your system model, which connectors you have enabled, the adapter and ioBroker versions, and a debug-level log covering the failure — the documentation walks through [collecting one](docs/en/README.md#collecting-a-debug-log) and [what makes a report actionable](docs/en/README.md#reporting-an-issue).

One thing worth checking first: implausible readings usually originate in the appliance rather than in the adapter, which mostly passes values through. A value that looks wrong on the dashboard will generally look just as wrong in the appliance's own web interface — and if it does not, that difference is exactly what to put in the report.

## Disclaimer
**All product and company names or logos are trademarks™ or registered® trademarks of their respective holders. Use of them does not imply any affiliation with or endorsement by them or any associated subsidiaries! This personal project is maintained in spare time and has no business goal.**

**Control features are used at your own risk.** Force charge, appliance reboot, emergency power reserve, peak shaving, SG-Ready, socket switching and wallbox control each have to be enabled deliberately and acknowledged in the settings before they appear. The adapter sends what it is asked to send; it does not arbitrate between conflicting commands arriving from different connectors, nor does it judge whether a command is sensible for your system.

**Polling too aggressively can overload the appliance.** Shortening the local polling interval or adding extra high-priority data points can make the device restart, stop responding, or fail to synchronise with the SENEC cloud. If that happens, reduce the frequency or stop the adapter. The defaults are chosen to be safe.

**No warranty, and no liability.** This adapter is a spare-time project, provided as-is under the MIT license. It talks to an expensive appliance over interfaces SENEC neither documents nor supports, and it can send commands that change how that appliance behaves. Everything you do with it is your own responsibility. The author accepts no liability for damage to your system, lost or wrong data, missed feed-in, or any other consequence of using it — and cannot tell you whether using it affects your warranty or support arrangements with SENEC or your installer. If that is not acceptable to you, please do not use this adapter.

### Deprecated / Removed states
* STATISTIC
* Display
* _calc (not relevant anymore since we lost STATISTIC)
* BAT1OBJ[2-4] 

## Donate
Maintenance of this adapter can be quite time consuming. If you wish to thank the author, please use these links:
[![WERO](https://img.shields.io/badge/WERO-8A2BE2)](https://share.weropay.eu/p/1/c/QzzqgSQcI3)
[![PayPal](https://img.shields.io/badge/Donate-PayPal-00457C?logo=paypal&logoColor=white)](https://www.paypal.me/gerbots)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/norblu)
[![GitHub Sponsor](https://img.shields.io/badge/Sponsor-GitHub-181717?logo=github&logoColor=white)](https://github.com/sponsors/nobl)

## Supporters
I am grateful to everyone who supports my work through GitHub Sponsors and in other ways. See [SUPPORTERS.md](SUPPORTERS.md) for acknowledgements.

## Changelog

<!--
  Placeholder for the next version (at the beginning of the line):
  ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**
- Fixed: **Control states use one central subscription and dispatcher. Edits made during an Apply run are kept and sent by the queued Apply. Wallbox Apply no longer runs twice, sends the fast-charge setting only when you wrote it or it differs from the last known device value, and keeps pending edits after a failed Apply. Response logging redacts token-like fields, email addresses and serial-like identifiers. ForceLoadBattery and emergency reserve inputs reject invalid values with a warning. Writes to controls whose connectors are disabled or unavailable are ignored with a warning, except ForceLoadBattery and RebootAppliance, which return silently when control_active is off.**
- Dependency Updates

### 2.16.8 (2026-12-16)
- Fixed: **The SENEC App API answered every request with 401.** SENEC moved the systems endpoint to a new host and now refuses requests whose User-Agent does not look like the SENEC app. The App API and its login therefore always send the SENEC app's User-Agent; the *User-Agent* setting no longer applies to them and still controls the local device, SENEC.Connect and the local OpenAPI. A new *App API User-Agent* field overrides the built-in value should SENEC change what it accepts again; see `docs/APP_API_USER_AGENT.md`.
- Dependency Updates

### 2.16.7 (2026-12-07)
- Dependency Updates

### 2.16.6 (2026-11-11)
- Change: **The energy totals are grouped by direction.** One column lists where the energy came from — generation, grid draw, battery discharge — and the next where it went: consumption, feed-in and battery charge. The wallbox, when it reports a figure, is indented beneath consumption rather than listed as a destination of its own, because the energy-flow diagram above draws it as a branch off the house. Grouping the figures this way is also what keeps the card readable at any width, because a column is now a whole group rather than a single figure, which is what limits how many columns there can be.
- Fixed: **The energy totals no longer run off the side of the card.** The *Autarkie* line lists the week, month, year and lifetime figures beside today's, and as one unbreakable cell it widened its column until the columns beside it were pushed out of view — on a tablet the third column was simply gone. That line now sits below the totals, spanning the card and wrapping. The totals themselves also size their columns by the width of the card rather than of the window, which the card is free to be far narrower than, and no longer let a column grow wide enough to strand a figure far from its own label.
- Fixed: On a screen narrower than about 330 pixels the dashboard card stopped shrinking and reached into the page's side margin. It now follows the width it is given.
- Fixed: The App API's daily wallbox energy was declared in watts although it is reported in watt-hours, so anything reading the unit — Admin, charts, a history adapter — labelled it as power.
- Dependency Updates

### 2.16.5 (2026-10-30)
- New: **The energy totals can look back.** Each of *Tag*, *Monat* and *Jahr* carries arrows now that step to the day, month or year beside the one shown, and the card's heading names the period on display — *Heute*, *28. Oktober 2026*, *Oktober 2026*, *2026*. The three buttons are named for the span they select rather than for the current one, which is why *Dieser Monat* and *Dieses Jahr* are now simply *Monat* and *Jahr*. How far back the arrows reach is whatever the adapter has stored, and it differs per span: every year the App API's all-time rebuild has filled in — and its month-by-month breakdown reaches exactly as far back, since the rebuild fills in both together — while mein-senec.de keeps a monthly breakdown for the current and previous year only; single days reach the current and previous month, on either source. The arrow stops where the data does, and never offers a period that has not happened yet. Where both sources hold a span, the one that actually recorded it is used, and a recycled month is read only once the month it holds is the month asked for. An installation polling the appliance alone has no history to step through and gets no arrows at all.
- New: **The *Autarkie* pill on the energy flow steps through periods.** Clicking it moves from the live figure to the day, week, month, year and lifetime one and back again, naming the period it is showing. It offers only what the installation actually has: the week figure comes from mein-senec.de alone, so an installation running only the App API steps from day straight to month, and one polling only the appliance keeps the single live figure and no longer responds to a click at all.
- Change: **Self-sufficiency is SENEC's own figure wherever SENEC reports one.** The App API gives an *Autarkie* for each day, month and year, which the dashboard had been ignoring in favour of working the number out from the period's energy totals. The stored figure is now shown, and the calculation is kept only for periods no source reports — a past day read from mein-senec.de, for instance. Beside today's figure, whichever of week, month, year and lifetime the installation has are listed. A period whose figures have only partly arrived — a measurement poll settles generation, consumption, grid and battery independently — leaves the percentage blank rather than reading a missing figure as zero.
- Fixed: **The App API's month-by-month history was a month out.** Every month's energy sat in the slot before it — so the year chart showed September's bars for October, and January was inflated because it had swallowed February as well. A month's readings run from local midnight to local midnight, but the adapter sorted them into months by UTC, which in Central Europe puts the first hour of each month into the one before it. The same mistake in the request window let an hour of New Year's Day land in the previous December. The stored history's monthly breakdown is re-read once after the update so that what is already recorded is corrected; the year's own total is left as it was, since the bug never sorted that figure into a slot at all.
- Fixed: The App API's monthly and yearly totals never appeared. The dashboard asked for them under the field names the dashboard endpoint uses, but the measurement history stores the cloud's own names and counts in kWh rather than Wh — so an installation running only the App API saw *no data* on both tabs.
- Fixed: **Days that had not happened yet carried last month's readings.** The day-by-day series read from mein-senec.de was only written for the days the portal answered with, so when a 31-day month gave way to a shorter one the leftover days kept their old values — a chart drawn from the portal showed bars for days still in the future. Every day of the month is now written on each poll, as the App API's series already was.
- Fixed: Long values in the web dashboard's *System* card no longer paint over the cell beside them — a serial number or an installer e-mail address wraps inside its own column instead. The serial number is also shown last, on a line of its own, since it is the longest value in the card.
- Fixed: the Ukrainian labels *тиждень* and *вчора* are capitalized like every other button label.

### 2.16.4 (2026-10-28)
- New: **Chart colors can be changed.** The *Live Power* chart and the *Measurement History* tab each carry a **Colors** button that opens a picker per series, plus a **Default colors** button that puts them all back. A type keeps one color across both charts, so setting PV once is enough; a comparison series has nothing to pick, because it is drawn in its own type's color. The palette is stored in the adapter, not in the browser, so a phone and a wall tablet looking at the same system agree on it — and a color changed on one page appears on any other page that is open.
- Change: Battery charge level is drawn in one color now rather than two — the live chart's state-of-charge line takes the purple the measurement history already used, and the live chart's wallbox line moves to the shade the energy flow's wallbox total uses, so the two are still told apart. Both are pickable.

### [Former Updates](CHANGELOG_OLD.md)

## License
MIT License

Copyright (c) 2020-2026 Norbert Bluemle <github@bluemle.org>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
