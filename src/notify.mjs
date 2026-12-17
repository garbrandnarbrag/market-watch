// Turns state/changes.json into a notification.
//  - GitHub issue (primary): writes out/issue.md + step outputs subject/labels; the
//    workflow opens the issue and GitHub emails repo watchers and assignees.
//  - Email (optional): writes out/email.html and, on GitHub Actions, sets the step
//    outputs send=true + subject; the workflow's send-mail step delivers it over SMTP.
//  - Teams (optional): posts an Adaptive Card when TEAMS_WEBHOOK_URL is set.
//
//   node src/notify.mjs          # prepare notification for the latest changes
//   node src/notify.mjs --test   # prepare a test notification
import { readFile, writeFile, appendFile, mkdir } from 'node:fs/promises';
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

// ---- Email: write subject + HTML body; the workflow's send-mail step delivers it ----
const esc = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const md = (t) => esc(t).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>');
const links = [REPORT_URL && `<a href="${REPORT_URL}">Full inventory</a>`, RUN_URL && `<a href="${RUN_URL}">Run log</a>`].filter(Boolean).join(' · ');
const html = `<!doctype html><html><body style="font-family:Segoe UI,Arial,sans-serif;font-size:14px;color:#222">
<h2 style="margin:0 0 4px">${esc(title)}</h2>
<p style="color:#777;margin:0 0 16px">Market watch run ${generatedAt}</p>
<ul>${facts.map((f) => `<li style="margin-bottom:6px">${md(f)}</li>`).join('')}</ul>
${links ? `<p>${links}</p>` : ''}
<p style="color:#999;font-size:12px">Sent by market-watch (GitHub Actions). Scope: Countries sheet, Experience = Catalog + Care.</p>
</body></html>`;
await mkdir(`${ROOT}out`, { recursive: true });
await writeFile(`${ROOT}out/email.html`, html);
const subject = `[market-watch] ${title}`;
if (process.env.GITHUB_OUTPUT) {
  await appendFile(process.env.GITHUB_OUTPUT, `send=true\nsubject=${subject.replace(/\n/g, ' ')}\n`);
}
console.log(`Email prepared: "${subject}" (${facts.length} item(s)) → out/email.html`);

// ---- GitHub issue body (the workflow opens the issue; GitHub emails watchers/assignees) ----
const issue = [
  `**${title}**`,
  '',
  `Market watch run ${generatedAt}${isTest ? ' — **test notification, safe to close**' : ''}`,
  '',
  ...facts.map((f) => `- ${f}`),
  '',
  [REPORT_URL && `[Full inventory](${REPORT_URL})`, RUN_URL && `[Run log](${RUN_URL})`].filter(Boolean).join(' · '),
  '',
  '<sub>Opened by market-watch. Scope: Countries sheet, Experience = Catalog + Care. Close this issue once handled.</sub>',
].join('\n');
await writeFile(`${ROOT}out/issue.md`, issue + '\n');
const kinds = new Set();
if (migrated.length) kinds.add('migrated');
if (market.some((c) => c.kind === 'status' && c.regression)) kinds.add('regression');
if (market.some((c) => c.kind === 'new-domain')) kinds.add('early-warning');
if (health.length) kinds.add('watcher-health');
if (isTest) kinds.add('test');
if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `labels=${[...kinds].join(',')}\n`);
console.log(`Issue body prepared → out/issue.md (labels: ${[...kinds].join(', ') || 'none'})`);

// ---- Teams (optional) ----
if (!WEBHOOK) {
  if (!process.env.GITHUB_ACTIONS) console.log('TEAMS_WEBHOOK_URL not set; Teams skipped.');
  process.exit(0);
}
const res = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
if (!res.ok) {
  // Email is the primary channel; a Teams failure is a warning only.
  console.warn(`::warning::Teams webhook failed: HTTP ${res.status} ${await res.text().catch(() => '')}`);
} else {
  console.log(`Sent ${facts.length} change(s) to Teams.`);
}
