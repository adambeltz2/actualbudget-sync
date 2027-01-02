const nodemailer = require('nodemailer');
const _ = require('lodash');
const { groupBudgetCategoriesByParent } = require('./actualService');
const { version } = require('../package.json');

const ACCENT = '#0EA894';
const CORAL = '#C4573F';
const AMBER = '#C98A2E';
const MUTED = '#8A93A0';
const DOT_PALETTE = ['#0EA894', '#4C8DAE', '#8B7FD1', '#E8A33D', '#9C7A54'];

function formatCurrency(amount) {
  const text = Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return amount < 0 ? `-$${text}` : `$${text}`;
}

// Same `v${version}${commit ? ' (commit)' : ''}` format the dashboard
// footer already shows (GET /api/version), so an email and a screenshot of
// the dashboard can be compared directly -- e.g. confirming a fix that
// shipped actually reached this instance, rather than guessing from send
// time whether a report predates a deploy. GIT_COMMIT is baked in at image
// build time (Dockerfile/publish.yml); package.json's version only moves on
// a merge to main, so commit is what actually distinguishes two sends of
// the same version.
function renderEmailFooter() {
  const commit = process.env.GIT_COMMIT ? process.env.GIT_COMMIT.slice(0, 7) : null;
  const versionText = `v${version}${commit ? ` (${commit})` : ''}`;
  return `<div style="padding:14px 26px 20px; text-align:center;">
      <div style="font-size:11.5px; color:#A7AEB6;">Actual Budget Smart Sync ${versionText} · sent from your self-hosted instance</div>
    </div>`;
}

