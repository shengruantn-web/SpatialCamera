const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const formatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const number = value => Number.isFinite(value) ? escape(formatter.format(value)) : 'Unknown';
const decision = value => value === true ? 'Yes' : value === false ? 'No' : 'Unknown';
const minutes = value => Number.isFinite(value) ? number(value) + ' min' : 'Unknown';
const percent = value => Number.isFinite(value) ? number(value * 100) + '%' : 'Unknown';
const status = value => ({ ready: 'Ready', failed: 'Failed', unfinished: 'Unfinished' })[value] ?? 'Unstarted';
const pair = (label, value) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;

const style = `
*{box-sizing:border-box}html{color-scheme:light}body{margin:0;background:#ecece6;color:#23291f;font:15px/1.42 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1000px;margin:30px auto;background:#fffef9;padding:36px 40px;border:1px solid #d6d9ce}
header{border-top:4px solid #3e503a;padding-top:10px}.mast{display:flex;justify-content:space-between;gap:12px;align-items:center;font-weight:650;color:#44553c}.mast span:last-child{color:#80502e;font-weight:500}
h1,h2,p,dl,dd{margin:0}h1{margin:12px 0 18px;font:normal clamp(36px,5vw,54px)/1.04 Georgia,serif;letter-spacing:-.045em}h2{font:normal 22px/1.2 Georgia,serif;letter-spacing:-.025em;margin-bottom:10px}
.metrics,.layout{display:grid;grid-template-columns:1fr 1fr;gap:24px}.metrics{border-block:1px solid #aeb6a6;padding:15px 0;margin-bottom:20px}.metric strong{font-size:30px;line-height:1.2;display:block}.metric p,.note,footer{font-size:12px;color:#53604e}.metric b{font-size:13px;font-weight:600}
.layout{grid-template-columns:minmax(0,1.35fr) minmax(0,1fr)}table{width:100%;border-collapse:collapse;text-align:left;font-size:13px}th,td{padding:6px 4px;border-bottom:1px solid #d8dcd1}th:first-child,td:first-child{padding-left:0}thead th{color:#53604e;font-size:11px}tbody th{font-weight:600;overflow-wrap:anywhere}td:nth-child(2),th:nth-child(2){text-align:center}.ratio{font-size:.92em;color:#53604e;white-space:nowrap}td:last-child{font-weight:500}dd{overflow-wrap:anywhere}
.note{margin-top:8px}.block+.block{margin-top:16px}.block h2{border-bottom:1px solid #aeb6a6;padding-bottom:5px}dl div{display:flex;align-items:baseline;justify-content:space-between;gap:8px}dd{text-align:right;font-weight:600}.block dl{font-size:13px;line-height:1.65}.verdict{margin-top:8px;border-left:3px solid #99704c;padding-left:8px;font-size:12px}.verdict strong{display:block}footer{margin-top:20px;padding-top:8px;border-top:1px solid #aeb6a6}
@media(max-width:700px){main{margin:0;border:0;padding:20px 14px}.layout{grid-template-columns:minmax(0,1fr)}.metrics,.layout{gap:16px}h2{font-size:20px}th,td{padding:6px 2px}table{font-size:12px}.ratio{display:block}}
@page{margin:12mm}
@media print{html,body,main{background:white}body{font-size:10pt}main{border:0;padding:0;margin:0;max-width:none}.layout{grid-template-columns:minmax(0,1.3fr) minmax(0,1fr);gap:6mm}.metrics{gap:6mm;padding:3mm 0;margin-bottom:4mm}h1{font-size:32pt;margin:3mm 0}h2{font-size:15pt}.metric strong{font-size:21pt}.metric p,.note,footer,.verdict{font-size:8.5pt}.metric b,table,.block dl{font-size:9pt}thead th{font-size:8pt}th,td{padding:1.7mm .7mm}.block+.block{margin-top:3mm}tr,.block,.metric{break-inside:avoid}footer{margin-top:4mm}}
`;

