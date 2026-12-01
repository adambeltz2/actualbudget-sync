# Actual Budget Auto-Sync

![Last Commit](https://img.shields.io/github/last-commit/adambeltz2/actualbudget-sync)
![Docker Pulls](https://img.shields.io/docker/pulls/adambeltz/actualbudget-sync)
![License](https://img.shields.io/github/license/adambeltz2/actualbudget-sync)
[![Buy Me a Coffee](https://img.shields.io/badge/☕-Buy%20Me%20a%20Coffee-FFDD00)](https://www.buymeacoffee.com/adambeltz)

A standalone, Dockerized automation tool that automatically syncs bank accounts in Actual Budget and emails you a summary of new transactions.

This service is designed to run independently of your main Actual Budget server. It wakes up on a defined schedule (e.g., 6 AM and Noon daily), triggers the sync, and uses a "Snapshot Comparison" logic to identify exactly what changed.

**Available on both [GitHub Container Registry](https://github.com/adambeltz2/actualbudget-sync/pkgs/container/actualbudget-sync) and [Docker Hub](https://hub.docker.com/r/adambeltz/actualbudget-sync)** — pick whichever registry you prefer, the image is identical.

> **Validated against Actual Budget server [v26.12.0](https://actualbudget.org/blog/release-26.12.0/)** (via `@actual-app/api@26.12.0`). This app talks to your self-hosted Actual Budget server over its sync API, so it's generally tolerant of the server running a newer or slightly older version — but this is the version it's actively tested against.

## Screenshots

**A quick tour** — Dashboard, Budget Review, Conscious Spending Plan, and Trends:

![App tour](https://raw.githubusercontent.com/adambeltz2/actualbudget-sync/main/docs/screenshots/app-tour.gif)

**Dashboard** — Income vs Spend, account balances, spend by category, balance trend, budget vs actual, and financial projections, all from your own synced data.

![Dashboard screenshot](https://raw.githubusercontent.com/adambeltz2/actualbudget-sync/main/docs/screenshots/dashboard.png)

**Email report** — a sync summary with a Cash vs Investments balance breakdown, a compact Income vs Spend chart for the last 3 months plus a tiny 12-month strip (one bar per month, a running-total dot above/below the zero line, and that month's net/rolling-total figures underneath), new transactions, uncategorized transactions, a Total Liability line, and a Spend vs Budget breakdown folded under each category group, delivered straight to your inbox. The subject line is always generic ("Actual Budget Sync: N New Transactions" or "Actual Budget Sync: Summary") so an inbox preview or lock-screen notification never reveals a connection issue before the email is opened.

![Email report screenshot](https://raw.githubusercontent.com/adambeltz2/actualbudget-sync/main/docs/screenshots/email-report.png)

*(Screenshots use sample data, not real account information.)*

## Features
* **Automated Syncing:** Triggers `runBankSync()` on a schedule you pick visually — specific days of the week (e.g. Mon/Wed/Fri) and one or more times each — or via raw cron syntax directly if you need something the picker can't express.
* **Snapshot Comparison:** Fetches current transactions before the sync, waits for the SimpleFIN/bank data to update, and fetches transactions again to find new items.
* **Email Reporting:** Emails a report of the new items via Nodemailer.
* **Log Rotation:** Automatically logs actions and rotates log files daily so you can track performance.
* **Web Dashboard:** Configure everything (no `.env` file editing required) and watch live logs from a browser.
* **Remote-Server Friendly:** Easily connects to self-hosted or remote instances of Actual Budget (like Pikapod) securely over the internet.

## Prerequisites
* Docker and Docker Compose (Docker Desktop includes both)
* An active [Actual Budget](https://actualbudget.org/) instance
* Your Actual Budget **Sync ID** (found in *Settings > Show advanced settings > Sync ID*)
* An App Password or SMTP credentials for your email provider (e.g., Gmail App Password), if you want email reports

## Quick Start (Docker Compose)

You don't need to clone this repo — the image is prebuilt and published to both GHCR and Docker Hub. You just need a `docker-compose.yaml`.

1. **Create a project folder and grab the compose file:**
```bash
   mkdir actualbudget-sync && cd actualbudget-sync
   curl -O https://raw.githubusercontent.com/adambeltz2/actualbudget-sync/main/docker-compose.yaml
```

2. **Start it:**
```bash
   docker compose up -d
```
   This pulls `ghcr.io/adambeltz2/actualbudget-sync:latest` and creates `./data` and `./logs` folders next to your compose file for persistent storage.

   **Prefer Docker Hub instead?** Open `docker-compose.yaml` and change the `image:` line to:
```yaml
   image: adambeltz/actualbudget-sync:latest
```
   Everything else works identically — same tags, same behavior, same volumes.

   Every push to `main` also publishes a version-specific tag (e.g. `:1.0.19`) alongside `:latest`, on both registries, with a matching `git tag` in this repo — so you can pin a specific version in `docker-compose.yaml` instead of always tracking `:latest`, and roll back by changing the tag if a release causes problems.

3. **Open the dashboard:** [http://localhost:3000](http://localhost:3000)

   You'll land on a login screen first. Since no dashboard password exists yet, whatever you enter there becomes the password — pick something you'll remember. Every visit after that requires it, and sessions last 7 days.

   Once logged in, head to **Settings** (top nav) and fill in:
   * **Actual Budget URL** — your server's address (e.g., `https://your-pikapod.pikapod.net`)
   * **Password** — your Actual Budget password
   * **Sync ID** — from *Settings > Show advanced settings > Sync ID*
   * **Sync Schedule** — which days and times to run (defaults to every day at 6 AM & noon); check only the days you want (e.g. Mon/Wed/Fri) and add/remove times freely
   * **Email settings** (optional) — SMTP host/port, sender, app password, and recipient, if you want email reports

   Settings are saved to `./data/config.json` on your host, so they persist across container restarts/updates.

## Using Docker Desktop

Docker Desktop's built-in **Images → Pull** feature only searches Docker Hub, so it can't pull directly from GHCR through the GUI — but it *can* pull straight from Docker Hub that way if you'd rather skip the terminal entirely for that step. Either way, once the container exists, everything else is GUI-driven:

1. **Via GHCR:** run the Quick Start steps above once, from a terminal (Docker Desktop's own **Terminal** panel works fine too).
   **Via Docker Hub:** search `adambeltz/actualbudget-sync` in Docker Desktop's **Images → Pull** search bar, or run the Quick Start with the Docker Hub image line swapped in.
2. Once running, the container appears under Docker Desktop's **Containers** tab as `actualbudget-sync`. From there you can start/stop/restart it, view live logs, and jump straight to the dashboard at `localhost:3000` — all without touching the CLI again.
3. To update later: `docker compose pull && docker compose up -d` (or trigger the pull/restart from the Containers tab's **Recreate** option).

## Updating

```bash
docker compose pull
docker compose up -d
```

## Data & Logs

| Path (on host) | Purpose |
|---|---|
| `./data/config.json` | Your saved configuration (URL, Sync ID, schedule, email settings) |
| `./data/` | Actual Budget's local synced data cache |
| `./logs/` | Daily rotated sync logs (kept for 14 days) |

## Notes
* `TIMEZONE` (env var in `docker-compose.yaml`) controls the sync schedule's timezone — defaults to `America/New_York`.
* The Sync Schedule picker (Settings) lets you check specific days and add/remove times freely — each time runs on every day you've checked. Reopening it re-parses your saved schedule back into the picker automatically; if it doesn't fit that shape (e.g. every other day, or a day-of-month restriction), it opens in **Advanced** mode showing the raw cron line(s) instead, one per line, so nothing you'd already set up by hand gets lost.
* `CONFIG_ENCRYPTION_KEY` (optional env var in `docker-compose.yaml`) encrypts your Actual Budget and SMTP passwords at rest in `data/config.json`. Without it, those two fields are stored in plaintext (as they always have been). If you set it, keep the value somewhere safe — changing or losing it makes previously saved secrets unreadable and you'll need to re-enter them.
* The container listens on port `3000`; change the left side of the `ports` mapping in `docker-compose.yaml` if that's taken on your host.
* Both registries are updated together on every push to `main`, so tags stay in sync — no need to worry about one being stale relative to the other.
* The version shown in the dashboard footer bumps its patch number automatically on every release (CI commits the bump back to `main` before building the image) — no need to remember to update it by hand.
* If the local sync cache under `./data` ever goes stale or corrupted relative to the server (rare — shows up in logs as `invalid fileId`, a JSON parse error, or similar), the app clears its own cache and retries automatically on the next sync or dashboard load. Your `config.json` in the same folder is never touched by this.
* If one or more linked bank accounts fail to sync, every affected account (not just one) shows up in both the sync email's "Account Status" section (at the bottom of the email) and a dashboard "⚠ Account Sync Issues" banner, which persists across page reloads until the next successful sync.
* The email's "Uncategorized Transactions" section (right below New Transactions) counts and lists every uncategorized transaction across your whole budget — matching the count Actual's own UI shows — not just whatever came in during that sync, so they're easy to spot and fix before they skew Spend by Category or Spend vs Budget. Transfers, the automatic starting-balance entry, and off-budget accounts are excluded, since none of those are meant to carry a category.

## Data Explorer & Dashboard

Configuration and analytics live on separate pages. **Settings** (`/settings.html`) is where you connect Actual Budget, set up email/webhook notifications, classify accounts, manage access, and back up/restore your config — usually visited once during setup and rarely after. The **Dashboard** (`/`) is the analytics view: Income vs Spend for the current month and year-to-date, a Spend-by-Category donut, a Balance Trend sparkline, a Spend vs Budget breakdown per category, Financial Health Check, and Financial Insights, once Actual Budget is configured. Toggle which widgets appear under **⚙ Customize** on the dashboard itself — changes there save immediately, no need to visit Settings. Related widgets are grouped under collapsible **Spending**, **Health & Goals**, and **Projections** sections — collapse what you don't check daily to cut down on scrolling; each section remembers its state.

Set an optional **Dashboard URL** in Settings' Email Notifications section to add a "View Full Report" button to sync emails, linking back to the dashboard.

By default, the automatic sync that runs when the container restarts only emails if something actually changed (new transactions or a bank sync issue) — same as any other sync. Check **"Always send an email after the automatic sync on container restart"** in Email Notifications if you'd rather get a confirmation email every time the container comes back up, whether or not anything new was found.

Use **Test Connection** in Settings' Actual Budget Configuration card to verify your Server URL/Sync ID before saving — it reports back immediately instead of requiring a save-and-sync-then-check-logs cycle.

**Backup & Restore** in Settings lets you download your full configuration as JSON and restore it later (e.g. after moving to a new host). The backup file contains your Actual Budget and SMTP credentials in plain text regardless of `CONFIG_ENCRYPTION_KEY` — it's meant to be stored securely by you, not left lying around.

The **Data Explorer** (linked from the dashboard) lists account balances and lets you filter transactions by account, category, date range, and payee, with pagination and a CSV export of the current filter. Account and category are multi-select — pick as many of each as you want (e.g. two credit cards, or three spending categories at once) and leave either one empty to mean "all." A **Quick Range** dropdown (Last 3/6 Months, Current Year, Prior Year) fills in the From/To dates for you — editing either date by hand switches it back to a custom range. The category filter is grouped by Actual's own category groups (e.g. "Bills," "Fun Money") instead of one flat alphabetical list.

The dashboard's period picker (top right, defaults to **This Month**) also offers **Last 3/6 Months**, **Current Year**, and **Prior Year** alongside This/Last Month — every widget it drives (Income vs Spend, Spend by Category, Balance Trend, Spend vs Budget) updates to cover the selected range.

**Spend vs Budget** folds categories under their parent category group with a group total (e.g. "Food & Dining" showing "Groceries" and "Restaurants & Out to Eat" nested beneath it, same as the sync email), and is rollover-aware: a category with a small monthly budget that's been accumulating for a planned purchase (a home renovation, an annual premium) won't read as wildly over budget the month you actually spend it, as long as the accumulated balance covers it — matching what Actual's own Balance column shows, rather than comparing spend against just that one month's budgeted figure.

Click any **Income**, **Spend**, **Income YTD**, or **Spend YTD** figure to see exactly which transactions make it up, with an Export CSV button — the same on-budget, categorized transactions the budget engine itself uses (transfers and off-budget accounts are excluded), so you can verify the number independently instead of just trusting it.

## Read-Only Access

Use **Access & Sharing** in Settings to set a separate viewer password for a second person (e.g. a spouse) who should be able to see the dashboard and Data Explorer without being able to change settings, trigger a sync, or export/import a backup. Logging in with the viewer password shows a "Read-only access" badge and hides everything else. Clearing the viewer password immediately signs out any active viewer sessions.

## Account Classification

Actual Budget doesn't distinguish checking/savings/investment/liability accounts — it only knows names and balances. **Account Classification** in Settings (right after the Actual Budget connection settings, since it's usually a one-time setup) lets you tag each account as **Emergency Fund**, **Investment**, **Liability**, or leave it unclassified — an account can only be one of these at a time. These tags drive the Financial Health Check widget, its Net Worth Breakdown, the Financial Insights projection, and the sync email's "Liability Accounts" section (with its Total Liability line) and Cash vs Investments balance breakdown. Until you classify anything, Liability falls back to "any account with a negative balance," and the email's Total Balance shows no Cash/Investments split, so the app still works sensibly out of the box.

A second, independent tag on the same list sets each account's **tax treatment** — **Traditional**, **Roth**, or leave it "Taxable / unset" — for the Financial Independence / Retirement Modeling / Monte Carlo tax math described below. This is a separate axis from Emergency Fund/Investment/Liability above (an account can be both, e.g. "Investment" and "Traditional"), and does nothing until you've read that section.

## Conscious Spending Plan

The **🧭 Conscious Spending Plan** page implements the four-bucket framework from Ramit Sethi's *I Will Teach You to Be Rich*: **Fixed Costs** (target 50-60% of take-home pay), **Investments** (10%+, no ceiling), **Savings** (5-10%), and **Guilt-Free Spending** (20-35%). Each bucket shows its share of take-home pay against its target range, a status (On Target / Under / Over / Above / Below), and the categories behind it. A **Year View** tab shows 12-month trend charts per bucket plus a month-by-month table, so one unusual month doesn't skew the read.

Set it up once in **Settings → Conscious Spending Plan**: classify each budget category into one of the four buckets (grouped under its budget group — unclassified categories still show up on the page, called out separately so nothing silently drops out of the total). Take-home pay defaults to each month's actual income automatically; override it in Settings if your real take-home pay differs from what Actual tracks as income (e.g. pre-tax deductions never hit a tracked account).

If you contribute to a 401(k) or other employer plan through payroll, that money leaves your paycheck before it ever reaches a tracked account, so Actual has no transaction to count it from — enter your monthly contribution in the **401(k) Contribution** field on the Conscious Spending Plan page itself (not Settings, since it only affects this page) and it's added to both take-home pay and the Investments bucket automatically. It applies the same flat amount to every month, including Year View, so it won't account for contributions stopping once you hit the yearly IRS limit.

## Budget Review

The **📋 Budget Review** page is the monthly check-in: are you consistently spending more than you earn, does every dollar have a budgeted job, and which categories actually need their numbers adjusted. Three sections, in the order you'd use them:

- **Are We On Track?** — a plain-language banner, not a number to interpret yourself: "You spent more than you earned in 3 of the last 6 months," including the current unbroken streak if there is one.
- **Every Dollar's Job** — a zero-based-budgeting check distinct from over/under-budget: categories with real spend this month but *no budget assigned at all*.
- **Budget Grid** and **Monthly Trends** (two tabs): the Grid shows each category's trailing 12-month average spend, the same window a year ago, the year-over-year change, the current budget, the Gap between average spend and budget, and an editable **Planned** figure you can try out — the top summary bar stays pinned while you scroll and edit, so the effect of a change is visible immediately. A category whose spend swings wildly month to month (an annual premium, a planned renovation — a sinking fund, funded a little every month but spent in one or two) gets a **LUMPY** badge instead of being ranked next to genuine chronic overspending, since a flat average misreads it as "over budget" the month the lump payment lands. Monthly Trends charts every category's spend this calendar year vs. last, side by side, all at once — the shape across months reveals seasonality and real shifts a single averaged number hides.

Planned figures are saved for your own reference (**Save Plan**) — nothing on this page is ever written back to Actual Budget's own category budgets; you'd still enter a new number into Actual yourself once you've decided on it.

## Budget Templates

The **🧩 Budget Templates** page is a builder for Actual's [Goal Templates](https://actualbudget.org/docs/experimental/goal-templates) directives (`#template`/`#goal`), which normally have to be hand-written into a category's note. Pick a category, choose a directive type (Simple, Periodic, By Date, Spend, Percentage, Schedule, Average, Copy, Remainder, or Goal), fill in a few plain fields, and the page compiles the exact syntax Actual's own parser expects — shown live in a preview box before you save.

> ⚠ **Goal Templates is an experimental feature of Actual Budget itself**, per Actual's own documentation linked above — its syntax and behavior can change between Actual versions without notice. This page writes directly to your category notes; **neither this app nor its author is responsible for any data loss** that results from using it. **Back up your Actual Budget file before using this page** (Actual's own Settings → Export, or your usual `./data` backup).

Every category shows its current rule (if any), its real trailing 12-month average spend, an estimate of what that rule computes to from your own synced data, this month's actual budgeted amount, and a status (**Applied**, **Needs Apply**, or **No Template**) — Avg Spend sitting next to Computed and Budgeted is what tells you whether a template is still calibrated to how you actually spend or needs tweaking. For Simple, Average, Copy, Percentage, and By Date templates that estimate is this app's own math, computed locally from your synced data. Schedule, Periodic, Spend, and Remainder templates depend on data this app doesn't have access to directly (scheduled-transaction amounts, carryover already saved toward a target) — for those, **on Actual Budget server 26.12.0 or newer**, the Computed figure (tagged `ACTUAL`) instead comes straight from Actual's own template engine over the sync API. On an older server those four types still show **Needs Apply** with no number, same as before. **Saving only replaces that category's `#template`/`#goal` line** — any other text already in the note is read back on load and kept in place.

A row showing **Needs Apply** gets an **Apply** button (admin access only) that triggers Actual's own "Apply Template" action directly — the same action as clicking "Apply Template" inside Actual itself, requiring confirmation first since it writes a budgeted amount straight into your real budget for the current month. This also requires Actual Budget server 26.12.0 or newer; on an older server, apply the template from Actual's own app instead.

One real-world surprise worth knowing before you apply a template (from this page or inside Actual itself): if that month's available "To Budget" funds can't cover every template's full requested amount — including carrying forward the previous month's overspending — Actual's own apply engine scales every template down proportionally rather than fully funding some and skipping others. A flat `#template 600` can land budgeted well under 600 some months purely because of that month's available funds, with no error and nothing wrong with the template itself. This is Actual's own behavior, not something this app computes or controls — the "computed" estimate shown on this page assumes the template's own math in isolation and doesn't predict this proportional clamp.

Unlike every other page in this app, Budget Templates always pulls a fresh copy of your budget from Actual before loading or saving, rather than reusing whatever this app's background process last cached. Every other page only refreshes on the next scheduled/manual bank sync, which is fine for data that only changes through this app — but Actual's own UI is an equally normal place to edit a category's `#template`/`#goal` note directly, so this page would otherwise show "No Template" for something you just added in Actual, until the next sync happened to run.

## Monthly Budget Summary

A second, optional email alongside the daily sync report — **Monthly Budget Summary** (Settings) sends a budget-to-date progress check once a month instead of a per-sync change log: how far through the month you are, which categories are running ahead of pace (ranked by dollar impact, not just percentage — a big budget slightly over pace can matter more than a tiny one badly over), net savings so far vs. your typical pace at this point in the month, and the same per-category budget bars as the daily report, each with a tick mark for how far the month has elapsed. It never fetches new transactions or triggers a sync — purely a read of whatever's already synced. Pick a day of the month (capped at 28, so it lands every month) and an hour; it reuses the same SMTP settings and recipients as the daily email above. "Send Test Email" sends one immediately regardless of whether email or the schedule is currently enabled, same as the webhook test button.

A note on the per-category pace tags: they compare how much of a category's budget is used against how far the month has elapsed — accurate for spending that's naturally spread across the month (groceries, dining out), but a bill paid in full on day one (rent, a subscription) will always read as "running ahead of pace" even though that's completely expected. Treat the tags as a prompt to look, not a verdict.

**Weekly Budget Summary** is the same email — same Categories to Watch, same budget bars, same pace-tag caveat above — just on its own weekly schedule (pick a day of the week and an hour) instead of once a month. It's not a separate weekly budget concept; there's still only one monthly budget, this just checks in on it more often. It's an independent toggle from Monthly Budget Summary above, in its own Settings card — turn on either, both, or neither. It also has its own optional **Send To** list, separate from the "Send Reports To" address used by the daily sync and Monthly Summary — useful if the weekly check-in should go to a wider or narrower audience. Leave it blank to reuse the same recipients as everything else.

## Webhook Notifications

**Webhook Notifications** in Settings sends the same sync summary as the email report to a Discord or Slack channel via an incoming webhook, instead of (or alongside) email. Use "Send Test Message" to confirm the URL works before relying on it. Like your Actual Budget and SMTP passwords, the webhook URL is encrypted at rest when `CONFIG_ENCRYPTION_KEY` is set.

## Financial Insights

The **Financial Insights** dashboard widget looks for meaningful spending trends (e.g. "Groceries spending has increased 35% over the last 6 months") by comparing the first half of your recent spend history against the second half per category — each with its own small trend sparkline — ranked and capped to the 6 with the largest dollar impact, so a household with one large one-time expense doesn't flood the list with every category that happened to taper off afterward. It also projects your balance forward 1/5/10 years two ways: a straight-line continuation of your recent average monthly savings pace (shown with a shaded "typical range" band based on how volatile your balance has historically been, the way Wealthfront and Personal Capital show a range rather than a single overconfident number), and compound growth at a return rate you choose (0%/4%/7%/10%) from your dropdown. A projection chart plots your real balance history alongside both projected paths. Adjust how much history feeds the trend/projection with the **Lookback** dropdown (Last 3/6 Months, Current Year, Prior Year) — both selections save immediately. These are simple math projections from your own historical data, not financial advice — treat them as a starting point for a conversation with an actual advisor, not a guarantee. The return rate is nominal, not inflation-adjusted: a projected balance 10+ years out is shown in today's dollars and will buy less by the time you get there.

If you've tagged accounts as **Investment** under Account Classification, the "invested at assumed return" projection only compounds that tagged balance at your chosen rate — your remaining (liquid) balance keeps growing at its own recent, uncompounded pace instead of assuming cash in checking also earns a market return. Without any accounts tagged, it falls back to compounding your whole balance, same as before.

## Financial Health Check

The **Financial Health Check** widget scores three fundamentals — an emergency fund (months of coverage vs. your target), a savings rate (% of income saved vs. your target), and debt load (total debt expressed as months of income, since Actual only tracks balances, not monthly payments) — into a single 0-100 score with plain-language, rule-based recommendations (never LLM-generated) for anything below target. Emergency fund and savings rate are based on your average monthly income/spend over a rolling trailing 12 months (capped to however much real budget history you have, for a newer install) — the same convention Budget Review and Financial Insights use elsewhere in the app, chosen so one lumpy month (an annual premium, a bonus) doesn't swing the numbers the way a shorter average would.

Which accounts count as liquid savings, investments, or liabilities is set once under **Account Classification** (above). Adjust your emergency-fund and savings-rate targets directly on the widget; the score refetches immediately. The widget's **Net Worth Breakdown** shows your liquid, investment, and debt balances as a proportional bar based on those tags.

A small **Score Trend** sparkline next to the score shows how it's moved over the last several months (reconstructed from your existing transaction history — no separate tracking needed) with a "▲/▼ vs N months ago" delta, so you can tell if you're actually improving rather than just seeing a single snapshot.

When your savings rate is below target, the recommendation names your single largest expense over the same period and states whether it was funded from savings set aside in prior months (a planned purchase, not new overspending) or genuinely went over its budgeted amount — using the same rollover-aware logic as Spend vs Budget, so a big one-time expense you'd already saved for doesn't read the same as one that blew through its budget.

Small "i" icons next to calculated figures throughout Financial Health Check and Financial Insights show exactly how each one is computed on hover or keyboard focus — no need to scroll to a footnote to understand what a number means.

## Financial Independence (FIRE)

The **Financial Independence** widget shows a gauge for what % of your "FIRE number" your net worth has reached, and how many years at your current savings pace (compounding at the same return rate as Financial Insights) it'll take to get the rest of the way. Actual can't tell us your personal FIRE target, so set an **Annual Expenses** override directly on the widget — leave it blank and it auto-calculates from your trailing 12-month average spend — and pick a withdrawal rate (3–4.5%, the standard "4% rule" is the default 25x multiple). Both save immediately, no need to visit Settings. Like the other projections in this app, the FIRE Number and years-to-reach-it are nominal, not inflation-adjusted — your Annual Expenses figure is held constant in today's dollars rather than growing with the cost of living between now and then.

An optional **% tax on withdrawals** field next to the withdrawal rate grosses up the portfolio-funded share of your expenses by a single flat effective rate (0% by default, i.e. untaxed, unchanged from before this existed) — applied the same way everywhere this app projects a FIRE Number: the Dashboard widget, Retirement Modeling, and Monte Carlo all share this one setting.

For a materially more accurate number, tag individual accounts **Traditional** or **Roth** under Account Classification in Settings (independent of the existing Emergency Fund/Investment/Liability tags — an account can be both). Once any account is tagged, the flat rate above stops applying to that account's share of your balance: the **Traditional** share is taxed through real 2026 federal marginal brackets (plus a **filing status** picker — Single or Married Filing Jointly — next to the tax-rate field) and is subject to **Required Minimum Distributions** starting at the SECURE 2.0 age (73, or 75 if you were born 1960 or later) in Monte Carlo's year-by-year simulation; the **Roth** share is untaxed; anything left untagged keeps the flat-rate treatment above, so tagging nothing is identical to before this existed. The split is based on today's tagged balances, not a projection of how that mix will shift by retirement.

**What this does not model**, on purpose: state income tax, the Net Investment Income Tax or AMT, Social Security's own partial taxability (treated as untaxed income here — a conservative simplification, since SS is often only partially taxable anyway), capital gains or cost-basis tracking on a taxable brokerage (Actual Budget has no per-lot cost-basis data to model this from), and — for the Retirement Modeling page's closed-form FIRE Number specifically — a full year-by-year drawdown sequence; it's a steady-state approximation (the same "simple math from your data" ethos as the rest of this app), not a full plan. Monte Carlo's simulation, described below, does model the full RMD-forced withdrawal sequence year by year.

Optionally factor **Social Security** into the FIRE Number under Settings: enter your birthdate and, from your SSA statement (ssa.gov/myaccount), whichever of the three claiming ages (62, Full Retirement Age, 70) you have monthly benefit estimates for, then pick which one to actually plan around. The FIRE Number is reduced by that benefit once you'd reach the chosen age — but not before it, since Social Security hasn't started yet and every expense until then still has to come from savings alone (a "bridge"). Leave it all blank to ignore Social Security entirely, exactly as before.

With a birthdate on file, both the Dashboard widget and the Retirement Modeling page also show the age you'd actually be when FI is reached ("You'd be age 47 yr 3 mo"), not just how many years away it is — the same birthdate already used for the Social Security bridge above.

Financial Health Check and Financial Independence both show a brief "rule of thumb" line next to each target (e.g. "3–6 months of essential expenses," "15–20% of income") — standard personal-finance benchmarks, not the app's own opinion, so the numbers are easier to judge without outside context.

## Retirement Modeling

**🎯 Retirement Modeling** (its own page, linked from every nav) is where the FIRE widget's numbers turn into a plan: pick a **Target Retirement Age** and it solves backward for the monthly savings pace that actually gets you there by then, compares it to what you're really saving today, and shows you the gap. Adjust the **Monthly Contribution** field to try your own number, or click **Use Required Amount** to jump straight to what's needed — a year-by-year chart (contributions vs. interest) and a side-by-side comparison table (your current pace vs. the scenario you're modeling) show exactly what changes. This page is additive: it doesn't touch the Dashboard's FIRE Number or its own saved settings.

The "actual current pace" figure the page measures only sees money that passes through a tracked, on-budget account as a categorized transaction — it has no way to see a 401(k)/HSA/ESPP contribution deducted straight from your paycheck, or a transfer that goes directly to an off-budget or untracked account, the same blind spot the Conscious Spending Plan's own 401(k) field exists to work around. If that applies to you, that pace is a floor, not your real savings rate — enter your actual total into **Monthly Contribution** yourself rather than relying on the auto-computed figure.

A separate **Pace Check** card sidesteps that whole problem: instead of relying on any contribution figure, it compares how much your net worth actually grew over the trailing 12 months against how much it needed to grow to stay on the required-contribution trajectory. Net worth already nets out contributions and market returns together — whatever grew the balance, grew the balance — so this reads accurately even when "actual pace" above is understated. Needs at least a year of tracked balance history to show anything.

An optional **Stop Contributing At Age** field (or the **Stop Contributing Now** shortcut, which fills in your current age) models what happens if the modeled contribution pace above stops partway instead of continuing all the way to the target age — the balance still keeps growing on whatever's already saved, it just stops receiving new contributions past that point. Leave it blank to keep contributing the whole way, unchanged from before this existed. The required-contribution figure itself always still answers "what constant pace gets me there" — this is a separate what-if layered on top, for "does my modeled pace, stopped early, still get me there."

An **On-Track Path** table breaks the single required-contribution figure into a year-by-year schedule: working backward from the FIRE Number at your target age (same math as the single figure, just computed at every age along the way instead of only at the end), it shows the balance you needed to have at each age given your modeled contribution pace, next to your actual projected balance and the gap between them — so "how far ahead or behind am I" can be checked at any point, not just compared once at the very end. A header line gives that same comparison for today specifically.

## Monte Carlo Retirement Analysis

**🎲 Monte Carlo** (linked from every nav) runs a real per-path simulation against your synced net worth, age, and Social Security claim — thousands of randomly-generated market years, not one averaged-out projection — to answer "how likely is this to actually work," not just "where does the average path end up." Pick a **Retirement Age** (the five choices line up with Social Security's own milestone dates: 55/60/63/65/70, deliberately skipping 62 since that's SSA's earliest claiming age, not a typical stop-work age), an **Inflation** assumption, and whether to include **Social Security** — benefits start at your real claiming age from Settings, not the day you retire, so retiring well before that age shows up as a visible "bridge" gap on the chart, same bridge concept as the FIRE Number above. **Advanced Assumptions** add annual contributions — split across **401(k)/employer plan**, **IRA**, and **taxable/other**, since each tax-advantaged account has its own IRS limit; going over the limit for your age (including the 50+ catch-up and the 60-63 "super" catch-up SECURE 2.0 added) shows an inline warning rather than blocking you, since the simulation itself still pools all three into one combined savings flow — an investment mix (changes both expected return and how wide the outcome range gets), a spending "smile" (more in the early active retirement years, less later, instead of a flat inflation-adjusted amount forever), a pension or other guaranteed income, a one-time expense (a major repair or medical event), planning for a survivor (a longer simulated horizon, since the money has to outlast two lifespans, not one), and an optional **Stop Contributing At Age** (same idea as Retirement Modeling's own version above — contributions stop at that age instead of continuing to retirement, growth continues on what's already saved).

The retirement-year spend need is your real tracked annual expenses (the same figure the FIRE Number uses, inflated forward to retirement and beyond) rather than an arbitrary share of whatever balance the simulation happens to reach — so success/failure is measured against what you actually spend. The **Probability of Success by Withdrawal Rate** grid is a deliberately separate, alternate framing: each cell re-runs the simulation using a classic safe-withdrawal-rate share of the balance at retirement instead, for comparing against that more familiar rule of thumb. The optional tax rate from the Financial Independence widget above applies here too, grossing up the portfolio-funded share of each year's withdrawal.

If you've tagged Traditional/Roth accounts in Settings (see Financial Independence above), Monte Carlo tracks all three buckets (Traditional/Roth/everything else) separately and simulates the real withdrawal order year by year: taxable/untagged accounts spend first, then Traditional (through real federal tax brackets), then Roth for whatever's still short — with a forced **Required Minimum Distribution** out of the Traditional bucket every year once your simulated age reaches the RMD age, regardless of whether that year's spending need would otherwise call for it (exactly like the real IRS rule: the money has to come out and get taxed, spent or not). New contributions during the working years split across the three buckets in today's tagged proportions.

The page shows Probability of Success, how long your money lasts in a bottom-10%-of-outcomes market, your median ending balance, and a safe withdrawal amount — plus the same simulation replayed at four withdrawal rates and a sequence-of-returns stress test (what happens if the first 5 years of retirement land in the worst quarter of markets). A Compare Scenarios table runs every milestone age with and without Social Security side by side. **Export Report** downloads either a `.zip` (your exact assumptions plus the full year-by-year percentile data, as JSON/CSV) or a one-page PDF summary, both generated server-side from the same numbers shown on the page.

## Trends

**📈 Trends** (linked from the Dashboard, Data Explorer, and Settings nav) is for proactive awareness rather than a single month's snapshot: a monthly **Net Savings** bar chart (green for months you saved, red for months you spent more than you earned) over the last 12 or 24 months, so an overspend spike — a home renovation, a big one-time purchase — is visible at a glance instead of buried in a single number. Below it, a **Year to Date vs. Last Year** comparison (income, spend, net saved) covers the same January-1-through-today window in both years, so it's apples-to-apples rather than a full year vs. a partial one.

Two ranked tables show **which categories are costing more or less**: Month over Month (this month vs. last) and Year over Year (this year so far vs. the same months last year) — both capped to the categories that moved the most in actual dollars, not every category that changed at all, so a handful of one-off small changes don't bury the ones that matter. Each category shows its Actual category group (e.g. "Bills," "Fun Money") as a small subtitle, same as the Spend by Category legend and the Data Explorer's category filter.

## Net Worth

**💰 Net Worth** (linked from the Dashboard, Data Explorer, Trends, and Settings nav) is the long-horizon counterpart to Trends and Financial Health: a month-over-month chart of every account combined — checking, savings, investments, and liabilities together — over the last 12 or 24 months, reconstructed from your existing transaction history the same way Financial Health's Score Trend is (no separate tracking needed). Below the chart, three stats summarize the latest month: **Net Worth**, **Assets**, and **Liabilities**, plus the change in net worth over the selected lookback window. Which accounts count as liabilities is the same **Account Classification** tags used throughout the app — explicit tags when set, or any account currently in the red as a fallback.

## Wrapped

**🎉 Wrapped** (linked from the dashboard) is a Spotify-Wrapped-style year-in-review: a full-screen slide carousel — arrow keys, click the screen edges, or the dot indicators to navigate — covering your income vs. expenses, top spending categories and payees, transaction activity stats, and a GitHub-style calendar heatmap of transaction frequency for the year. Pick which year to view from the dropdown in the top right (defaults to the current year). It's built directly against your live synced data, so there's no export-and-upload step.