// Flexbox (display:flex/align-items) isn't reliably honored by every mail
// client (notably the Gmail app), which falls back to normal inline flow —
// the dot then sits on the text's baseline instead of centered against it,
// so the dots end up looking misaligned row to row. A table + vertical-align
// is the standard email-safe way to center a dot against a text label.
function renderAccountRow(acc, balance, dotColor) {
  const balanceColor = balance < 0 ? CORAL : '#1E2A32';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #F0EFEB;">
    <tr>
      <td style="padding:11px 0; vertical-align:middle;">
        <span style="display:inline-block; width:8px; height:8px; border-radius:50%; background:${dotColor}; vertical-align:middle;"></span>
        <span style="display:inline-block; vertical-align:middle; margin-left:9px; font-weight:600; font-size:14px; color:#33404A;">${_.escape(acc.name)}</span>
      </td>
      <td style="padding:11px 0; text-align:right; vertical-align:middle; white-space:nowrap;">
        <span style="font-weight:700; font-size:14px; color:${balanceColor};">${formatCurrency(balance)}</span>
      </td>
    </tr>
  </table>`;
}

// A category is "running ahead of pace" when it's used meaningfully more of
// its budget than the month itself has elapsed, "well under pace" when it's
// used meaningfully less, and "on pace" in between — a deliberately rough
// 15-point band, not a precise forecast. Only meaningful for categories
// that are naturally spread across the month; a bill paid in full on day 1
// will always read as "ahead of pace" here even though that's expected, so
// this is informational, not a verdict — the Monthly Summary email that
// uses it says as much.
function paceTag(pctUsed, pctMonthElapsed) {
  const diff = pctUsed - pctMonthElapsed;
  if (diff > 15) return { text: '⚠ running ahead of pace', color: CORAL };
  if (diff < -15) return { text: '✓ well under pace', color: ACCENT };
  return { text: 'on pace', color: MUTED };
}

// `nested` draws a category slightly smaller/thinner, used for a category
// rendered under its parent group's own total row (renderBudgetGroup below)
// so the group total visually reads as the parent at a glance. `pctMonthElapsed`
// is only passed by the Monthly Summary email (never the daily sync report):
// when set, it draws a tick mark on the bar at that point and a pace tag
// underneath — omitted entirely otherwise, so the daily report's output is
// byte-for-byte unchanged.
function renderBudgetRow(cat, { nested = false, pctMonthElapsed = null } = {}) {
  const pct = Math.min(cat.pctUsed, 100);
  const barColor = cat.overBudget ? CORAL : ACCENT;
  const status = cat.overBudget
    ? `<span style="color:${CORAL}; font-weight:700;">-${formatCurrency(Math.abs(cat.remaining))} over</span>`
    : `<span style="color:#4B5760; font-weight:700;">${formatCurrency(cat.remaining)} remaining</span>`;
  // A table row, not flexbox — space-between isn't reliably honored by
  // every mail client (notably the Gmail app), which collapses the name
  // and status right next to each other with no gap at all.
  // Below a threshold, the colored fill is too narrow to hold the "N%"
  // label — right-aligned text in a near-zero-width box overflows out
  // past the *left* edge of the whole bar instead of staying inside its
  // sliver. Below that width, the label moves to its own cell just after
  // the bar (in normal document flow, so it can't overflow) instead.
  const pctLabel = `${cat.pctUsed}%`;
  const barHeight = nested ? 11 : 13;
  const labelFitsInBar = pct >= 15;
  const nameSize = nested ? 12 : 13;
  const nameWeight = nested ? 400 : 600;
  const statusSize = nested ? 11 : 12;
  // Both the fill and the tick below use an explicit pixel `height` rather
  // than pinning `top` and `bottom` together to stretch — the same fix
  // applied to the 12-month strip's bars after a real inbox screenshot
  // showed Gmail's app doesn't honor a `bottom` offset on an absolutely-
  // positioned element the way it honors `top`. Without an explicit
  // height, an element relying on `top`/`bottom` alone to size itself
  // would collapse to near-zero height there instead of filling its
  // parent -- which would hit every budget bar in every email, not just
  // one chart, so it's fixed here even without its own direct report.
  const tick = pctMonthElapsed == null ? '' : `<div style="position:absolute; left:${pctMonthElapsed}%; top:-2px; height:${barHeight + 4}px; width:2px; background:#1E2A32; opacity:0.45;"></div>`;
  const tag = pctMonthElapsed == null ? null : paceTag(cat.pctUsed, pctMonthElapsed);
  return `<div style="margin-bottom:12px;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:5px;">
      <tr>
        <td style="font-size:${nameSize}px; font-weight:${nameWeight}; color:#33404A;">${_.escape(cat.name)}</td>
        <td style="font-size:${statusSize}px; text-align:right; white-space:nowrap; padding-left:10px;">${status}</td>
      </tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
      <tr>
        <td style="position:relative; height:${barHeight}px; background:#F0EFEB; border-radius:4px;">
          <div style="position:absolute; left:0; top:0; height:${barHeight}px; width:${pct}%; background:${barColor}; border-radius:4px;">
            ${labelFitsInBar ? `<div style="font-size:9px; font-weight:700; color:white; line-height:${barHeight}px; text-align:right; padding-right:6px; white-space:nowrap;">${pctLabel}</div>` : ''}
          </div>
          ${tick}
        </td>
        ${labelFitsInBar ? '' : `<td style="vertical-align:middle; white-space:nowrap; padding-left:6px;"><span style="font-size:9px; font-weight:700; color:${barColor};">${pctLabel}</span></td>`}
      </tr>
    </table>
    ${tag ? `<div style="text-align:right; margin-top:3px;"><span style="font-size:${nested ? 10 : 10.5}px; font-weight:700; color:${tag.color};">${tag.text}</span></div>` : ''}
  </div>`;
}

// The real app's group-level total (budgeted/spent/pctUsed/remaining/
// overBudget summed across the group's own categories) is precomputed by
// groupBudgetCategoriesByParent before this is called — group objects here
// already carry those fields, same as a single category does.
// One category group: its own total row (renderBudgetRow at normal size),
// then each of its categories nested underneath — unless it's the only
// category in the group, in which case the group total and that category
// would be identical, so just the one row is drawn. The group-total row
// never gets a pace tag/tick even when pctMonthElapsed is set — mixing
// lumpy bills and variable spend into one total makes a single pace
// judgment for the group misleading.
function renderBudgetGroup(group, pctMonthElapsed = null) {
  if (group.categories.length === 1) {
    return renderBudgetRow(group.categories[0], { pctMonthElapsed });
  }
  return `<div style="margin-bottom:16px;">
    ${renderBudgetRow(group)}
    <div style="margin-left:4px; padding-left:12px; border-left:2px solid #F0EFEB;">
      ${group.categories.map(cat => renderBudgetRow(cat, { nested: true, pctMonthElapsed })).join('')}
    </div>
  </div>`;
}

function monthLabel(monthStr) {
  const [y, m] = monthStr.split('-');
  return new Date(Number(y), Number(m) - 1, 1).toLocaleDateString('en-US', { month: 'long' });
}

function monthInitial(monthStr) {
  return monthLabel(monthStr).charAt(0);
}

// No $ sign, no thousands separator, no decimals — used only in the
// 12-month strip's per-column micro-labels, where every character counts
// against a ~40px-wide column.
function compactSigned(n) {
  const rounded = Math.round(n);
  return `${rounded >= 0 ? '+' : '-'}${Math.abs(rounded)}`;
}

// A compact net-per-month bar chart: one bar per month, green for a net
// increase (income > spend) and red for a net decrease — not a separate
// income bar and spend bar, since the "which way did this month go, and by
// how much" question is what a quick email scan actually needs. Bar widths
// are scaled against the largest |net| in the window so the chart reads
// correctly regardless of income level; an all-zero window (no data yet)
// skips the bars rather than dividing by zero.
function renderIncomeVsSpendChart(recentIncomeVsSpend) {
  const maxAbsNet = Math.max(...recentIncomeVsSpend.map(m => Math.abs(m.net)), 0);
  const maxBarWidth = 140;
  const rows = recentIncomeVsSpend.map(m => {
    const color = m.net >= 0 ? ACCENT : CORAL;
    const width = maxAbsNet > 0 ? Math.round((Math.abs(m.net) / maxAbsNet) * maxBarWidth) : 0;
    const sign = m.net >= 0 ? '+' : '-';
    return `<tr>
      <td style="width:70px; font-size:12.5px; font-weight:600; color:#33404A; padding:4px 0;">${monthLabel(m.month)}</td>
      <td style="padding:4px 0;"><div style="width:${width}px; height:12px; background:${color}; border-radius:3px;"></div></td>
      <td style="padding:4px 0 4px 8px; text-align:right; font-size:12.5px; font-weight:700; color:${color}; white-space:nowrap;">${sign}${formatCurrency(Math.abs(m.net))}</td>
    </tr>`;
  }).join('');

  const totalNet = recentIncomeVsSpend.reduce((sum, m) => sum + m.net, 0);
  const totalColor = totalNet >= 0 ? ACCENT : CORAL;
  const totalSign = totalNet >= 0 ? '+' : '-';

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${rows}</table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:1px solid #F0EFEB; margin-top:8px; padding-top:8px;">
      <tr>
        <td style="font-size:12.5px; font-weight:700; color:#33404A;">Total (${recentIncomeVsSpend.length} mo)</td>
        <td style="text-align:right; font-size:13.5px; font-weight:700; color:${totalColor};">${totalSign}${formatCurrency(Math.abs(totalNet))}</td>
      </tr>
    </table>`;
}

