# market-watch

Sends a notification to Microsoft Teams when a Philips home-appliances market moves to
`https://www.home-appliances.philips`.

## Scope

Markets come from the `Countries` tab of the Countries sheet, filtered on
**Experience = `Catalog + Care`** (`config/markets.json → experienceFilter`). The sheet is
read on every run, so a market that is added or removed there is picked up automatically.
A new market also needs a legacy host in `config/markets.json → overrides`. The sheet's TLD
column is not a hostname: Japan, for example, is `www.philips.co.jp`.

NL and CZ have already migrated. They are probed as **controls**: if they stop showing up as
`migrated`, the detection is broken and Teams gets a warning.

## How "migrated" is decided

| Signal | Used for |
|---|---|
| **Legacy probe URLs** (3 `c-m-ho` category pages + 2 household `c-p` product pages per locale, from the market's own B2C sitemaps) redirect to `home-appliances.philips` | **Primary.** A locale is `migrated` when most of its probes redirect there, and `legacy` while most still serve on the old host |
| The market's sitemap on `home-appliances.philips/<cc>/sitemap.xml` has entries, and `robots.txt` does not disallow `/<cc>/` | Early warning (👀 in Teams). It is also the only signal for markets with no legacy consumer site (AM, AZ, GE, KZ, UZ), which show as `staged` |

A 200 on `home-appliances.philips/<cc>/<lang>` proves nothing: the new site is a single-page
app that returns the same shell for every path.

Statuses: `migrated`, `legacy`, `partial` (some probes redirected), `gone` (all 404),
`staged`, `no-legacy-site`. When a run can't reach a market, the market keeps its previous
status and the report flags the error. No notification goes out.

## Files

- `src/sheet.mjs`: loads and filters the Countries sheet (`node src/sheet.mjs` prints the scope)
- `src/discover.mjs`: builds `config/probes.json` from the sitemaps. Run it when markets change or probes go stale. Entries marked `"manual": true` are kept.
- `src/check.mjs`: resolves the probes and writes `state/latest.json`, `state/changes.json` and **`reports/latest.md` (the inventory)**
- `src/notify.mjs`: posts the changes as an Adaptive Card to `TEAMS_WEBHOOK_URL`. Without that variable it does a dry run.
- `.github/workflows/watch.yml`: runs daily at 06:00 UTC and on manual dispatch. It commits `state/` only when something changed, so the git history records when each market flipped.

No npm dependencies. Requires Node 20 or later.

## Setup

1. In Teams, open the channel and choose **Workflows**, then **Post to a channel when a webhook request is received**. Copy the URL.
2. In GitHub, add a repo secret `TEAMS_WEBHOOK_URL` with that URL.
3. Go to Actions → market-watch → Run workflow and tick *test_notification*. A test card should appear in the channel.

## Local use

    node src/discover.mjs          # (re)build probes
    node src/check.mjs             # check + write report
    node src/notify.mjs            # dry run unless TEAMS_WEBHOOK_URL is set