export function renderPilotReview(result) {
  const { first, registration, scenes, costs, paired, decisions, totals, followups } = result;
  const rows = scenes.map(scene => {
    const code = /^[A-Z][A-Z0-9_-]{0,19}$/.test(scene.id) ? escape(scene.id) : 'Unknown';
    const initial = scene.attempts[0], latest = scene.attempts.at(-1);
    let disposition = status(latest?.status);
    if (latest?.status === 'ready') disposition = latest.accepted === true ? 'Accepted' : latest.accepted === false ? 'Rejected' : 'Awaiting decision';
    const ratio = initial?.alignment_ratio == null ? '' : ` <span class="ratio">${percent(initial.alignment_ratio)}</span>`;
    return `<tr><th scope="row">${code}</th><td>${number(scene.attempts.length)}</td><td>${escape(status(initial?.status))}${ratio}</td><td>${escape(disposition)}</td></tr>`;
  }).join('');
  const currency = typeof costs.currency === 'string' && /^[A-Z]{3}$/.test(costs.currency) ? escape(costs.currency) : 'currency unknown';
  const knownBlockers = new Set(['no accepted scenes', 'unstarted or unfinished scenes', 'pending scene decisions', 'missing currency, rates or costs']);
  const blockers = costs.blockers.map(reason => knownBlockers.has(reason) ? escape(reason) : 'incomplete cost evidence');
  const costNote = blockers.length
    ? `<strong>Cost per accepted scene unavailable</strong>${blockers.join(' · ')}`
    : `<strong>Cost per accepted scene</strong>${currency} ${number(costs.per_accepted)}`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Spatial Camera pilot review</title><style>${style}</style></head><body><main>
<header><div class="mast"><span>Spatial Camera</span><span>Provisional evidence</span></div><h1>Ten-scene pilot review</h1></header>
<section class="metrics" aria-label="First-attempt measurements">
<div class="metric"><b>First-attempt readiness</b><strong>${number(first.ready)} / 10</strong><p>Aim ≥8 ready · ${number(first.failed)} failed · ${number(first.unfinished)} unfinished · ${number(first.unstarted)} unstarted</p></div>
<div class="metric"><b>Median first-attempt registration</b><strong>${percent(registration.median)}</strong><p>Aim ≥90% · ${number(registration.recorded)} recorded · ${number(registration.missing)} missing</p></div></section>
<div class="layout"><section><h2>Scene outcomes</h2><table aria-label="Ten declared scenes"><thead><tr><th scope="col">Scene</th><th scope="col">Attempts</th><th scope="col">First result</th><th scope="col">Latest outcome</th></tr></thead><tbody>${rows}</tbody></table>
<p class="note">${number(result.attempts)} ${result.attempts === 1 ? 'attempt' : 'attempts'} · ${number(result.failed_attempts)} failed · ${number(result.incomplete)} ${result.incomplete === 1 ? 'scene' : 'scenes'} incomplete</p>
${followups ? `<p class="note">Retries ${number(followups.retries)} · Reshoots ${number(followups.reshoots)} · Unidentified ${number(followups.unknown)}</p>` : ''}
</section><div><section class="block"><h2>Delivery cost</h2><dl>
${pair('Worker', number(costs.worker))}${pair('Support', number(costs.support))}${pair('Storage', number(costs.storage))}${pair(`Total (${currency})`, number(costs.total))}
${pair('Accepted scenes', number(result.accepted) + ' / 10')}</dl>
<p class="verdict">${costNote}</p><p class="note">Minutes across attempts · Wall ${number(totals.wall_minutes)} · Worker ${number(totals.worker_minutes)} · Support ${number(totals.support_minutes)}</p></section>
<section class="block"><h2>Paired hands-on time</h2><dl>${pair('Comparable scenes', number(paired.count) + ' / 10')}${pair('Usual workflow', minutes(paired.baseline_minutes))}${pair('Spatial Camera', minutes(paired.pilot_minutes))}
${Object.hasOwn(paired, 'difference_minutes') ? pair('Pilot minus usual', minutes(paired.difference_minutes)) : ''}</dl></section>
<section class="block"><h2>Recorded decisions</h2><dl>${pair('Batch accepted', decision(decisions.batch_accepted))}${pair('Paid', decision(decisions.paid))}${pair('Reordered', decision(decisions.reordered))}</dl></section></div></div>
<footer>First-result percentages show measured registration. Figures reflect the supplied reports and evaluator entries. Payment and reorder decisions require separate evidence.</footer>
</main></body></html>\n`;
}
