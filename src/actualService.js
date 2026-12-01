const api = require('@actual-app/api');
const { q } = require('@actual-app/api');
const { logger } = require('./logger');
const {
  buildSpendingInsights, buildBalanceProjection, buildBudgetCalibration,
  requiredMonthlyContribution, buildNeedSchedule, buildContributionSeries, projectFutureValue, projectFutureValueWithStop, computeNetWorthPace
} = require('./insights');
const { computeEmergencyFund, computeSavingsRate, computeDebtLoad, computeOverallScore, buildRecommendations, computeNetWorthBreakdown } = require('./financialHealth');
const { buildCategoryDeltas } = require('./trends');
const { ageInMonths, resolveSocialSecurityClaim, computeFireTargetAtAge, monthsToReachFireTarget } = require('./socialSecurity');
const { simulateRetirement } = require('./monteCarlo');
const { computeMonthBuckets, computeYearSummary } = require('./consciousSpending');
const {
  computeSustainability, computeUnassignedSpend, computeCategoryGrid, computeYearOverYearTrends
} = require('./budgetReview');
const { parseTemplateNote, computeTemplateAmount, replaceTemplateInNote } = require('./budgetTemplates');
// Connection lifecycle (init/download/shutdown, the corrupted-cache
// self-heal, the concurrent-call lock) lives in actualClient.js; every
// function below builds on top of that same shared @actual-app/api
// connection (same module, so the same live session either file calls
// api.* on), but only cares that it's ready, not how it got that way.
const actualClient = require('./actualClient');
const { ensureReady, refreshBudget, runBankSync, shutdown, isReady, isCorruptedCacheError, purgeLocalCache } = actualClient;

// Used by the dashboard's "Test Connection" button. Reuses ensureReady, so a
// failed test only tears down the shared session temporarily — the next real
// call (a scheduled sync or a dashboard load) re-initializes from the saved
// config's own fingerprint and self-heals.
async function testConnection(candidateConfig) {
  await ensureReady(candidateConfig);
  const accounts = await getAccounts({ includeClosed: true });
  return { accountCount: accounts.length };
}

async function getAccounts({ includeClosed = false } = {}) {
  const all = await api.getAccounts();
  return includeClosed ? all : all.filter(a => !a.closed);
}

async function getAccountBalance(accountId) {
  const cents = await api.getAccountBalance(accountId);
  return cents / 100;
}

async function getTransactionsForAccount(accountId, startDate, endDate) {
  return api.getTransactions(accountId, startDate, endDate);
}

async function getCategories() {
  return api.getCategories();
}

async function getCategoryGroups() {
  return api.getCategoryGroups();
}

// Pure — category groups nest their categories (per getCategoryGroups()'s
// shape), flattened here into a plain categoryId -> groupName lookup so
// anywhere that already keys off a flat category list (Spend by Category,
// Trends' category tables) can attach a group label with one Map.get().
function buildCategoryGroupMap(categoryGroups) {
  const map = new Map();
  for (const group of categoryGroups) {
    for (const cat of group.categories || []) {
      map.set(cat.id, group.name);
    }
  }
  return map;
}

async function getPayees() {
  return api.getPayees();
}

// A bare `select('*')`/`getTransactions()` does not include payee_name —
// only the raw `payee` id — because payee_name isn't part of the underlying
// transactions view in @actual-app/api; it has to be resolved the same way
// this module already resolves account/category names elsewhere. Pure and
// exported for unit testing.
function resolvePayeeNames(transactions, payees) {
  const payeeName = Object.fromEntries(payees.map(p => [p.id, p.name]));
  return transactions.map(t => ({ ...t, payee_name: t.payee_name || payeeName[t.payee] || null }));
}

// accountId/categoryId each accept either a single id or an array of ids
// (the Data Explorer's filters are multi-select) — a single id still just
// becomes a one-element $oneof, which ActualQL treats the same as equality.
function buildTransactionFilters({ accountId, categoryId, startDate, endDate, search } = {}) {
  const filters = [];
  const accountIds = [].concat(accountId || []);
  const categoryIds = [].concat(categoryId || []);
  if (accountIds.length) filters.push({ account: { $oneof: accountIds } });
  if (categoryIds.length) filters.push({ category: { $oneof: categoryIds } });
  if (startDate) filters.push({ date: { $gte: startDate } });
  if (endDate) filters.push({ date: { $lte: endDate } });
  // 'payee.name' (a dot-path into the joined payees table), not the bare
  // 'payee_name' this previously used -- confirmed against the real AQL
  // schema (transactions.payee is an id reference to payees, with no flat
  // payee_name field of its own) and against Actual's own desktop client,
  // which filters its transaction search the same way
  // (packages/desktop-client/src/queries/index.ts). The old field name
  // matched no column, so this filter was silently a no-op -- every
  // search returned the unfiltered result set rather than erroring.
  if (search) filters.push({ 'payee.name': { $like: `%${search}%` } });
  return filters;
}

const SORT_ORDERS = {
  date_desc: { date: 'desc' },
  date_asc: { date: 'asc' },
  amount_desc: { amount: 'desc' },
  amount_asc: { amount: 'asc' }
};

async function queryTransactions({ limit = 50, offset = 0, sort = 'date_desc', ...filterArgs } = {}) {
  let query = q('transactions').options({ splits: 'none' }).select('*');
  for (const filter of buildTransactionFilters(filterArgs)) {
    query = query.filter(filter);
  }
  query = query.orderBy(SORT_ORDERS[sort] || SORT_ORDERS.date_desc).limit(limit).offset(offset);
  const [{ data }, payees] = await Promise.all([api.runQuery(query), getPayees()]);
  return resolvePayeeNames(data, payees);
}

// Used by CSV export, which needs every matching transaction rather than one
// page — pages through in batches instead of a single arbitrarily large
// limit, so it keeps working correctly as a budget grows past whatever that
// number was. maxRows is a sanity backstop against a runaway loop on a
// filter that somehow never shrinks, not a real-world ceiling.
async function queryAllTransactions(filterArgs = {}, { sort = 'date_desc', pageSize = 1000, maxRows = 100000 } = {}) {
  let query = q('transactions').options({ splits: 'none' }).select('*');
  for (const filter of buildTransactionFilters(filterArgs)) {
    query = query.filter(filter);
  }
  query = query.orderBy(SORT_ORDERS[sort] || SORT_ORDERS.date_desc);

  const all = [];
  let offset = 0;
  while (all.length < maxRows) {
    const { data } = await api.runQuery(query.limit(pageSize).offset(offset));
    all.push(...data);
    if (data.length < pageSize) break;
    offset += pageSize;
  }

  const payees = await getPayees();
  return resolvePayeeNames(all, payees);
}

async function countTransactions(filterArgs = {}) {
  let query = q('transactions').options({ splits: 'none' });
  for (const filter of buildTransactionFilters(filterArgs)) {
    query = query.filter(filter);
  }
  const { data } = await api.runQuery(query.calculate({ $count: '*' }));
  return data || 0;
}

async function getNetWorth() {
  const accounts = await getAccounts();
  const balances = await Promise.all(accounts.map(a => getAccountBalance(a.id)));
  return balances.reduce((sum, b) => sum + b, 0);
}

function currentMonthStr() {
  return new Date().toISOString().slice(0, 7); // "YYYY-MM"
}

// Up to `count` calendar months immediately before `endMonth` (or ending
// at and including it, with excludeEnd: false) that actually have budget
// data -- order doesn't matter to callers, which only average them.
// excludeEnd: true (the default) is for "as of right now": endMonth may
// still be a partial, in-progress month, so it's left out. excludeEnd:
// false is for a past, fully-elapsed month being scored on its own terms
// (a Financial Health trend point), where including that month in its own
// trailing window is correct, not a partial-data risk.
function trailingAvailableMonths(endMonth, availableMonths, count, { excludeEnd = true } = {}) {
  const [y, mo] = endMonth.split('-').map(Number);
  const start = excludeEnd ? 1 : 0;
  const months = [];
  for (let i = start; i < start + count; i++) {
    const d = new Date(y, mo - 1 - i, 1);
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (availableMonths.includes(key)) months.push(key);
  }
  return months;
}

// Calendar-month bounds for a "YYYY-MM" string, clamped to today when the
// requested month is the current one — budgets live in monthly buckets, not
// rolling day windows, so "This Month"/"Last Month" replace what used to be
// an arbitrary "last N days" picker.
function monthDateRange(month) {
  const targetMonth = month || currentMonthStr();
  const [year, mo] = targetMonth.split('-').map(Number);
  const monthStart = new Date(year, mo - 1, 1);
  const naturalMonthEnd = new Date(year, mo, 0);
  const today = new Date();
  const monthEnd = (targetMonth === currentMonthStr() && naturalMonthEnd > today) ? today : naturalMonthEnd;
  return {
    monthStart, monthEnd,
    startStr: monthStart.toISOString().split('T')[0],
    endStr: monthEnd.toISOString().split('T')[0]
  };
}

// An explicit startDate/endDate pair (both "YYYY-MM-DD") takes precedence
// over `month` wherever both could apply, so the dashboard's period picker
// can drive these functions with either a single calendar month or one of
// the multi-month quick-range presets (Last 3/6 Months, Current/Prior Year).
function explicitDateRange(startDate, endDate) {
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  return {
    monthStart: new Date(sy, sm - 1, sd),
    monthEnd: new Date(ey, em - 1, ed),
    startStr: startDate,
    endStr: endDate
  };
}