// A much more compact companion to the chart above: one tiny diverging bar
// per month, time running left-to-right instead of stacked top-to-bottom,
// for a longer window (12 months) than the vertical list is legible at.
// Bars are scaled against the largest single-month |net| in the window, same
// idea as renderIncomeVsSpendChart. A running-total MARKER (a small dot, not
// a connecting line — see below) sits on the SAME zero baseline the bars
// pivot on (not its own independent min/max range) — scaled separately
// against the largest |running total|, since that's a much larger number
// than any single month's net, but anchored to the same zero so the dot
// visibly sits below the baseline whenever the rolling total itself goes
// negative, not just when a single month does. The dot is always the same
// neutral navy, NOT green/red — a real sync email showed that coloring it
// by the running total's own sign routinely contradicts its bar's color
// (a month can be individually positive, drawing a green bar, while the
// cumulative total it sits on is still negative, coloring the dot red right
// next to the green bar it's on — reads as a bug, not two different
// quantities). Position alone (above/below the shared baseline) carries the
// sign now; color is reserved for the bar. An earlier version drew the
// marker as a connecting inline-SVG polyline; real-world testing (a live
// sync email, not just a preview) showed Gmail's app strips <svg> entirely,
// so nothing rendered at all.
//
// Neither the bars nor the dot use CSS `position` at all (no absolute, no
// relative) -- a second real inbox screenshot, this one version-stamped to
// confirm it was rendered by the exact commit that switched the bars from
// `top`+`bottom` to `top`+explicit `height`, still showed every bar hanging
// from the same top edge regardless of sign. That rules out `bottom`
// specifically: the only thing left in common is `position: absolute`
// itself not taking effect in Gmail's app in this nested-table context, in
// which case every `top`/`left` offset is silently ignored and a div just
// renders in normal flow -- exactly the "all bars start right after the
// baseline, height varies, nothing floats above it" symptom seen twice now.
// Rebuilt without `position` entirely: each bar is a 3-row table (upper
// half / 1px baseline row / lower half) with the colored fill `valign`ed to
// whichever half's outer edge it should touch -- `valign` is a table-cell
// alignment, not a CSS position, and is about as close to universally
// supported as HTML markup gets.
//
// The dot does NOT overlay the bar. A first attempt pulled a second spacer
// table back up over the bar table with a negative `margin-top` -- a real
// inbox render showed that didn't work either (the dot table rendered in
// its own flow position below the bars instead of on top of them, visually
// detaching the two). Overlap of any kind -- `position`, negative margins --
// isn't reliably honored in this client. The dot now sits in its own
// narrow column immediately to the right of the bar, same row, via a plain
// two-cell table: no overlap needed at all, since the two never occupy the
// same space. `valign` is the only alignment mechanism this now depends on,
// already confirmed working (the bars themselves diverge correctly).
function renderIncomeVsSpend12MoStrip(months) {
  if (months.length === 0) return '';
  const n = months.length;
  const barHalf = 17; // px — height of each half of the baseline-pivoted bar area
  const dotHalf = 14; // px — the dot's own usable half-range, slightly inside barHalf
  const boxHeight = barHalf * 2 + 1; // the two halves plus the 1px baseline row
  const dotColWidth = 7; // px — just wide enough for the 5px dot plus a sliver of breathing room

  const maxAbsNet = Math.max(...months.map(m => Math.abs(m.net)), 0);
  let cumulative = 0;
  const cumulativeByMonth = months.map(m => { cumulative += m.net; return cumulative; });
  const maxAbsCumulative = Math.max(...cumulativeByMonth.map(c => Math.abs(c)), 0);

  const bars = months.map((m, i) => {
    const barPx = maxAbsNet > 0 ? Math.round((Math.abs(m.net) / maxAbsNet) * barHalf) : 0;
    const isPositive = m.net >= 0;
    const color = isPositive ? ACCENT : CORAL;
    const upperBar = isPositive ? `<div style="height:${barPx}px; background:${color}; border-radius:2px 2px 0 0;"></div>` : '';
    const lowerBar = !isPositive ? `<div style="height:${barPx}px; background:${color}; border-radius:0 0 2px 2px;"></div>` : '';

    const runningTotal = cumulativeByMonth[i];
    const dotOffset = maxAbsCumulative > 0 ? (runningTotal / maxAbsCumulative) * dotHalf : 0;
    // How much blank space sits above the 5px dot row, clamped so the dot
    // always lands fully inside the box even at the extreme of its range.
    const spacerAbove = Math.max(0, Math.min(boxHeight - 5, Math.round(barHalf - dotOffset - 2.5)));
    const spacerBelow = Math.max(0, boxHeight - 5 - spacerAbove);

    return `<td style="width:${(100 / n).toFixed(4)}%; padding:0 1px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            <tr><td height="${barHalf}" valign="bottom" style="height:${barHalf}px; vertical-align:bottom; line-height:0; font-size:0;">${upperBar}</td></tr>
            <tr><td height="1" style="height:1px; line-height:1px; font-size:1px; background:#F0EFEB;">&nbsp;</td></tr>
            <tr><td height="${barHalf}" valign="top" style="height:${barHalf}px; vertical-align:top; line-height:0; font-size:0;">${lowerBar}</td></tr>
          </table>
        </td>
        <td width="${dotColWidth}" style="width:${dotColWidth}px;">
          <table role="presentation" width="${dotColWidth}" cellpadding="0" cellspacing="0">
            <tr><td height="${spacerAbove}" style="height:${spacerAbove}px; line-height:1px; font-size:1px;">&nbsp;</td></tr>
            <tr><td height="5" style="height:5px; line-height:0; font-size:0;"><div style="width:5px; height:5px; border-radius:50%; background:#33404A; border:1px solid #FFFFFF;"></div></td></tr>
            <tr><td height="${spacerBelow}" style="height:${spacerBelow}px; line-height:1px; font-size:1px;">&nbsp;</td></tr>
          </table>
        </td>
      </tr></table>
      <div style="text-align:center; font-size:8px; color:${MUTED}; margin-top:2px;">${monthInitial(m.month)}</div>
      <div style="text-align:center; font-size:6.5px; font-weight:700; color:${color}; line-height:1.3; margin-top:1px;">${compactSigned(m.net)}</div>
      <div style="text-align:center; font-size:6px; color:${MUTED}; line-height:1.3;">${compactSigned(runningTotal)}</div>
    </td>`;
  }).join('');

  const totalNet = months.reduce((sum, m) => sum + m.net, 0);
  const totalColor = totalNet >= 0 ? ACCENT : CORAL;
  const totalSign = totalNet >= 0 ? '+' : '-';

  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:6px;">
      <tr>
        <td style="font-size:10px; font-weight:700; letter-spacing:0.06em; text-transform:uppercase; color:${MUTED};">Last ${n} Months <span style="text-transform:none; font-weight:400; color:#A7AEB6;">(dot = running total)</span></td>
        <td style="text-align:right; font-size:11px; font-weight:700; color:${totalColor};">Total (${n} mo): ${totalSign}${formatCurrency(Math.abs(totalNet))}</td>
      </tr>
    </table>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${bars}</tr></table>`;
}

// Deliberately basic (per explicit direction, after an earlier mockup with
// bars/strips read as too busy): one row, four plain stat columns -- no
// chart, just the net change in the combined tagged-Investment balance
// over each trailing window, colored green/coral by sign same as every
// other net figure in this email.
function renderInvestmentStats(stats) {
  const cols = stats.map(s => {
    const color = s.net >= 0 ? ACCENT : CORAL;
    const sign = s.net >= 0 ? '+' : '-';
    return `<td style="text-align:center; padding:10px 4px;">
      <div style="font-size:10.5px; font-weight:700; letter-spacing:0.04em; text-transform:uppercase; color:${MUTED}; margin-bottom:5px;">${s.label}</div>
      <div style="font-size:15px; font-weight:800; color:${color}; font-family:'Sora',sans-serif;">${sign}${formatCurrency(Math.abs(s.net))}</div>
    </td>`;
  }).join('<td style="width:1px; background:#F0EFEB;">&nbsp;</td>');
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${cols}</tr></table>`;
}

