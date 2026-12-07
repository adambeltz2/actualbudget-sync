// Pure helpers behind the Monthly Budget Summary email — no @actual-app/api
// calls, same split as socialSecurity.js/insights.js/financialHealth.js.

// Where the current calendar month stands: day X of Y, and what % of the
// month has elapsed (used to judge whether a category is running ahead of
// or behind its own budget pace).
function computeMonthProgress(now = new Date()) {
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const pctMonthElapsed = Math.round((dayOfMonth / daysInMonth) * 100);
  const monthLabel = now.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  return { dayOfMonth, daysInMonth, pctMonthElapsed, monthLabel };
}

// The trailing 7-day label for the Weekly Summary email's header ("Oct 14 –
// Oct 20") — the week ending on `now`, not a Mon-Sun calendar week, so it
// always matches whatever day the email actually goes out on.
function weekRangeLabel(now = new Date()) {
  const start = new Date(now);
  start.setDate(start.getDate() - 6);
  const fmt = d => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  return `${fmt(start)} – ${fmt(now)}`;
}

// Weekly Budget Summary can go to its own distribution list, separate from
// the daily sync + Monthly Summary's shared recipients — e.g. a weekly
// check-in only one person wants, or a wider list than the daily noise
// warrants. Falls back to the shared emailTo when no dedicated weekly list
// is set, so turning Weekly on before configuring a separate list still
// sends somewhere rather than silently going nowhere.
function resolveSummaryRecipients({ emailTo, weeklySummaryEmailTo } = {}, frequency) {
  if (frequency === 'weekly' && weeklySummaryEmailTo && weeklySummaryEmailTo.trim()) {
    return weeklySummaryEmailTo;
  }
  return emailTo;
}

module.exports = { computeMonthProgress, weekRangeLabel, resolveSummaryRecipients };