// Every "YYYY-MM" budget month a date range touches, inclusive of both ends
// — used to sum Actual's per-month budget data (getBudgetMonth) across a
// range wider than one calendar month, since Actual itself has no
// range-based budget query.
function monthsInRange(startDate, endDate) {
  const [sy, sm] = startDate.split('-').map(Number);
  const [ey, em] = endDate.split('-').map(Number);
  const months = [];
  let y = sy, m = sm;
  while (y < ey || (y === ey && m <= em)) {
    months.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return months;
}

async function getSpendByCategory({ month, startDate, endDate } = {}) {
  const { startStr, endStr } = (startDate && endDate) ? explicitDateRange(startDate, endDate) : monthDateRange(month);

  const query = q('transactions').options({ splits: 'none' })
    .filter({ date: { $gte: startStr, $lte: endStr } })
    .filter({ amount: { $lt: 0 } })
    .filter({ category: { $ne: null } })
    .groupBy('category')
    .select(['category', { total: { $sum: '$amount' } }]);
  const { data } = await api.runQuery(query);

  const [categories, categoryGroups] = await Promise.all([getCategories(), getCategoryGroups()]);
  const categoryName = Object.fromEntries(categories.map(c => [c.id, c.name]));
  const groupNameByCategory = buildCategoryGroupMap(categoryGroups);

  return data
    .map(row => ({
      categoryId: row.category,
      name: categoryName[row.category] || 'Unknown',
      groupName: groupNameByCategory.get(row.category) || 'Other',
      total: Math.abs(row.total) / 100
    }))
    .sort((a, b) => b.total - a.total);
}

// Matches Actual's own "N uncategorized transactions" definition — every
// transaction in its own list is unscoped by date, so this is too, rather
// than only ever looking at whatever came in during the current sync.
// Transfers and the automatic starting-balance entry never carry a
// category by design (neither is something to "categorize"), and
// off-budget accounts aren't tracked against a budget at all, so all three
// are excluded rather than counted as needing attention. A split
// transaction's parent/summary row is the same: its own category is always
// null by design (the amount is divided across is_child rows that each
// carry their own real category), so it's excluded the same way a
// transfer is — otherwise every fully-categorized split would falsely
// count as uncategorized forever, which is exactly what Actual's own count
// does not do.
async function getUncategorizedTransactions() {
  const accounts = await getAccounts();
  const onBudgetAccountIds = accounts.filter(a => !a.offbudget).map(a => a.id);

  const query = q('transactions').options({ splits: 'none' })
    .filter({ account: { $oneof: onBudgetAccountIds } })
    .filter({ category: null })
    .filter({ transfer_id: null })
    .filter({ starting_balance_flag: { $ne: true } })
    .filter({ is_parent: { $ne: true } })
    .select('*')
    .orderBy(SORT_ORDERS.date_desc);
  const { data } = await api.runQuery(query);

  const payees = await getPayees();
  return resolvePayeeNames(data, payees);
}

// Actual only exposes the current balance, not a history, so the trend is
// reconstructed by walking backward from the current net worth. When the
// requested month isn't the current one, the anchor is rolled back further
// first — to net worth as of that month's own end — by subtracting
// everything that happened after it.
async function getBalanceTrend({ month, startDate, endDate } = {}) {
  const { monthStart, monthEnd, startStr, endStr } = (startDate && endDate) ? explicitDateRange(startDate, endDate) : monthDateRange(month);
  const currentNetWorth = await getNetWorth();

  const { data: afterTotal } = await api.runQuery(
    q('transactions').options({ splits: 'none' }).filter({ date: { $gt: endStr } }).calculate({ $sum: '$amount' })
  );
  const netWorthAtMonthEndCents = Math.round(currentNetWorth * 100) - (afterTotal || 0);

  const { data: dailyTotals } = await api.runQuery(
    q('transactions').options({ splits: 'none' })
      .filter({ date: { $gte: startStr, $lte: endStr } })
      .groupBy('date')
      .select(['date', { total: { $sum: '$amount' } }])
  );

  const totalsByDate = new Map(dailyTotals.map(d => [d.date, d.total]));
  const totalInRangeCents = dailyTotals.reduce((sum, d) => sum + d.total, 0);

  const numDays = Math.round((monthEnd - monthStart) / 86400000) + 1;
  let runningCents = netWorthAtMonthEndCents - totalInRangeCents;
  const trend = [];
  for (let i = 0; i < numDays; i++) {
    const d = new Date(monthStart);
    d.setDate(d.getDate() + i);
    const dayStr = d.toISOString().split('T')[0];
    runningCents += totalsByDate.get(dayStr) || 0;
    trend.push({ date: dayStr, balance: runningCents / 100 });
  }
  return trend;
}

async function getBudgetMonths() {
  return api.getBudgetMonths();
}

async function getIncomeVsSpend({ month, startDate, endDate } = {}) {
  const availableMonths = await getBudgetMonths();

  if (startDate && endDate) {
    const validMonths = monthsInRange(startDate, endDate).filter(m => availableMonths.includes(m));
    const budgetMonths = await Promise.all(validMonths.map(m => api.getBudgetMonth(m)));
    return {
      income: budgetMonths.reduce((sum, bm) => sum + bm.totalIncome, 0) / 100,
      spend: budgetMonths.reduce((sum, bm) => sum + Math.abs(bm.totalSpent), 0) / 100
    };
  }

  const targetMonth = month || currentMonthStr();
  if (!availableMonths.includes(targetMonth)) {
    return { month: targetMonth, income: 0, spend: 0 };
  }
  const budgetMonth = await api.getBudgetMonth(targetMonth);
  return {
    month: targetMonth,
    income: budgetMonth.totalIncome / 100,
    spend: Math.abs(budgetMonth.totalSpent) / 100
  };
}

// Income/spend/net for the last `months` calendar months, current
// (possibly partial) month included — the sync email's small "Income vs
// Spend" chart, and generic enough for a future dashboard use. One query
// per month via the existing single-month getIncomeVsSpend, same approach
// getCategorySpendTrend already uses at this small a scale.
async function getRecentIncomeVsSpend({ months = 3 } = {}) {
  const now = new Date();
  const monthStrs = Array.from({ length: months }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (months - 1 - i), 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const figures = await Promise.all(monthStrs.map(m => getIncomeVsSpend({ month: m })));
  return monthStrs.map((month, i) => ({
    month, income: figures[i].income, spend: figures[i].spend, net: figures[i].income - figures[i].spend
  }));
}

async function getIncomeVsSpendYTD() {
  const now = new Date();
  const year = now.getFullYear();
  const monthsSoFar = [];
  for (let m = 1; m <= now.getMonth() + 1; m++) {
    monthsSoFar.push(`${year}-${String(m).padStart(2, '0')}`);
  }

  const availableMonths = await getBudgetMonths();
  const validMonths = monthsSoFar.filter(m => availableMonths.includes(m));
  const budgetMonths = await Promise.all(validMonths.map(m => api.getBudgetMonth(m)));

  return {
    income: budgetMonths.reduce((sum, bm) => sum + bm.totalIncome, 0) / 100,
    spend: budgetMonths.reduce((sum, bm) => sum + Math.abs(bm.totalSpent), 0) / 100,
    monthsIncluded: validMonths.length
  };
}

// Pure — split out from getMetricTransactions so "which transactions count
// toward this metric" is unit-testable without a live Actual server.
// Classifies by each transaction's own category.is_income flag rather than
// the transaction's sign, since a refund or correction can carry either
// sign within either bucket. Uncategorized transactions (which includes
// transfers — Actual never assigns those a category) are excluded, the same
// convention this app already uses for spend-by-category aggregation.
function classifyMetricTransactions(transactions, { onBudgetAccountIds, incomeCategoryIds, metric }) {
  return transactions.filter(t => {
    if (!onBudgetAccountIds.has(t.account)) return false;
    if (!t.category) return false;
    const isIncome = incomeCategoryIds.has(t.category);
    return metric === 'income' ? isIncome : !isIncome;
  });
}

// The underlying transactions behind a dashboard Income/Spend figure, so a
// user can verify the number themselves instead of trusting the budget
// engine's own total blindly. Mirrors the budget engine's own definition as
// closely as this app's query layer can: on-budget accounts only,
// categorized transactions only, split by each category's income/expense
// type rather than transaction sign.
async function getMetricTransactions({ metric, month, range, startDate, endDate } = {}) {
  let startStr, endStr;
  if (startDate && endDate) {
    startStr = startDate;
    endStr = endDate;
  } else if (range === 'ytd') {
    const now = new Date();
    startStr = `${now.getFullYear()}-01-01`;
    endStr = now.toISOString().split('T')[0];
  } else {
    ({ startStr, endStr } = monthDateRange(month));
  }

  const [accounts, categories, transactions] = await Promise.all([
    getAccounts(),
    getCategories(),
    queryAllTransactions({ startDate: startStr, endDate: endStr }, { sort: 'date_desc' })
  ]);
  const onBudgetAccountIds = new Set(accounts.filter(a => !a.offbudget).map(a => a.id));
  const incomeCategoryIds = new Set(categories.filter(c => c.is_income).map(c => c.id));
  const categoryName = Object.fromEntries(categories.map(c => [c.id, c.name]));
  const accountName = Object.fromEntries(accounts.map(a => [a.id, a.name]));

  const matching = classifyMetricTransactions(transactions, { onBudgetAccountIds, incomeCategoryIds, metric });
  const rows = matching.map(t => ({
    id: t.id,
    date: t.date,
    payee_name: t.payee_name,
    account: accountName[t.account] || 'Unknown',
    category: categoryName[t.category] || 'Uncategorized',
    amount: t.amount / 100
  }));
  const total = Math.abs(matching.reduce((sum, t) => sum + t.amount, 0) / 100);

  return { transactions: rows, total, count: rows.length, startDate: startStr, endDate: endStr };
}

// FIRE ("Financial Independence, Retire Early") progress: what fraction of
// your target nest egg (annual expenses × 100/withdrawal-rate — the
// standard "4% rule" is withdrawalRatePct=4, i.e. a 25x multiple) your
// current net worth represents, and how many months of compounding at your
// current savings pace would close the gap. There's no way to derive a
// FIRE target from Actual's data alone (it's a personal choice, not
// something transactions can tell you), so annualExpenses is a user-set
// override; left unset, it falls back to your trailing-12-month average
// spend annualized, the same "use real history instead of a guess"
// approach the rest of this app takes.
// Social Security fields are all optional — a real SSA statement gives
// three claiming ages (62, Full Retirement Age, and 70) each with their own
// monthly benefit; ssClaimingChoice picks which one to actually plan
// around. Left unfilled (no birthdate, or the chosen claim's benefit
// amount missing), Social Security is ignored entirely and this behaves
// exactly as it did before — a personal choice this app can't infer, same
// as annualExpenses itself.
//
// Shared by getFireProgress (the Dashboard's lightweight FIRE widget) and
// getRetirementModel (the fuller Retirement Modeling page) so both start
// from the same net worth/income-spend/age/Social Security snapshot instead
// of duplicating this fetch-and-derive logic.
// Trailing N full calendar months (not including the current, still-in-
// progress one) of income/spend, averaged — the "typical pace" baseline
// used both for FIRE's auto-expenses fallback and the Monthly Summary
// email's "typical pace at day X" comparison. Months with no data at all
// (income and spend both 0 — a brand-new install, or a gap) are excluded
// from the average rather than dragging it toward zero.
async function getTrailingAverageIncomeSpend({ months = 12 } = {}) {
  const now = new Date();
  const recentMonths = Array.from({ length: months }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - (i + 1), 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const monthlyFigures = await Promise.all(recentMonths.map(m => getIncomeVsSpend({ month: m })));
  const validMonths = monthlyFigures.filter(m => m.income > 0 || m.spend > 0);
  const avgMonthlyIncome = validMonths.length > 0 ? validMonths.reduce((sum, m) => sum + m.income, 0) / validMonths.length : 0;
  const avgMonthlySpend = validMonths.length > 0 ? validMonths.reduce((sum, m) => sum + m.spend, 0) / validMonths.length : 0;
  return { avgMonthlyIncome, avgMonthlySpend };
}

async function computeFireInputs({
  fireAnnualExpenses, fireWithdrawalRatePct = 4, fireTaxRatePct = 0,
  traditionalAccountIds = [], rothAccountIds = [], fireFilingStatus = 'single',
  birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
} = {}) {
  const accounts = await getAccounts();
  const balances = await Promise.all(accounts.map(async a => ({ id: a.id, balance: await getAccountBalance(a.id) })));
  const netWorth = balances.reduce((sum, b) => sum + b.balance, 0);
  // Independent of Financial Health's Investment tagging -- this is about
  // tax TREATMENT (ordinary-income brackets + RMDs vs. tax-free vs. the
  // legacy flat rate), not whether a balance counts toward the Net Worth
  // Breakdown's "invested" bucket. An account can be both.
  const traditionalBalance = balances.filter(b => traditionalAccountIds.includes(b.id)).reduce((sum, b) => sum + b.balance, 0);
  const rothBalance = balances.filter(b => rothAccountIds.includes(b.id)).reduce((sum, b) => sum + b.balance, 0);
  const taxBuckets = { traditionalBalance, rothBalance, netWorth, filingStatus: fireFilingStatus };

  const { avgMonthlyIncome, avgMonthlySpend } = await getTrailingAverageIncomeSpend({ months: 12 });

  const autoAnnualExpenses = avgMonthlySpend * 12;
  const annualExpenses = fireAnnualExpenses > 0 ? fireAnnualExpenses : autoAnnualExpenses;

  const currentAgeMonths = birthdate ? ageInMonths(birthdate) : null;
  const birthYear = birthdate ? new Date(birthdate).getFullYear() : null;
  const socialSecurity = currentAgeMonths !== null
    ? resolveSocialSecurityClaim({
      claimingChoice: ssClaimingChoice,
      age62MonthlyBenefit: ssAge62MonthlyBenefit,
      fraAgeYears: ssFraAgeYears, fraAgeMonths: ssFraAgeMonths, fraMonthlyBenefit: ssFraMonthlyBenefit,
      age70MonthlyBenefit: ssAge70MonthlyBenefit
    })
    : null;

  const fireNumber = computeFireTargetAtAge({
    ageMonths: currentAgeMonths ?? 0, annualExpenses, withdrawalRatePct: fireWithdrawalRatePct, socialSecurity,
    taxRatePct: fireTaxRatePct, taxBuckets
  });
  const pctReached = fireNumber > 0 ? Math.min((netWorth / fireNumber) * 100, 100) : 0;
  const monthlyContribution = avgMonthlyIncome - avgMonthlySpend;

  return {
    netWorth, annualExpenses, autoAnnualExpenses, currentAgeMonths, birthYear, socialSecurity, fireNumber, pctReached, monthlyContribution,
    traditionalBalance, rothBalance, fireFilingStatus
  };
}

async function getFireProgress({
  fireAnnualExpenses, fireWithdrawalRatePct = 4, fireTaxRatePct = 0, annualReturnRatePct = 7,
  traditionalAccountIds = [], rothAccountIds = [], fireFilingStatus = 'single',
  birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit,
  targetRetirementAge
} = {}) {
  const {
    netWorth, annualExpenses, autoAnnualExpenses, currentAgeMonths, socialSecurity, fireNumber, pctReached, monthlyContribution,
    traditionalBalance, rothBalance
  } = await computeFireInputs({
    fireAnnualExpenses, fireWithdrawalRatePct, fireTaxRatePct, traditionalAccountIds, rothAccountIds, fireFilingStatus,
    birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
  });
  const taxBuckets = { traditionalBalance, rothBalance, netWorth, filingStatus: fireFilingStatus };

  const monthsToFI = monthsToReachFireTarget({
    currentBalance: netWorth, monthlyContribution, annualReturnRate: annualReturnRatePct / 100,
    annualExpenses, withdrawalRatePct: fireWithdrawalRatePct, currentAgeMonths, socialSecurity, taxRatePct: fireTaxRatePct, taxBuckets
  });

  // "Actions needed to hit targets": rather than just projecting forward
  // from the current savings pace (yearsToFI above), this solves backward
  // from a chosen target retirement age for the monthly contribution that
  // would get there — then compares it to what's actually being saved
  // today, so a shortfall reads as a concrete dollar amount to save more
  // (or spend less) instead of just a discouraging FIRE Number.
  // computeFireTargetAtAge is reused at the target age (not today's age) so
  // a still-narrowing Social Security bridge is accounted for the same way
  // the forward projection already does.
  let targetRetirement = null;
  if (currentAgeMonths !== null && targetRetirementAge > 0) {
    const targetAgeMonths = targetRetirementAge * 12;
    const monthsToTarget = targetAgeMonths - currentAgeMonths;
    if (monthsToTarget <= 0) {
      targetRetirement = { targetAge: targetRetirementAge, alreadyPassed: true };
    } else {
      const targetFireNumber = computeFireTargetAtAge({
        ageMonths: targetAgeMonths, annualExpenses, withdrawalRatePct: fireWithdrawalRatePct, socialSecurity, taxRatePct: fireTaxRatePct, taxBuckets
      });
      const required = requiredMonthlyContribution({
        currentBalance: netWorth, targetValue: targetFireNumber, annualReturnRate: annualReturnRatePct / 100, months: monthsToTarget
      });
      targetRetirement = {
        targetAge: targetRetirementAge,
        targetFireNumber,
        monthsToTarget,
        requiredMonthlyContribution: required,
        actualMonthlyContribution: monthlyContribution,
        gap: required - monthlyContribution,
        onTrack: required <= monthlyContribution
      };
    }
  }

  return {
    netWorth, fireNumber, annualExpenses, autoAnnualExpenses,
    usesCustomExpenses: fireAnnualExpenses > 0,
    fireWithdrawalRatePct, pctReached, monthlyContribution,
    yearsToFI: monthsToFI === null ? null : Math.floor(monthsToFI / 12),
    monthsRemainderToFI: monthsToFI === null ? null : monthsToFI % 12,
    // The age you'd actually be when FI is reached, not just how long it
    // takes from today -- needs a birthdate (to know today's age in months)
    // AND a reachable target (monthsToFI isn't null) to mean anything.
    ageAtFI: (currentAgeMonths !== null && monthsToFI !== null)
      ? { years: Math.floor((currentAgeMonths + monthsToFI) / 12), months: (currentAgeMonths + monthsToFI) % 12 }
      : null,
    socialSecurity: socialSecurity ? {
      claimAgeMonths: socialSecurity.claimAgeMonths,
      annualBenefit: socialSecurity.annualBenefit,
      yearsUntilEligible: Math.max(socialSecurity.claimAgeMonths - currentAgeMonths, 0) / 12
    } : null,
    hasBirthdate: currentAgeMonths !== null,
    targetRetirement
  };
}

// The Retirement Modeling page's data: the same target-age goal-seek as
// getFireProgress's targetRetirement, but paired with a chosen (or
// default-to-actual) monthly contribution scenario — the year-by-year
// contribution/interest breakdown behind the page's bar chart
// (buildContributionSeries), the stat tiles it feeds, and a side-by-side
// comparison against staying on the current pace unchanged. Kept separate
// from getFireProgress (still used by the Dashboard's lightweight FIRE
// widget) so that widget's request doesn't pay for computing a chart series
// and comparison it doesn't render.
async function getRetirementModel({
  targetRetirementAge, modeledMonthlyContribution, contributionStopAge, fireAnnualExpenses, fireWithdrawalRatePct = 4, fireTaxRatePct = 0,
  traditionalAccountIds = [], rothAccountIds = [], fireFilingStatus = 'single',
  annualReturnRatePct = 7,
  birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
} = {}) {
  const [
    {
      netWorth, annualExpenses, autoAnnualExpenses, currentAgeMonths, socialSecurity, fireNumber, pctReached, monthlyContribution,
      traditionalBalance, rothBalance
    },
    netWorthHistory
  ] = await Promise.all([
    computeFireInputs({
      fireAnnualExpenses, fireWithdrawalRatePct, fireTaxRatePct, traditionalAccountIds, rothAccountIds, fireFilingStatus,
      birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
    }),
    // For the Pace Check below -- the oldest point in a trailing-12-month
    // reconstruction approximates "net worth a year ago" closely enough for
    // a year-over-year comparison, the same approximation getFinancialHealthHistory
    // already makes elsewhere.
    getMonthlyBalanceHistory({ months: 12 })
  ]);
  const netWorthYearAgo = netWorthHistory.length > 0 ? netWorthHistory[0].balance : null;
  const taxBuckets = { traditionalBalance, rothBalance, netWorth, filingStatus: fireFilingStatus };

  const monthsToFI = monthsToReachFireTarget({
    currentBalance: netWorth, monthlyContribution, annualReturnRate: annualReturnRatePct / 100,
    annualExpenses, withdrawalRatePct: fireWithdrawalRatePct, currentAgeMonths, socialSecurity, taxRatePct: fireTaxRatePct, taxBuckets
  });

  const base = {
    netWorth, fireNumber, annualExpenses, autoAnnualExpenses,
    usesCustomExpenses: fireAnnualExpenses > 0,
    fireWithdrawalRatePct, pctReached, monthlyContribution,
    yearsToFI: monthsToFI === null ? null : Math.floor(monthsToFI / 12),
    monthsRemainderToFI: monthsToFI === null ? null : monthsToFI % 12,
    // Same as getFireProgress's ageAtFI -- the age you'd actually be when FI
    // is reached, not just how long it takes from today.
    ageAtFI: (currentAgeMonths !== null && monthsToFI !== null)
      ? { years: Math.floor((currentAgeMonths + monthsToFI) / 12), months: (currentAgeMonths + monthsToFI) % 12 }
      : null,
    hasBirthdate: currentAgeMonths !== null,
    // The FIRE Number above is always computed at TODAY's age — with Social
    // Security configured, a target at a different (older) age can be a
    // meaningfully different dollar amount, since less of it needs to be
    // self-funded once benefits have started. Surfaced here so the page can
    // explain that explicitly rather than leaving two differently-scoped
    // FIRE Numbers to be silently compared against each other.
    socialSecurity: socialSecurity ? {
      claimAgeMonths: socialSecurity.claimAgeMonths,
      annualBenefit: socialSecurity.annualBenefit
    } : null
  };

  if (currentAgeMonths === null || !(targetRetirementAge > 0)) {
    return { ...base, scenario: null };
  }

  const targetAgeMonths = targetRetirementAge * 12;
  const monthsToTarget = targetAgeMonths - currentAgeMonths;
  if (monthsToTarget <= 0) {
    return { ...base, scenario: { targetAge: targetRetirementAge, alreadyPassed: true } };
  }

  const annualReturnRate = annualReturnRatePct / 100;
  const targetFireNumber = computeFireTargetAtAge({
    ageMonths: targetAgeMonths, annualExpenses, withdrawalRatePct: fireWithdrawalRatePct, socialSecurity, taxRatePct: fireTaxRatePct, taxBuckets
  });
  const required = requiredMonthlyContribution({
    currentBalance: netWorth, targetValue: targetFireNumber, annualReturnRate, months: monthsToTarget
  });
  // Defaults to the actual current pace so a scenario nobody has touched yet
  // just reflects reality, same convention as getFireProgress's targetRetirement.
  const modeled = modeledMonthlyContribution != null ? modeledMonthlyContribution : monthlyContribution;

  // A "what if I stop contributing at age X" what-if, layered on top of the
  // modeled pace above rather than replacing it -- requiredMonthlyContribution
  // still answers "what constant pace gets me there," this answers "does my
  // modeled pace, stopped early, still get me there." null/unset means
  // "never stop" (Infinity months), unchanged from before this existed.
  const contributionStopMonths = contributionStopAge > 0
    ? Math.max(0, contributionStopAge * 12 - currentAgeMonths)
    : Infinity;

  const projectedBalanceAtTarget = projectFutureValueWithStop({
    presentValue: netWorth, monthlyContribution: modeled, contributionStopMonths, annualReturnRate, months: monthsToTarget
  });
  const totalContributions = modeled * Math.min(contributionStopMonths, monthsToTarget);
  const interestEarned = projectedBalanceAtTarget - netWorth - totalContributions;
  const currentPaceProjectedBalanceAtTarget = projectFutureValue({
    presentValue: netWorth, monthlyContribution, annualReturnRate, months: monthsToTarget
  });
  const yearlySeries = buildContributionSeries({
    currentBalance: netWorth, monthlyContribution: modeled, annualReturnRate, totalMonths: monthsToTarget, contributionStopMonths
  }).map(point => ({ ...point, age: (currentAgeMonths + point.months) / 12 }));

  // Year-by-year version of the single requiredMonthlyContribution figure:
  // "how much balance did I need to have at THIS age, given the modeled
  // contribution schedule between now and the target" -- paired with the
  // actual projected balance at that same age (yearlySeries' own balance,
  // reused rather than recomputed) so progress can be checked against it at
  // any point along the way, not just compared once at the very end.
  const needScheduleRaw = buildNeedSchedule({
    targetValue: targetFireNumber, monthlyContribution: modeled, annualReturnRate, totalMonths: monthsToTarget, contributionStopMonths
  });
  const needSchedule = needScheduleRaw.map((point, i) => {
    const projected = yearlySeries[i].balance;
    return {
      months: point.months, age: (currentAgeMonths + point.months) / 12,
      need: point.need, projected, aheadBehind: projected - point.need
    };
  });
  const aheadBehindToday = netWorth - needSchedule[0].need;

  // Independent of any contribution assumption (measured or modeled):
  // compares how much net worth actually grew over the trailing 12 months
  // against how much it needed to grow to stay on the requiredMonthlyContribution
  // trajectory. Net worth already nets out contributions and market returns
  // together, so this sidesteps the whole "can we see payroll-deducted or
  // off-budget contributions" problem the measured monthlyContribution above
  // can't avoid.
  const netWorthPace = netWorthYearAgo === null ? null : computeNetWorthPace({
    netWorthNow: netWorth, netWorthYearAgo, requiredMonthlyContribution: required, annualReturnRate
  });

  return {
    ...base,
    scenario: {
      targetAge: targetRetirementAge, targetFireNumber, monthsToTarget,
      requiredMonthlyContribution: required, actualMonthlyContribution: monthlyContribution,
      gap: required - monthlyContribution, onTrackAtActualPace: required <= monthlyContribution,
      modeledMonthlyContribution: modeled, contributionStopAge: contributionStopAge > 0 ? contributionStopAge : null,
      projectedBalanceAtTarget, totalContributions, interestEarned,
      reachesTargetAtModeledPace: projectedBalanceAtTarget >= targetFireNumber,
      currentPaceProjectedBalanceAtTarget, yearlySeries, netWorthPace,
      needSchedule, aheadBehindToday
    }
  };
}

// The Monte Carlo page's data: a real per-path simulation (src/monteCarlo.js)
// seeded with the same real inputs (net worth, age, Social Security, current
// savings pace) as getFireProgress/getRetirementModel above, plus the
// scenario knobs the page exposes. Unlike those two (which goal-seek a
// single required contribution), this runs the actual random-walk
// simulation and returns full percentile bands by age.
async function getMonteCarloProjection({
  retireAge, allocation = 'moderate', inflationPct = 3.0, withdrawalRatePct = 3.8,
  includeSocialSecurity = false, annualContribution = null, contributionStopAge = null,
  glidepath = false, pensionMonthly = 0, oneTimeExpense = 0, survivor = false, paths = 2000,
  fireAnnualExpenses, fireWithdrawalRatePct = 4, fireTaxRatePct = 0,
  traditionalAccountIds = [], rothAccountIds = [], fireFilingStatus = 'single',
  birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
} = {}) {
  const { netWorth, annualExpenses, currentAgeMonths, birthYear, socialSecurity, monthlyContribution, traditionalBalance, rothBalance } =
    await computeFireInputs({
      fireAnnualExpenses, fireWithdrawalRatePct, traditionalAccountIds, rothAccountIds, fireFilingStatus,
      birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
    });

  if (currentAgeMonths === null) {
    return { hasBirthdate: false, netWorth, result: null };
  }
  const currentAge = Math.floor(currentAgeMonths / 12);
  const resolvedRetireAge = retireAge > currentAge ? retireAge : currentAge + 1;
  // A configured annual contribution scenario overrides the real current
  // pace; a negative actual pace (spending more than earned) floors at 0
  // rather than draining the simulation from year one.
  const resolvedContribution = annualContribution != null ? annualContribution : Math.max(0, monthlyContribution * 12);

  const sharedOpts = {
    startBalance: netWorth, currentAge, retireAge: resolvedRetireAge, annualContribution: resolvedContribution,
    contributionStopAge, allocation, inflationPct, includeSocialSecurity, socialSecurity, glidepath,
    pensionMonthly, oneTimeExpense, survivor, taxRatePct: fireTaxRatePct,
    traditionalBalance, rothBalance, filingStatus: fireFilingStatus, birthYear
  };

  // Your plan's spend need is driven by what you actually track spending
  // (annualExpenses, same figure the FIRE Number uses) rather than a
  // withdrawal-rate share of whatever balance the simulation happens to
  // reach -- see annualExpenses's own doc comment in monteCarlo.js.
  const result = simulateRetirement({ ...sharedOpts, annualExpenses, withdrawalRatePct, paths });

  // "Probability of Success by Withdrawal Rate" deliberately answers a
  // different question than `result` above: "what if I spent a classic
  // safe-withdrawal-rate share of my balance instead of my real tracked
  // spending" -- so every grid cell forces annualExpenses: 0 regardless of
  // whether the main result is using it, including the cell matching the
  // main withdrawalRatePct (which can no longer just reuse result.successPct,
  // since that figure may reflect annualExpenses instead of this rate).
  // The stress test keeps the main result's real spend-need mode, since
  // it's asking "my actual plan, but with a bad start" not an alternate
  // framing.
  const gridPaths = Math.min(paths, 1000);
  const RATE_GRID = [3.0, 3.8, 4.0, 4.5];
  const rateGrid = RATE_GRID.map(rate => ({
    withdrawalRatePct: rate,
    successPct: simulateRetirement({ ...sharedOpts, annualExpenses: 0, withdrawalRatePct: rate, paths: gridPaths }).successPct
  }));
  const stressTest = simulateRetirement({ ...sharedOpts, annualExpenses, withdrawalRatePct, paths: gridPaths, stressFirstYears: 5 });

  return {
    hasBirthdate: true,
    netWorth,
    currentAge,
    monthlyContribution,
    socialSecurity: socialSecurity ? { claimAgeMonths: socialSecurity.claimAgeMonths, annualBenefit: socialSecurity.annualBenefit } : null,
    result,
    rateGrid,
    stressTest: { successPct: stressTest.successPct }
  };
}

const MONTE_CARLO_COMPARE_AGES = [55, 60, 63, 65, 70]; // Social Security's own key milestone dates (see socialSecurity.js)

// The Monte Carlo page's "Compare Scenarios" table: success probability at
// each milestone retirement age, with and without Social Security, holding
// every other scenario knob at its current setting. Calls computeFireInputs
// ONCE (it's the expensive part — several real Actual Budget API round
// trips) and re-runs the cheap, pure-JS simulateRetirement 10 times against
// that same snapshot, instead of re-fetching real data for every cell.
async function getMonteCarloCompare({
  allocation = 'moderate', inflationPct = 3.0, withdrawalRatePct = 3.8,
  annualContribution = null, contributionStopAge = null, glidepath = false, pensionMonthly = 0, oneTimeExpense = 0, survivor = false,
  paths = 1000,
  fireAnnualExpenses, fireWithdrawalRatePct = 4, fireTaxRatePct = 0,
  traditionalAccountIds = [], rothAccountIds = [], fireFilingStatus = 'single',
  birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
} = {}) {
  const { netWorth, annualExpenses, currentAgeMonths, birthYear, socialSecurity, monthlyContribution, traditionalBalance, rothBalance } =
    await computeFireInputs({
      fireAnnualExpenses, fireWithdrawalRatePct, traditionalAccountIds, rothAccountIds, fireFilingStatus,
      birthdate, ssClaimingChoice, ssAge62MonthlyBenefit, ssFraAgeYears, ssFraAgeMonths, ssFraMonthlyBenefit, ssAge70MonthlyBenefit
    });
  if (currentAgeMonths === null) return { hasBirthdate: false, rows: [] };

  const currentAge = Math.floor(currentAgeMonths / 12);
  const resolvedContribution = annualContribution != null ? annualContribution : Math.max(0, monthlyContribution * 12);

  const rows = MONTE_CARLO_COMPARE_AGES.filter(age => age > currentAge).map(age => {
    const runFor = includeSocialSecurity => simulateRetirement({
      startBalance: netWorth, currentAge, retireAge: age, annualContribution: resolvedContribution, contributionStopAge,
      allocation, inflationPct, annualExpenses, withdrawalRatePct, taxRatePct: fireTaxRatePct, includeSocialSecurity, socialSecurity,
      glidepath, pensionMonthly, oneTimeExpense, survivor, paths,
      traditionalBalance, rothBalance, filingStatus: fireFilingStatus, birthYear
    }).successPct;
    return { age, withoutSS: runFor(false), withSS: socialSecurity ? runFor(true) : null };
  });

  return { hasBirthdate: true, rows };
}

// A Spotify-Wrapped-style year-in-review, inspired by actualbudget/wrapped
// (a standalone tool that requires exporting and uploading your budget
// file) — built as a live view against the already-synced data instead,
// since this app is already connected. Income/expenses use the same
// on-budget, category-type classification as getMetricTransactions, for
// consistency with the rest of the app's numbers; the activity stats
// (top payees, busiest day/month, the heatmap) intentionally use every
// transaction in the year regardless of category or on-budget status,
// since those describe real account activity, not the budget totals.
async function getWrappedData({ year } = {}) {
  const y = year || new Date().getFullYear();
  const startStr = `${y}-01-01`;
  const endStr = `${y}-12-31`;

  const [accounts, categories, transactions] = await Promise.all([
    getAccounts(),
    getCategories(),
    queryAllTransactions({ startDate: startStr, endDate: endStr }, { sort: 'date_asc' })
  ]);
  const onBudgetAccountIds = new Set(accounts.filter(a => !a.offbudget).map(a => a.id));
  const incomeCategoryIds = new Set(categories.filter(c => c.is_income).map(c => c.id));
  const categoryName = Object.fromEntries(categories.map(c => [c.id, c.name]));

  const budgetTx = transactions.filter(t => onBudgetAccountIds.has(t.account) && t.category);
  const incomeTx = budgetTx.filter(t => incomeCategoryIds.has(t.category));
  const expenseTx = budgetTx.filter(t => !incomeCategoryIds.has(t.category));

  const income = incomeTx.reduce((sum, t) => sum + t.amount, 0) / 100;
  const expenses = Math.abs(expenseTx.reduce((sum, t) => sum + t.amount, 0)) / 100;

  const categoryTotals = new Map();
  for (const t of expenseTx) {
    const name = categoryName[t.category] || 'Uncategorized';
    categoryTotals.set(name, (categoryTotals.get(name) || 0) + Math.abs(t.amount) / 100);
  }
  const topCategories = [...categoryTotals.entries()]
    .map(([name, total]) => ({ name, total }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 8);

  const payeeTotals = new Map();
  for (const t of expenseTx) {
    const name = t.payee_name || 'Unknown';
    const existing = payeeTotals.get(name) || { total: 0, count: 0 };
    existing.total += Math.abs(t.amount) / 100;
    existing.count += 1;
    payeeTotals.set(name, existing);
  }
  const topPayees = [...payeeTotals.entries()]
    .map(([name, v]) => ({ name, total: v.total, count: v.count }))
    .sort((a, b) => b.total - a.total)
    .slice(0, 8);

  const dayCounts = new Map();
  const monthCounts = new Map();
  for (const t of transactions) {
    dayCounts.set(t.date, (dayCounts.get(t.date) || 0) + 1);
    const month = t.date.slice(0, 7);
    monthCounts.set(month, (monthCounts.get(month) || 0) + 1);
  }
  const dailyHeatmap = [...dayCounts.entries()].map(([date, count]) => ({ date, count }));
  const busiestDay = dailyHeatmap.reduce((best, d) => (!best || d.count > best.count) ? d : best, null);
  const busiestMonthEntry = [...monthCounts.entries()].reduce(
    (best, [month, count]) => (!best || count > best.count) ? { month, count } : best, null
  );

  return {
    year: y, income, expenses,
    topCategories, topPayees,
    totalTransactions: transactions.length,
    busiestDay, busiestMonth: busiestMonthEntry,
    dailyHeatmap
  };
}

// Month-by-month income/spend/net for the Trends page's savings-over-time
// chart. Reuses getIncomeVsSpend's existing per-budget-month figures rather
// than a new query — one call per month via Promise.all, the same tradeoff
// already accepted by getCategorySpendTrend at this "N months" scale.
async function getMonthlySavingsHistory({ months = 12 } = {}) {
  const now = new Date();
  const monthStrs = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    monthStrs.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  const figures = await Promise.all(monthStrs.map(m => getIncomeVsSpend({ month: m })));
  return monthStrs.map((month, i) => ({
    month,
    income: figures[i].income,
    spend: figures[i].spend,
    net: figures[i].income - figures[i].spend
  }));
}

// Everything the Trends page shows: a monthly savings history for the
// chart, a year-over-year income/spend/net comparison (Jan 1 through
// today's month/day, for both years, so it's apples-to-apples rather than
// full-year-so-far vs a full prior year), and two ranked category-delta
// lists (month-over-month, year-over-year) each capped to the categories
// that actually moved the needle in dollars.
async function getTrendsData({ months = 12 } = {}) {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');

  const thisMonthDate = new Date(now.getFullYear(), now.getMonth(), 1);
  const lastMonthDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const thisMonthStr = `${thisMonthDate.getFullYear()}-${pad(thisMonthDate.getMonth() + 1)}`;
  const lastMonthStr = `${lastMonthDate.getFullYear()}-${pad(lastMonthDate.getMonth() + 1)}`;

  const thisYearStart = `${now.getFullYear()}-01-01`;
  const thisYearEnd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const lastYearStart = `${now.getFullYear() - 1}-01-01`;
  const lastYearEnd = `${now.getFullYear() - 1}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;

  const [
    monthlySavings,
    thisYearTotals, lastYearTotals,
    thisMonthCategories, lastMonthCategories,
    thisYearCategories, lastYearCategories
  ] = await Promise.all([
    getMonthlySavingsHistory({ months }),
    getIncomeVsSpend({ startDate: thisYearStart, endDate: thisYearEnd }),
    getIncomeVsSpend({ startDate: lastYearStart, endDate: lastYearEnd }),
    getSpendByCategory({ month: thisMonthStr }),
    getSpendByCategory({ month: lastMonthStr }),
    getSpendByCategory({ startDate: thisYearStart, endDate: thisYearEnd }),
    getSpendByCategory({ startDate: lastYearStart, endDate: lastYearEnd })
  ]);

  return {
    monthlySavings,
    yearOverYear: {
      thisYear: { income: thisYearTotals.income, spend: thisYearTotals.spend, net: thisYearTotals.income - thisYearTotals.spend },
      lastYear: { income: lastYearTotals.income, spend: lastYearTotals.spend, net: lastYearTotals.income - lastYearTotals.spend }
    },
    monthOverMonthCategories: buildCategoryDeltas(thisMonthCategories, lastMonthCategories),
    yearOverYearCategories: buildCategoryDeltas(thisYearCategories, lastYearCategories)
  };
}

// Pure — takes one category object from getBudgetMonth()'s categoryGroups
// (amounts still in cents, spend as a negative sum like transaction amounts)
// and derives the display-ready stats. Exported for unit testing.
// `cat.balance` is Actual's own "leftover" figure (the same number shown in
// its Balance column) — budgeted this month plus anything carried over from
// prior months, minus spent. Determining overBudget/pctUsed from just this
// month's `budgeted` vs `spent` (the old approach) falsely flags a
// sinking-fund category as wildly over budget: a category with a small
// monthly budget that accumulates for a planned large purchase (a home
// renovation, an annual insurance premium) shows a huge spend against a tiny
// monthly figure the moment the purchase happens, even though it was funded
// entirely from savings built up over many months and Actual's own UI shows
// it fully covered (balance stays positive).
// Shared by summarizeBudgetCategory (one category) and
// groupBudgetCategoriesByParent (a whole category group's totals) so both
// derive overBudget/pctUsed the same way.
function computeBudgetStats(spent, remaining) {
  const overBudget = remaining < 0;
  const available = remaining + spent;
  const pctUsed = available > 0 ? Math.round((spent / available) * 100) : (spent > 0 ? 100 : 0);
  return { overBudget, pctUsed };
}

function summarizeBudgetCategory(cat) {
  const budgeted = (cat.budgeted || 0) / 100;
  const spent = Math.abs(cat.spent || 0) / 100;
  const remaining = (cat.balance || 0) / 100;
  const { overBudget, pctUsed } = computeBudgetStats(spent, remaining);
  return {
    categoryId: cat.id,
    name: cat.name,
    groupName: cat.groupName || 'Other',
    budgeted,
    spent,
    remaining,
    pctUsed,
    overBudget
  };
}

// Rolls a flat Spend vs Budget category list (as summarizeBudgetCategory
// produces) up under its parent category group, with a group-level total
// computed the same way a single category's stats are — so e.g. "Groceries"
// and "Restaurants & Out to Eat" can be seen individually AND as one "Food &
// Dining" figure, the same grouping Spend by Category/Trends already use
// applied to this list. Both the dashboard widget and the sync email use
// this so the two never disagree on how a group total is computed.
// `name` duplicates `groupName` deliberately: every consumer that renders
// this group as its own row (the dashboard's renderBudgetRows, the email
// report's renderBudgetGroup) feeds it straight into the same
// per-category row renderer those modules use for an individual category,
// which reads `.name` -- so a group object needs that field itself rather
// than making every consumer remember to map groupName -> name on its own.
// The email report used to do that mapping inline and the dashboard simply
// never did, so its group-total rows rendered with a blank label; fixed
// here, at the one place both consumers share, instead of in either
// consumer separately.
function groupBudgetCategoriesByParent(categories) {
  const groups = new Map();
  for (const cat of categories) {
    const key = cat.groupName || 'Other';
    if (!groups.has(key)) groups.set(key, { name: key, groupName: key, categories: [], budgeted: 0, spent: 0, remaining: 0 });
    const group = groups.get(key);
    group.categories.push(cat);
    group.budgeted += cat.budgeted;
    group.spent += cat.spent;
    group.remaining += cat.remaining;
  }
  return [...groups.values()]
    .map(group => ({ ...group, ...computeBudgetStats(group.spent, group.remaining), categories: group.categories.sort((a, b) => b.spent - a.spent) }))
    .sort((a, b) => b.spent - a.spent);
}

async function getBudgetVsActual({ month, startDate, endDate } = {}) {
  const availableMonths = await getBudgetMonths();

  if (startDate && endDate) {
    const validMonths = monthsInRange(startDate, endDate).filter(m => availableMonths.includes(m));
    if (validMonths.length === 0) return [];
    const budgetMonths = await Promise.all(validMonths.map(m => api.getBudgetMonth(m)));
    // Budgeted/spent are summed per category across every included month,
    // since Actual only exposes budget data one calendar month at a time.
    // balance is NOT summed — it's a running leftover, not a per-month flow,
    // so summing across months would double-count carryover; the last
    // included month's balance already reflects the full rollover history
    // through the end of the range (validMonths is chronologically
    // ascending, and Promise.all preserves that order).
    const merged = new Map();
    for (const bm of budgetMonths) {
      for (const group of bm.categoryGroups) {
        if (group.is_income || group.hidden) continue;
        for (const cat of group.categories) {
          if (cat.hidden) continue;
          const existing = merged.get(cat.id) || { id: cat.id, name: cat.name, groupName: group.name, budgeted: 0, spent: 0, balance: 0 };
          existing.budgeted += cat.budgeted || 0;
          existing.spent += cat.spent || 0;
          existing.balance = cat.balance || 0;
          merged.set(cat.id, existing);
        }
      }
    }
    return [...merged.values()]
      .filter(cat => cat.budgeted || cat.spent)
      .map(summarizeBudgetCategory)
      .sort((a, b) => b.spent - a.spent);
  }

  const targetMonth = month || currentMonthStr();
  if (!availableMonths.includes(targetMonth)) return [];

  const budgetMonth = await api.getBudgetMonth(targetMonth);
  const categories = [];
  for (const group of budgetMonth.categoryGroups) {
    if (group.is_income || group.hidden) continue;
    for (const cat of group.categories) {
      if (cat.hidden) continue;
      if (!cat.budgeted && !cat.spent) continue;
      categories.push(summarizeBudgetCategory({ ...cat, groupName: group.name }));
    }
  }
  return categories.sort((a, b) => b.spent - a.spent);
}

// The Monthly Budget Summary email's data: current-month budget-to-date
// (same summarizeBudgetCategory shape the daily report's Spend vs Budget
// section already uses), real net worth, this month's actual net savings
// so far, and a trailing-average "typical pace" baseline to compare it
// against — no bank sync, no transaction fetch, deliberately lighter than
// syncAndReport.
async function getBudgetSummaryData() {
  const [accounts, budgetVsActual, { avgMonthlyIncome, avgMonthlySpend }] = await Promise.all([
    getAccounts(),
    getBudgetVsActual(),
    getTrailingAverageIncomeSpend({ months: 12 })
  ]);
  const balances = await Promise.all(accounts.map(async a => ({ id: a.id, balance: await getAccountBalance(a.id) })));
  const totalBalance = balances.reduce((sum, b) => sum + b.balance, 0);

  const thisMonth = await getIncomeVsSpend({ month: currentMonthStr() });
  const netSavingsThisMonth = thisMonth.income - thisMonth.spend;
  const typicalMonthlyNet = avgMonthlyIncome - avgMonthlySpend;

  return { totalBalance, budgetVsActual, netSavingsThisMonth, typicalMonthlyNet };
}

// Resolves a month's take-home pay: the configured override when set,
// otherwise that month's real income (same "auto, unless overridden"
// convention fireAnnualExpenses already uses).
async function resolveTakeHomePay({ month, takeHomePayOverride }) {
  if (takeHomePayOverride > 0) return takeHomePayOverride;
  const { income } = await getIncomeVsSpend({ month });
  return income;
}

// The Conscious Spending Plan page's "This Month" data: one month's budget
// classified into the four buckets (src/consciousSpending.js), against
// that month's take-home pay. monthly401kContribution (dollars/month) covers
// payroll-deducted contributions Actual never sees as a transaction — it's
// added on top of the tracked take-home-pay figure (which is itself net of
// that same withholding) and folded into the Investments bucket.
async function getConsciousSpendingMonth({ month, categoryClassification = {}, takeHomePayOverride = null, monthly401kContribution = 0 } = {}) {
  const targetMonth = month || currentMonthStr();
  const [budgetVsActual, baseTakeHomePay] = await Promise.all([
    getBudgetVsActual({ month: targetMonth }),
    resolveTakeHomePay({ month: targetMonth, takeHomePayOverride })
  ]);
  const takeHomePay = baseTakeHomePay + (monthly401kContribution || 0);
  return { month: targetMonth, ...computeMonthBuckets(budgetVsActual, categoryClassification, takeHomePay, monthly401kContribution) };
}

// The Year View: every calendar month in `year` that actually has budget
// data (skips months before Actual was set up and any not yet reached),
// each run through the same computeMonthBuckets, plus a year average per
// bucket (src/consciousSpending.js's computeYearSummary). The same flat
// monthly401kContribution applies to every month — no attempt to detect
// when the year's IRS contribution limit was hit and payroll deductions
// stopped, which would overstate Investments for whichever months that's
// true; deliberately simpler than tracking that, see backlog.md.
async function getConsciousSpendingYear({ year, categoryClassification = {}, takeHomePayOverride = null, monthly401kContribution = 0 } = {}) {
  const months = Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);
  const perMonth = await Promise.all(months.map(async m => {
    const budgetVsActual = await getBudgetVsActual({ month: m });
    if (budgetVsActual.length === 0) return null; // no budget data for this month
    const baseTakeHomePay = await resolveTakeHomePay({ month: m, takeHomePayOverride });
    const takeHomePay = baseTakeHomePay + (monthly401kContribution || 0);
    return { month: m, ...computeMonthBuckets(budgetVsActual, categoryClassification, takeHomePay, monthly401kContribution) };
  }));
  const monthResults = perMonth.filter(Boolean);
  return { year, months: monthResults, yearSummary: computeYearSummary(monthResults) };
}

// Per-category monthly spend for the last `months` calendar months (oldest
// first), used to detect trends like "groceries are creeping up". One query
// per month (rather than a single multi-key groupBy, which the query builder
// doesn't support cleanly) — fine at the "6 months" scale this is meant for.
async function getCategorySpendTrend({ months = 6 } = {}) {
  const [categories, categoryGroups] = await Promise.all([getCategories(), getCategoryGroups()]);
  const categoryName = Object.fromEntries(categories.map(c => [c.id, c.name]));
  const groupNameByCategory = buildCategoryGroupMap(categoryGroups);

  const now = new Date();
  const monthRanges = [];
  for (let i = months - 1; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const start = d.toISOString().slice(0, 10);
    const end = new Date(d.getFullYear(), d.getMonth() + 1, 0).toISOString().slice(0, 10);
    monthRanges.push({ month: d.toISOString().slice(0, 7), start, end });
  }

  const perMonth = await Promise.all(monthRanges.map(async ({ month, start, end }) => {
    const query = q('transactions').options({ splits: 'none' })
      .filter({ date: { $gte: start, $lte: end } })
      .filter({ amount: { $lt: 0 } })
      .filter({ category: { $ne: null } })
      .groupBy('category')
      .select(['category', { total: { $sum: '$amount' } }]);
    const { data } = await api.runQuery(query);
    return { month, totals: Object.fromEntries(data.map(row => [row.category, Math.abs(row.total) / 100])) };
  }));

  const trends = [];
  for (const [categoryId, name] of Object.entries(categoryName)) {
    const monthlyTotals = perMonth.map(({ month, totals }) => ({ month, total: totals[categoryId] || 0 }));
    if (monthlyTotals.every(m => m.total === 0)) continue;
    trends.push({ categoryId, name, groupName: groupNameByCategory.get(categoryId) || 'Other', monthlyTotals });
  }
  return trends;
}

// Compares each category's recent average monthly spend against its current
// budgeted amount (buildBudgetCalibration, insights.js) to flag categories
// that are consistently over- or under-budgeted. Always looks back a full
// 12 months (regardless of the Financial Insights lookback the caller might
// be using for other widgets) so the UI's 3/6/12-month toggle never needs a
// fresh request — buildBudgetCalibration computes all three windows from
// the same data in one pass.
async function getBudgetCalibration() {
  const [categoryTrends, currentBudget] = await Promise.all([
    getCategorySpendTrend({ months: 12 }),
    getBudgetVsActual({ month: currentMonthStr() })
  ]);
  const budgetedByCategory = new Map(currentBudget.map(c => [c.categoryId, c.budgeted]));
  return buildBudgetCalibration(categoryTrends, budgetedByCategory);
}

// The Budget Review page's three questions in one request: are we
// consistently spending more than we earn (computeSustainability over the
// trailing 6 months), does every dollar have a job (computeUnassignedSpend
// against this month's live budget), and which categories' 12-month
// average is drifting from what's budgeted or from a year ago
// (computeCategoryGrid). Reuses getCategorySpendTrend's own real monthly
// spend history — the same data Financial Insights' budget calibration
// above already fetches — rather than a second parallel query path,
// capped to however many months of real history Actual has so a newer
// install never silently averages over months that don't exist.
async function getBudgetReviewData() {
  const availableMonths = await getBudgetMonths();
  const trailingMonths = 12;
  const requestMonths = Math.min(trailingMonths * 2, availableMonths.length);

  const [categoryTrends, currentBudget, monthlySavingsHistory] = await Promise.all([
    getCategorySpendTrend({ months: requestMonths }),
    getBudgetVsActual({ month: currentMonthStr() }),
    getMonthlySavingsHistory({ months: 6 })
  ]);
  const budgetedByCategory = new Map(currentBudget.map(c => [c.categoryId, c.budgeted]));

  return {
    sustainability: computeSustainability(monthlySavingsHistory, { lookbackMonths: 6 }),
    unassigned: computeUnassignedSpend(currentBudget),
    grid: computeCategoryGrid(categoryTrends, budgetedByCategory, { trailingMonths }),
    monthlySavingsHistory
  };
}

// The Budget Review page's Monthly Trends tab: every category's spend in
// the same calendar months this year vs. last year (Jan through the last
// fully-complete month), the same apples-to-apples window the Trends
// page's own Year to Date vs Last Year comparison already uses —
// calendar-aligned months reveal seasonality (a category that always
// spikes in December) that a trailing-12 average can't.
async function getBudgetReviewTrends() {
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  // now.getMonth() is 0-indexed, so it's already "how many complete
  // calendar months have passed this year" (Jan is month 0, so in October
  // -- month 9 -- Jan-Sep, 9 months, are complete).
  const completeMonthCount = now.getMonth();
  const thisYearMonths = Array.from({ length: completeMonthCount }, (_, i) => `${now.getFullYear()}-${pad(i + 1)}`);
  const lastYearMonths = thisYearMonths.map(m => `${now.getFullYear() - 1}-${m.slice(5)}`);

  const availableMonths = await getBudgetMonths();
  const requestMonths = Math.max(Math.min(24, availableMonths.length), thisYearMonths.length);
  const categoryTrends = await getCategorySpendTrend({ months: requestMonths });

  return {
    thisYearMonths, lastYearMonths,
    rows: computeYearOverYearTrends(categoryTrends, thisYearMonths, lastYearMonths)
  };
}

// The Budget Templates page: every non-income, non-hidden category's
// existing #template/#goal directive (parsed from its note via
// budgetTemplates.parseTemplateNote) alongside an estimate of what that
// rule would compute to from data this app already has, this month's live
// budgeted amount, and a trailing 12-month average spend -- so a category's
// template, budget, and real spend sit side by side, which is what tells
// you whether a template needs tweaking rather than just whether it's
// "Applied". Reuses the same real monthly spend history
// (getCategorySpendTrend) and current budget (getBudgetVsActual) Financial
// Insights and Budget Review already fetch, plus this month's income for
// percentage-of-income rules and a name-keyed lookup of every other
// category's own budget/spend for percentage-of-category rules.
// Template types this app has no local basis to estimate (see
// computeTemplateAmount's own comment) -- Actual's own template engine
// can, via api.getCategoryTemplateAmount (added in Actual 26.12.0).
const NO_LOCAL_BASIS_TYPES = new Set(['schedule', 'periodic', 'spend', 'remainder']);

// Real computed amount for one category's template this month, straight
// from Actual's own dry-run template engine -- covers every type
// (Schedule/Periodic/Spend/Remainder included), unlike computeTemplateAmount's
// local heuristic. Cents -> dollars, matching every other budget amount
// this app surfaces. Throws on a template Actual's own engine rejects
// (e.g. a schedule name that no longer exists) -- callers decide how to
// handle that.
async function getCategoryTemplateAmount(categoryId, month) {
  const cents = await api.getCategoryTemplateAmount(month || currentMonthStr(), categoryId);
  return cents / 100;
}

// Triggers Actual's own "Apply Template" action for one category -- the
// same action Actual's own UI's apply button runs -- turning a written
// #template/#goal rule into an actual budgeted amount for `month`.
// Mutates the real budget; throws on any template error.
async function applyCategoryTemplate(categoryId, month) {
  await api.applyCategoryTemplate(month || currentMonthStr(), categoryId);
}

async function getBudgetTemplates() {
  const currentMonth = currentMonthStr();
  const [categories, categoryGroups, currentBudget, categoryTrends, { income }] = await Promise.all([
    getCategories(), getCategoryGroups(), getBudgetVsActual({ month: currentMonth }),
    getCategorySpendTrend({ months: 12 }), getIncomeVsSpend({ month: currentMonth })
  ]);

  const groupNameByCategory = buildCategoryGroupMap(categoryGroups);
  const budgetedByCategory = new Map(currentBudget.map(c => [c.categoryId, c]));
  const trendByCategory = new Map(categoryTrends.map(t => [t.categoryId, t]));
  const categoryLookup = new Map(currentBudget.map(c => [c.name.toLowerCase(), c]));

  const visibleCategories = categories.filter(c => !c.is_income && !c.hidden);
  // api.getNote resolves to a { id, note } row (or null when the category
  // has no note yet), not the note string itself -- pull .note out here so
  // callers below work with plain text.
  const noteRows = await Promise.all(visibleCategories.map(c => api.getNote(c.id)));
  const notes = noteRows.map(row => (row ? row.note : null));
  const parsedList = notes.map(note => parseTemplateNote(note));

  // Ask Actual's own engine for the real amount, but only for the
  // categories whose template type has no local basis -- each call is a
  // live round trip to the server, and a failure for one category (a
  // schedule Actual can't find, say) is caught individually so it can't
  // take down the rest of the page.
  const actualComputedByCategory = new Map();
  await Promise.all(visibleCategories.map(async (cat, i) => {
    const parsed = parsedList[i];
    if (!parsed || !NO_LOCAL_BASIS_TYPES.has(parsed.type)) return;
    try {
      actualComputedByCategory.set(cat.id, await getCategoryTemplateAmount(cat.id, currentMonth));
    } catch (err) {
      logger.warn(`Budget Templates: couldn't get Actual's computed amount for category ${cat.id}: ${err.message}`);
    }
  }));

  const rows = visibleCategories.map((cat, i) => {
    const note = notes[i];
    const parsed = parsedList[i];
    const budget = budgetedByCategory.get(cat.id);
    const trend = trendByCategory.get(cat.id);
    let computed = { computable: false };
    let computedSource = null;
    if (parsed && parsed.type && parsed.type !== 'unknown' && parsed.type !== 'goal') {
      computed = computeTemplateAmount(parsed.type, parsed.fields, {
        monthlyTotals: trend ? trend.monthlyTotals : [],
        income, currentMonth, categoryLookup
      });
      if (computed.computable) {
        computedSource = 'local';
      } else if (actualComputedByCategory.has(cat.id)) {
        computed = { computable: true, amount: actualComputedByCategory.get(cat.id) };
        computedSource = 'actual';
      }
    }
    const monthlyTotals = trend ? trend.monthlyTotals : [];
    const avgSpend = monthlyTotals.length > 0
      ? monthlyTotals.reduce((sum, m) => sum + m.total, 0) / monthlyTotals.length
      : 0;
    return {
      categoryId: cat.id,
      name: cat.name,
      groupName: groupNameByCategory.get(cat.id) || 'Other',
      note: note || '',
      type: parsed ? parsed.type : null,
      fields: parsed ? parsed.fields : {},
      priority: parsed ? parsed.priority : null,
      rawLine: parsed && parsed.type === 'unknown' ? parsed.raw : null,
      computedAmount: computed.computable ? computed.amount : null,
      computable: computed.computable,
      computedSource,
      budgeted: budget ? budget.budgeted : 0,
      avgSpend
    };
  });

  return { month: currentMonth, rows };
}

// Writes a category's template definition. Reads the existing note first
// and splices the new directive in via replaceTemplateInNote, which drops
// any previous #template/#goal line but preserves every other line the
// note already had -- a `null` templateString just removes the directive,
// leaving the rest of the note untouched. Writing only defines the rule --
// see the module header note in budgetTemplates.js -- it does not trigger
// Actual's own apply step.
async function setCategoryTemplate(categoryId, templateString) {
  // api.getNote resolves to a { id, note } row (or null), not the note
  // string itself.
  const currentNoteRow = await api.getNote(categoryId);
  const newNote = replaceTemplateInNote(currentNoteRow ? currentNoteRow.note : null, templateString);
  await api.updateNote(categoryId, newNote);
}

// Rolling-window daily balance reconstruction ending today. Used internally
// by getMonthlyBalanceHistory, which needs one continuous multi-month series
// for the Financial Insights projection rather than a single calendar
// month's worth of days (what the dashboard's getBalanceTrend now returns).
// An optional accountIds filter scopes both the anchor balance and the
// transaction query to just those accounts, so the same reconstruction
// logic can produce a whole-net-worth series or a per-account-group one
// (e.g. just the accounts tagged as investments).
async function getDailyBalanceHistoryForDays(days, { accountIds } = {}) {
  const startDate = new Date();
  startDate.setDate(startDate.getDate() - (days - 1));
  const startStr = startDate.toISOString().split('T')[0];

  const currentBalance = accountIds
    ? (await Promise.all(accountIds.map(id => getAccountBalance(id)))).reduce((sum, b) => sum + b, 0)
    : await getNetWorth();

  let query = q('transactions').options({ splits: 'none' }).filter({ date: { $gte: startStr } });
  if (accountIds) query = query.filter({ account: { $oneof: accountIds } });
  query = query.groupBy('date').select(['date', { total: { $sum: '$amount' } }]);
  const { data: dailyTotals } = await api.runQuery(query);

  const totalsByDate = new Map(dailyTotals.map(d => [d.date, d.total]));
  const totalInRangeCents = dailyTotals.reduce((sum, d) => sum + d.total, 0);

  let runningCents = Math.round(currentBalance * 100) - totalInRangeCents;
  const trend = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + i);
    const dayStr = d.toISOString().split('T')[0];
    runningCents += totalsByDate.get(dayStr) || 0;
    trend.push({ date: dayStr, balance: runningCents / 100 });
  }
  return trend;
}

function monthlyFromDaily(dailyTrend) {
  const byMonth = new Map();
  for (const point of dailyTrend) {
    byMonth.set(point.date.slice(0, 7), point.balance);
  }
  return [...byMonth.entries()].map(([month, balance]) => ({ month, balance }));
}

// One balance snapshot per calendar month (the last available day in each),
// for projecting net worth forward via linear regression instead of
// guessing at a growth rate.
async function getMonthlyBalanceHistory({ months = 6 } = {}) {
  const dailyTrend = await getDailyBalanceHistoryForDays(months * 31);
  return monthlyFromDaily(dailyTrend);
}

// Same reconstruction, scoped to just the manually-tagged investment
// accounts, so the projection can compound only the balance actually
// invested instead of assuming a market return on cash sitting in checking.
async function getMonthlyBalanceHistoryForAccounts(accountIds, { months = 6 } = {}) {
  if (accountIds.length === 0) return [];
  const dailyTrend = await getDailyBalanceHistoryForDays(months * 31, { accountIds });
  return monthlyFromDaily(dailyTrend);
}

async function getFinancialInsights({ months = 6, annualReturnRatePct = 7, investmentAccountIds = [] } = {}) {
  const [categoryTrends, monthlyBalances, investmentMonthlyBalances, budgetCalibration] = await Promise.all([
    getCategorySpendTrend({ months }),
    getMonthlyBalanceHistory({ months }),
    getMonthlyBalanceHistoryForAccounts(investmentAccountIds, { months }),
    getBudgetCalibration()
  ]);

  // liquid = total - investment at each matching month, so liquid +
  // investment always reconciles exactly to the total net worth series.
  const investmentByMonth = new Map(investmentMonthlyBalances.map(m => [m.month, m.balance]));
  const liquidMonthlyBalances = investmentMonthlyBalances.length > 0
    ? monthlyBalances.map(m => ({ month: m.month, balance: m.balance - (investmentByMonth.get(m.month) || 0) }))
    : [];

  return {
    spendingTrends: buildSpendingInsights(categoryTrends),
    balanceProjection: buildBalanceProjection(monthlyBalances, investmentMonthlyBalances, liquidMonthlyBalances, { annualReturnRate: annualReturnRatePct / 100 }),
    usesInvestmentTagging: investmentMonthlyBalances.length > 0,
    budgetCalibration
  };
}

// Combines account balances (which accounts count as liquid savings or
// investments is a user setting, not something Actual's data can tell us —
// it only has names and balances, no checking/savings/investment
// distinction) with recent income/spend to produce the Financial Health
// Check widget's data.
async function getFinancialHealthData({ emergencyFundAccountIds = [], investmentAccountIds = [], liabilityAccountIds = [], targetMonths = 6, targetSavingsPct = 20 } = {}) {
  const accounts = await getAccounts();
  const balances = await Promise.all(accounts.map(async a => ({ id: a.id, balance: await getAccountBalance(a.id) })));

  const liquidBalance = Math.max(
    balances.filter(b => emergencyFundAccountIds.includes(b.id)).reduce((sum, b) => sum + b.balance, 0),
    0
  );
  // Prefer explicit Liability Account tags when set; fall back to "any
  // account with a negative balance" for installs that haven't tagged yet.
  const debtTotal = (liabilityAccountIds.length > 0
    ? balances.filter(b => liabilityAccountIds.includes(b.id))
    : balances
  ).reduce((sum, b) => sum + (b.balance < 0 ? -b.balance : 0), 0);
  const netWorth = balances.reduce((sum, b) => sum + b.balance, 0);
  const investmentBalance = balances.filter(b => investmentAccountIds.includes(b.id)).reduce((sum, b) => sum + b.balance, 0);
  const netWorthBreakdown = computeNetWorthBreakdown({ netWorth, investmentBalance, debtTotal });

  // Averaged over a rolling trailing 12 complete calendar months (capped to
  // however many months of real budget history actually exist, for a newer
  // install), excluding the current, possibly-partial month so checking
  // this on the 2nd of the month doesn't make the emergency fund look
  // artificially huge. 12 months smooths out a single lumpy month (an
  // annual premium, a bonus) that would otherwise swing a shorter average
  // a lot more -- the same trailing-12 convention Budget Review and
  // Financial Insights already use.
  const now = new Date();
  const FINANCIAL_HEALTH_TRAILING_MONTHS = 12;
  const availableMonths = await getBudgetMonths();
  const recentMonths = trailingAvailableMonths(currentMonthStr(), availableMonths, FINANCIAL_HEALTH_TRAILING_MONTHS);
  const monthlyFigures = recentMonths.length > 0 ? await Promise.all(recentMonths.map(m => getIncomeVsSpend({ month: m }))) : [];
  const monthlyIncome = monthlyFigures.length > 0 ? monthlyFigures.reduce((sum, m) => sum + m.income, 0) / monthlyFigures.length : 0;
  const monthlyAvgSpend = monthlyFigures.length > 0 ? monthlyFigures.reduce((sum, m) => sum + m.spend, 0) / monthlyFigures.length : 0;

  // Same trailing 12-month window as the averages above, used to name the
  // single largest expense behind a low savings rate — and, via
  // summarizeBudgetCategory's balance-aware overBudget flag, to distinguish
  // a planned purchase funded from savings (balance stayed positive) from
  // genuine overspending (balance went negative), rather than treating
  // every big expense the same way. getBudgetVsActual's own startDate/
  // endDate branch already caps to whatever availableMonths exist, so this
  // is safe even for an install with less than 12 months of history.
  const rangeStart = new Date(now.getFullYear(), now.getMonth() - FINANCIAL_HEALTH_TRAILING_MONTHS, 1);
  const rangeEnd = new Date(now.getFullYear(), now.getMonth(), 0);
  const pad = n => String(n).padStart(2, '0');
  const topSpendCategories = await getBudgetVsActual({
    startDate: `${rangeStart.getFullYear()}-${pad(rangeStart.getMonth() + 1)}-01`,
    endDate: `${rangeEnd.getFullYear()}-${pad(rangeEnd.getMonth() + 1)}-${pad(rangeEnd.getDate())}`
  });

  const emergencyFund = computeEmergencyFund({ liquidBalance, monthlyAvgSpend, targetMonths });
  const savingsRate = computeSavingsRate({ income: monthlyIncome, spend: monthlyAvgSpend, targetPct: targetSavingsPct });
  const debtLoad = computeDebtLoad({ debtTotal, monthlyIncome });
  const { overall, label } = computeOverallScore({ emergencyFund, savingsRate, debtLoad });
  const recommendations = buildRecommendations({ emergencyFund, savingsRate, debtLoad, topSpendCategories });

  return { overall, label, emergencyFund, savingsRate, debtLoad, recommendations, liquidBalance, monthlyIncome, monthlyAvgSpend, netWorthBreakdown };
}

// Reconstructs the Financial Health score for each of the last `months`
// calendar months, so the widget can show a trend instead of just today's
// snapshot — without persisting anything new. Actual already retains full
// transaction history, and this app already replays it backward to
// reconstruct a balance at any past date (getMonthlyBalanceHistory /
// getMonthlyBalanceHistoryForAccounts); a past month's income/spend is
// always directly queryable too. The one thing that ISN'T historical is
// which accounts are tagged — Actual has no "tagged starting on this date"
// concept, so today's Emergency Fund/Investment/Liability Account tags are
// applied to every past month's balances. That's an approximation ("what
// would my score have been if I'd tagged accounts the way I do today"), not
// a limitation worth building new persisted state to avoid. When no
// Liability Accounts are tagged, "debt" accounts for this trend fall back to
// whichever accounts have a negative balance today — an account that
// carried debt in the past but is paid off now won't show that old debt,
// the same approximation as above. Each point's income/spend are averaged
// over the same rolling trailing-12-month window getFinancialHealthData
// uses for the live score (capped to whatever history exists before that
// point) -- not just that one month's own figures -- so the sparkline's
// last point lines up with the headline score instead of reading far more
// volatile than it.
async function getFinancialHealthHistory({ emergencyFundAccountIds = [], liabilityAccountIds = [], targetMonths = 6, targetSavingsPct = 20, months = 6 } = {}) {
  const accounts = await getAccounts();
  const currentBalances = await Promise.all(accounts.map(async a => ({ id: a.id, balance: await getAccountBalance(a.id) })));
  const debtAccountIds = liabilityAccountIds.length > 0
    ? liabilityAccountIds
    : currentBalances.filter(b => b.balance < 0).map(b => b.id);

  const FINANCIAL_HEALTH_TRAILING_MONTHS = 12;
  const [totalHistory, liquidHistory, debtHistory, availableMonths] = await Promise.all([
    getMonthlyBalanceHistory({ months }),
    getMonthlyBalanceHistoryForAccounts(emergencyFundAccountIds, { months }),
    getMonthlyBalanceHistoryForAccounts(debtAccountIds, { months }),
    getBudgetMonths()
  ]);
  const liquidByMonth = new Map(liquidHistory.map(m => [m.month, m.balance]));
  const debtByMonth = new Map(debtHistory.map(m => [m.month, m.balance]));
  const nowMonth = currentMonthStr();

  // totalHistory's month list is always populated (it doesn't depend on any
  // tagging), so it drives which months appear in the trend. Each trend
  // month's own window includes that month itself (it's already fully
  // elapsed, so there's no partial-data risk) -- except when the trend
  // reaches the real current month, which is excluded from its own window
  // the same way the live score excludes it, keeping the two numerically
  // identical when they overlap.
  const windowsByMonth = new Map(totalHistory.map(({ month }) =>
    [month, trailingAvailableMonths(month, availableMonths, FINANCIAL_HEALTH_TRAILING_MONTHS, { excludeEnd: month === nowMonth })]
  ));
  const neededMonths = [...new Set([].concat(...windowsByMonth.values()))];
  const figuresByMonth = new Map(
    await Promise.all(neededMonths.map(async m => [m, await getIncomeVsSpend({ month: m })]))
  );

  return totalHistory.map(m => {
    const liquidBalance = Math.max(liquidByMonth.get(m.month) || 0, 0);
    const debtTotal = Math.max(-(debtByMonth.get(m.month) || 0), 0);
    const windowFigures = windowsByMonth.get(m.month).map(k => figuresByMonth.get(k));
    const income = windowFigures.length > 0 ? windowFigures.reduce((sum, f) => sum + f.income, 0) / windowFigures.length : 0;
    const spend = windowFigures.length > 0 ? windowFigures.reduce((sum, f) => sum + f.spend, 0) / windowFigures.length : 0;

    const emergencyFund = computeEmergencyFund({ liquidBalance, monthlyAvgSpend: spend, targetMonths });
    const savingsRate = computeSavingsRate({ income, spend, targetPct: targetSavingsPct });
    const debtLoad = computeDebtLoad({ debtTotal, monthlyIncome: income });
    const { overall, label } = computeOverallScore({ emergencyFund, savingsRate, debtLoad });

    return { month: m.month, overall, label, emergencyFundMonths: emergencyFund.months, savingsRatePct: savingsRate.ratePct, debtTotal };
  });
}

// Net Worth page: getMonthlyBalanceHistory() already sums every account
// (assets and liabilities together, since a liability's balance is
// negative), so it's already a month-end *net worth* series with no new
// balance reconstruction needed — this just also breaks out the liability
// portion (same tag-or-fallback convention as getFinancialHealthHistory
// above) so the page can plot assets vs. liabilities, not just the total.
async function getNetWorthHistory({ liabilityAccountIds = [], months = 12 } = {}) {
  const accounts = await getAccounts();
  const currentBalances = await Promise.all(accounts.map(async a => ({ id: a.id, balance: await getAccountBalance(a.id) })));
  const debtAccountIds = liabilityAccountIds.length > 0
    ? liabilityAccountIds
    : currentBalances.filter(b => b.balance < 0).map(b => b.id);

  const [totalHistory, debtHistory] = await Promise.all([
    getMonthlyBalanceHistory({ months }),
    getMonthlyBalanceHistoryForAccounts(debtAccountIds, { months })
  ]);
  const debtByMonth = new Map(debtHistory.map(m => [m.month, m.balance]));

  return totalHistory.map(m => {
    const netWorth = m.balance;
    const liabilities = Math.min(debtByMonth.get(m.month) || 0, 0);
    const assets = netWorth - liabilities;
    return { month: m.month, netWorth, assets, liabilities };
  });
}

// runBankSync() attempts every linked account but its public API only ever
// throws using the *first* account's error, discarding the rest even though
// @actual-app/api persists a bank_sync_status ('ok' or a failure reason) for
// every account it attempted, before that throw happens. Reading it back
// here (rather than reimplementing bank-sync's own account/error handling
// against @actual-app/api's non-public internals) is how syncJob surfaces
// every failing account instead of just the one runBankSync() happened to
// throw about.
async function getBankSyncStatuses() {
  const { data } = await api.runQuery(
    q('accounts').filter({ closed: false }).select(['id', 'name', 'bank_sync_status'])
  );
  return data;
}

module.exports = {
  ensureReady, refreshBudget, getAccounts, getAccountBalance,
  getTransactionsForAccount, getCategories, getCategoryGroups, getPayees, queryTransactions, queryAllTransactions,
  countTransactions, getNetWorth, getSpendByCategory, getUncategorizedTransactions, getBalanceTrend,
  getBudgetMonths, getIncomeVsSpend, getRecentIncomeVsSpend, getIncomeVsSpendYTD, getBudgetVsActual,
  getCategorySpendTrend, getMonthlyBalanceHistory, getFinancialInsights, getBudgetCalibration, getFinancialHealthData, getFinancialHealthHistory,
  getMetricTransactions, getFireProgress, getRetirementModel, getMonteCarloProjection, getMonteCarloCompare, getBudgetSummaryData,
  getConsciousSpendingMonth, getConsciousSpendingYear, getWrappedData, getMonthlySavingsHistory, getTrendsData, getNetWorthHistory,
  getBudgetReviewData, getBudgetReviewTrends, getBudgetTemplates, setCategoryTemplate,
  getCategoryTemplateAmount, applyCategoryTemplate,
  testConnection,
  runBankSync, getBankSyncStatuses, shutdown, isReady,
  // Exported for unit testing (pure functions, no @actual-app/api calls).
  buildTransactionFilters, SORT_ORDERS, summarizeBudgetCategory, groupBudgetCategoriesByParent, resolvePayeeNames, monthDateRange, monthsInRange, classifyMetricTransactions,
  isCorruptedCacheError, purgeLocalCache, buildCategoryGroupMap
};