// Table row, not flexbox — space-between isn't reliably honored by every
// mail client, which otherwise collapses the payee name and amount right
// next to each other with no gap. Shared by New Transactions (grouped by
// account, with each row's category shown) and Uncategorized Transactions
// (grouped by account too, but the category line would just say
// "Uncategorized" on every row — redundant with the section's own heading).
function renderTransactionRow(t, { showCategory = true, categoryMap = {} } = {}) {
  const amt = t.amount / 100;
  const amtColor = amt < 0 ? CORAL : '#1C8C74';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:1px solid #F0EFEB;">
    <tr>
      <td style="padding:9px 0; vertical-align:top;">
        <div style="font-weight:600; font-size:14px; color:#33404A;">${_.escape(t.payee_name || 'Unknown')}</div>
        ${showCategory ? `<div style="font-size:12px; color:${MUTED}; margin-top:2px;">${_.escape(categoryMap[t.category] || 'Uncategorized')}</div>` : ''}
      </td>
      <td style="padding:9px 0; text-align:right; vertical-align:top; white-space:nowrap; padding-left:10px;">
        <span style="font-weight:700; font-size:14px; color:${amtColor};">${formatCurrency(amt)}</span>
      </td>
    </tr>
  </table>`;
}

// A synthetic "Total" row in the same shape summarizeBudgetCategory()
// produces, so renderBudgetRow() can draw it identically to a real category.
function computeBudgetTotalRow(budgetVsActual) {
  const budgeted = budgetVsActual.reduce((sum, cat) => sum + cat.budgeted, 0);
  const spent = budgetVsActual.reduce((sum, cat) => sum + cat.spent, 0);
  // Sums each category's own `remaining` (Actual's true leftover balance,
  // including any rolled-over funds) rather than recomputing budgeted−spent,
  // so a sinking-fund category funded from savings doesn't make the whole
  // Total row read as over budget.
  const remaining = budgetVsActual.reduce((sum, cat) => sum + cat.remaining, 0);
  const overBudget = remaining < 0;
  const available = remaining + spent;
  const pctUsed = available > 0 ? Math.round((spent / available) * 100) : (spent > 0 ? 100 : 0);
  return { name: 'Total', budgeted, spent, remaining, pctUsed, overBudget };
}

function buildReportHtml({
  accounts, accountBalances, accountMap, categoryMap = {}, added, bankSyncIssue, accountSyncErrors = [],
  totalBalance = 0, budgetVsActual = [], uncategorizedTransactions = [], publicUrl = '', sections = {}, liabilityAccountIds = [],
  recentIncomeVsSpend = [], investmentAccountIds = [], investmentStats = []
}) {
  const includeBalances = sections.balances !== false;
  const includeTransactions = sections.transactions !== false;
  const includeBudget = sections.budgetVsActual !== false;

  // Never reveals sync status (e.g. a connection issue) in the subject
  // itself — an inbox preview or lock-screen notification shouldn't show
  // that before the email is even opened.
  const subject = added.length > 0
    ? `Actual Budget Sync: ${added.length} New Transaction${added.length === 1 ? '' : 's'}`
    : 'Actual Budget Sync: Summary';

  const groupedTransactions = _.groupBy(added, 'account');

  let html = `<div style="font-family: 'Source Sans 3', system-ui, sans-serif; background:#EDECE8; padding:24px 12px;">
  <div style="max-width:520px; margin:0 auto; background:#FFFFFF; border-radius:14px; overflow:hidden;">

    <div style="background:${ACCENT}; padding:20px 26px;">
      <div style="color:#FFFFFF; font-weight:700; font-size:16px; font-family:'Sora',sans-serif;">Actual Budget Smart Sync</div>
      <div style="color:rgba(255,255,255,0.85); font-size:12.5px; margin-top:3px;">Sync report · ${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}</div>
    </div>

    <div style="padding:26px;">`;

  // Section order (requested): total balance first, then new transactions,
  // then budget graphics, then account status/failures at the bottom.
  if (includeBalances) {
    html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED};">Total Balance</div>
      <div style="font-family:'Sora',sans-serif; font-size:32px; font-weight:800; color:#1E2A32; margin-top:4px; margin-bottom:${investmentAccountIds.length > 0 ? '10px' : '22px'};">${formatCurrency(totalBalance)}</div>`;

    // Only rendered when at least one account is tagged Investment — with
    // none tagged, Total Balance looks exactly as it did before this split.
    if (investmentAccountIds.length > 0) {
      const investmentBalance = accounts
        .filter(acc => investmentAccountIds.includes(acc.id))
        .reduce((sum, acc) => sum + accountBalances[acc.id], 0);
      const cashBalance = totalBalance - investmentBalance;
      html += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:22px;">
        <tr>
          <td style="font-size:11px; color:${MUTED};">Cash: <span style="font-weight:700; color:#33404A;">${formatCurrency(cashBalance)}</span></td>
          <td style="font-size:11px; color:${MUTED}; text-align:right;">Investments: <span style="font-weight:700; color:#33404A;">${formatCurrency(investmentBalance)}</span></td>
        </tr>
      </table>`;
    }

    if (investmentStats.length > 0) {
      html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED}; margin-bottom:8px;">Investments</div>
        <div style="background:#F6F9F8; border-radius:10px; margin-bottom:24px;">${renderInvestmentStats(investmentStats)}</div>`;
    }

    if (recentIncomeVsSpend.length > 0) {
      // The vertical list always shows just the most recent 3 months,
      // regardless of how much history was fetched — the 12-month strip
      // below it (when there's enough history to make one worthwhile) is
      // for the longer trend, not a duplicate of the same few months.
      const showStrip = recentIncomeVsSpend.length > 3;
      html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED}; margin-bottom:8px;">Income vs Spend</div>
        <div style="margin-bottom:${showStrip ? '10px' : '24px'};">${renderIncomeVsSpendChart(recentIncomeVsSpend.slice(-3))}</div>`;
      if (showStrip) {
        html += `<div style="margin-bottom:24px; padding-top:14px; border-top:1px solid #F0EFEB;">${renderIncomeVsSpend12MoStrip(recentIncomeVsSpend)}</div>`;
      }
    }

    html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED}; margin-bottom:4px;">Liability Accounts</div>
      <div style="margin-bottom:24px;">`;
    // Prefer explicit Liability Account tags when set; fall back to "any
    // account with a negative balance" for installs that haven't tagged yet.
    const liabilityAccounts = liabilityAccountIds.length > 0
      ? accounts.filter(acc => liabilityAccountIds.includes(acc.id))
      : accounts.filter(acc => accountBalances[acc.id] < 0);
    if (liabilityAccounts.length > 0) {
      const totalLiability = liabilityAccounts.reduce((sum, acc) => sum + accountBalances[acc.id], 0);
      html += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-bottom:2px solid #F0EFEB; margin-bottom:4px;">
        <tr>
          <td style="padding:2px 0 9px; font-weight:700; font-size:13.5px; color:#33404A;">Total Liability</td>
          <td style="padding:2px 0 9px; text-align:right; font-weight:700; font-size:14px; color:${CORAL};">${formatCurrency(totalLiability)}</td>
        </tr>
      </table>`;
      liabilityAccounts.forEach((acc, i) => {
        html += renderAccountRow(acc, accountBalances[acc.id], DOT_PALETTE[i % DOT_PALETTE.length]);
      });
    } else {
      html += `<p style="font-size:13px; color:${MUTED}; margin:0;">No accounts with a negative balance.</p>`;
    }
    html += `</div>`;
  }

  if (includeTransactions) {
    html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED};">New Transactions</div>
      <div style="font-family:'Sora',sans-serif; font-size:32px; font-weight:800; color:#1E2A32; margin-top:4px; margin-bottom:${added.length > 0 ? '14px' : '22px'};">${added.length}</div>`;

    if (added.length > 0) {
      html += `<div style="margin-bottom:24px;">`;
      for (const accountId in groupedTransactions) {
        html += `<p style="font-size:12.5px; color:${MUTED}; margin:14px 0 4px;">${_.escape(accountMap[accountId] || 'Unknown')}</p>`;
        groupedTransactions[accountId].forEach(t => {
          html += renderTransactionRow(t, { showCategory: true, categoryMap });
        });
      }
      html += `</div>`;
    }

    // Every uncategorized transaction across the whole budget (matching
    // Actual's own "N uncategorized transactions" count), not scoped to
    // just this sync's new transactions — so it's easy to spot and fix in
    // Actual before it skews Spend by Category or Spend vs Budget below.
    const uncategorized = uncategorizedTransactions;
    const groupedUncategorized = _.groupBy(uncategorized, 'account');
    html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED};">Uncategorized Transactions</div>
      <div style="font-family:'Sora',sans-serif; font-size:32px; font-weight:800; color:#1E2A32; margin-top:4px; margin-bottom:${uncategorized.length > 0 ? '14px' : '22px'};">${uncategorized.length}</div>`;

    if (uncategorized.length > 0) {
      html += `<div style="margin-bottom:24px;">`;
      for (const accountId in groupedUncategorized) {
        html += `<p style="font-size:12.5px; color:${MUTED}; margin:14px 0 4px;">${_.escape(accountMap[accountId] || 'Unknown')}</p>`;
        groupedUncategorized[accountId].forEach(t => {
          html += renderTransactionRow(t, { showCategory: false });
        });
      }
      html += `</div>`;
    }
  }

  if (includeBudget && budgetVsActual.length > 0) {
    html += `<div style="font-size:11px; font-weight:700; letter-spacing:0.08em; text-transform:uppercase; color:${MUTED}; margin-bottom:12px;">Spend vs Budget</div>
      <div style="margin-bottom:24px;">`;
    groupBudgetCategoriesByParent(budgetVsActual).forEach(group => { html += renderBudgetGroup(group); });
    html += `<div style="border-top:1px solid #F0EFEB; padding-top:12px; margin-top:4px;">${renderBudgetRow(computeBudgetTotalRow(budgetVsActual))}</div>`;
    html += `</div>`;
  }

  if (publicUrl) {
    html += `<a href="${_.escape(publicUrl)}" style="display:block; text-align:center; background:${ACCENT}; color:#FFFFFF; font-weight:700; font-size:14px; padding:13px; border-radius:999px; text-decoration:none;">View Full Report</a>`;
  }

  // Connection issues are always surfaced regardless of section toggles —
  // this is the one alert users shouldn't be able to silence. Listed at the
  // bottom (below the sections users actually check first) and one row per
  // affected account, rather than only ever naming whichever account
  // runBankSync()'s own thrown error happened to be about.
  if (accountSyncErrors.length > 0 || bankSyncIssue) {
    const items = accountSyncErrors.length > 0
      ? accountSyncErrors.map(e => `<strong>${_.escape(e.accountName)}</strong> — ${_.escape(e.label)}`)
      : [_.escape(bankSyncIssue)];
    html += `<div style="background-color:#fceceb; border-left:4px solid ${CORAL}; padding:15px; border-radius:4px; margin-top:22px;">
        <h4 style="margin:0 0 8px 0; color:#c0392b; font-size:14px;">⚠️ Account Status: Action Required</h4>
        ${items.map(text => `<p style="margin:0 0 4px; font-size:13.5px; color:#4B5760;">${text}</p>`).join('')}
      </div>`;
  }

  html += `</div>
    ${renderEmailFooter()}
  </div>
</div>`;

  return { subject, html };
}

// Accepts comma- or semicolon-separated addresses (the field's placeholder
// documents commas) and tolerates stray whitespace, trailing separators,
// and duplicates rather than passing them straight to nodemailer.
function parseRecipients(emailTo) {
  const addresses = (emailTo || '')
    .split(/[,;]/)
    .map(addr => addr.trim())
    .filter(Boolean);
  return [...new Set(addresses)].join(', ');
}

// `to` lets a caller (the Weekly Summary job) send to a different
// distribution list than the daily sync/Monthly Summary's shared
// config.emailTo; omitting it keeps every existing call site's behavior
// unchanged.
async function sendReport(config, { subject, html, to }) {
  const transporter = nodemailer.createTransport({
    host: config.smtpHost, port: parseInt(config.smtpPort), secure: parseInt(config.smtpPort) === 465,
    auth: { user: config.emailUser, pass: config.emailPass }
  });
  await transporter.sendMail({ from: config.emailUser, to: parseRecipients(to || config.emailTo), subject, html });
}

module.exports = {
  buildReportHtml, sendReport, parseRecipients,
  // Exported so the Monthly Summary email (src/summaryReport.js) can reuse
  // the exact same visual components instead of duplicating them.
  renderBudgetRow, renderBudgetGroup, computeBudgetTotalRow, renderEmailFooter, formatCurrency,
  ACCENT, CORAL, AMBER, MUTED
};
