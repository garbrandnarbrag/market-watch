// Posts state/changes.json to a Microsoft Teams channel as an Adaptive Card.
// Works with a Teams "Workflows" (Power Automate) webhook ("Post to a channel
// when a webhook request is received") and with legacy Incoming Webhooks.
//
//   TEAMS_WEBHOOK_URL=… node src/notify.mjs      # send
//   node src/notify.mjs                          # no URL: print the card (dry run)
//   node src/notify.mjs --test                   # send a test card
import { readFile } from 'node:fs/promises';
import { ROOT } from './sheet.mjs';

const WEBHOOK = process.env.TEAMS_WEBHOOK_URL;
const repoUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY
  ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}` : null;
const REPORT_URL = process.env.REPORT_URL || (repoUrl ? `${repoUrl}/blob/HEAD/reports/latest.md` : null);
const RUN_URL = repoUrl && process.env.GITHUB_RUN_ID ? `${repoUrl}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;

const isTest = process.argv.includes('--test');
const { changes, baseline, generatedAt } = isTest
  ? { generatedAt: new Date().toISOString(), baseline: false, changes: [
      { kind: 'status', locale: 'xx_XX', country: 'Testland', from: 'legacy', to: 'migrated', target: 'https://www.home-appliances.philips/xx/xx' }] }
  : JSON.parse(await readFile(`${ROOT}state/changes.json`, 'utf8'));

// Controls exist to prove detection works: they are only reported when they break.
const market = changes.filter((c) => !c.control);
const health = changes.filter((c) => c.control && c.kind === 'status');

if (baseline) { console.log('Baseline run: nothing to notify.'); process.exit(0); }
if (!market.length && !health.length) { console.log('No changes: nothing to notify.'); process.exit(0); }

const label = (c) => `**${c.country}** (${c.locale})`;
const facts = [];
for (const c of market) {
  if (c.kind === 'status' && c.to === 'migrated') facts.push(`🎉 ${label(c)} migrated: legacy URLs now redirect to ${c.target || 'home-appliances.philips'}`);
  else if (c.kind === 'status' && c.regression) facts.push(`⚠️ ${label(c)} regressed: ${c.from} → ${c.to}`);
  else if (c.kind === 'status') facts.push(`🔄 ${label(c)} status: ${c.from} → ${c.to}`);
  else if (c.kind === 'new-domain') facts.push(`👀 ${label(c)} on home-appliances.philips: ${c.from} → ${c.to} (${c.sitemapEntries ?? 0} sitemap entries) ${c.root}`);
  else if (c.kind === 'added') facts.push(`➕ ${label(c)} added to watch list (status: ${c.to})`);
  else if (c.kind === 'removed') facts.push(`➖ ${label(c)} removed from watch list`);
}
for (const c of health) facts.push(`🛠️ Control ${label(c)} changed ${c.from} → ${c.to}: detection may be broken, check the probes`);

const migrated = market.filter((c) => c.kind === 'status' && c.to === 'migrated');
const title = migrated.length
  ? `${migrated.map((c) => c.country).filter((v, i, a) => a.indexOf(v) === i).join(', ')} moved to home-appliances.philips`
  : 'Home-appliances market watch: changes detected';

const card = {
  $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
  type: 'AdaptiveCard',
  version: '1.4',
  msteams: { width: 'Full' },
  body: [
    { type: 'TextBlock', size: 'Medium', weight: 'Bolder', wrap: true, text: title },
    { type: 'TextBlock', isSubtle: true, spacing: 'None', wrap: true, text: `Market watch run ${generatedAt}` },
    ...facts.map((text) => ({ type: 'TextBlock', wrap: true, text })),
  ],
  actions: [
    REPORT_URL && { type: 'Action.OpenUrl', title: 'Full inventory', url: REPORT_URL },
    RUN_URL && { type: 'Action.OpenUrl', title: 'Run log', url: RUN_URL },
  ].filter(Boolean),
};
const payload = { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', contentUrl: null, content: card }] };

if (!WEBHOOK) {
  console.log('TEAMS_WEBHOOK_URL not set; dry run. Card:');
  console.log(JSON.stringify(payload, null, 2));
  process.exit(0);
}

const res = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
if (!res.ok) {
  console.error(`Teams webhook failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  process.exit(1);
}
console.log(`Sent ${facts.length} change(s) to Teams.`);
