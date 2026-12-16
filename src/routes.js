const express = require('express');
const fs = require('fs');
const path = require('path');
const { logger, LOG_DIR } = require('./logger');
const { getConfig, saveConfig } = require('./config');
const { syncAndReport, isSyncRunning } = require('./syncJob');
const { applySchedule } = require('./scheduler');
const auth = require('./auth');
const actualService = require('./actualService');
const { sendWebhookReport } = require('./webhookReport');
const { sendSummaryReport, sendWeeklySummaryReport } = require('./summaryJob');

const router = express.Router();
const { requireAdmin } = auth;
const { version } = require('../package.json');

// Public (see PUBLIC_PATHS in auth.js) so the version shows in the footer
// even on the login page, before a session exists. `commit` is the short git
// SHA baked in at image build time (see Dockerfile/publish.yml) — package.json's
// version rarely changes, so it alone can't tell a user whether they've
// actually pulled the latest image; the commit can.
router.get('/api/version', (req, res) => {
  const commit = process.env.GIT_COMMIT ? process.env.GIT_COMMIT.slice(0, 7) : null;
  res.json({ version, commit });
});

// --- Config ---
// actualPassword/emailPass are never sent to the client as plaintext; the
// client only learns whether one is set, and a save only changes it when a
// new non-empty value is submitted (see POST handler below).
router.get('/api/config', (req, res) => {
  const { dashboardPasswordHash, sessionSecret, viewerPasswordHash, actualPassword, emailPass, webhookUrl, ...safeConfig } = getConfig();
  res.json({
    ...safeConfig,
    actualPasswordSet: !!actualPassword, emailPassSet: !!emailPass, webhookUrlSet: !!webhookUrl,
    viewerAccessEnabled: !!viewerPasswordHash,
    role: req.sessionRole
  });
});

router.post('/api/config', requireAdmin, (req, res) => {
  const current = getConfig();
  const updated = {
    ...current,
    ...req.body,
    actualPassword: req.body.actualPassword ? req.body.actualPassword : current.actualPassword,
    emailPass: req.body.emailPass ? req.body.emailPass : current.emailPass,
    webhookUrl: req.body.webhookUrl ? req.body.webhookUrl : current.webhookUrl,
    dashboardPasswordHash: current.dashboardPasswordHash,
    sessionSecret: current.sessionSecret,
    viewerPasswordHash: current.viewerPasswordHash,
    lastSyncAt: current.lastSyncAt,
    lastSyncStatus: current.lastSyncStatus,
    lastSyncError: current.lastSyncError
  };
  saveConfig(updated);
  applySchedule();
  logger.info('Configuration updated via Web Dashboard.');
  res.json({ success: true });
});

router.post('/api/config/test-connection', requireAdmin, async (req, res) => {
  const current = getConfig();
  const actualUrl = req.body.actualUrl || current.actualUrl;
  const actualPassword = req.body.actualPassword || current.actualPassword;
  const syncId = req.body.syncId || current.syncId;

  if (!actualUrl || !actualPassword || !syncId) {
    return res.status(400).json({ error: 'Server URL, password, and Sync ID are all required to test the connection.' });
  }

  try {
    const { accountCount } = await actualService.testConnection({ actualUrl, actualPassword, syncId });
    logger.info(`Connection test succeeded (${accountCount} account(s) found).`);
    res.json({ success: true, accountCount });
  } catch (err) {
    logger.warn('Connection test failed: ' + err.message);
    res.json({ success: false, error: err.message });
  }
});

// Exports the full config, including decrypted secrets — this is a backup
// file the user downloads and stores themselves, not something served to
// the browser UI at rest, so it intentionally differs from GET /api/config's
// redaction. The UI warns the user before download.
router.get('/api/config/export', requireAdmin, (req, res) => {
  const config = getConfig();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', 'attachment; filename="actualbudget-sync-config-backup.json"');
  res.send(JSON.stringify(config, null, 2));
});

router.post('/api/config/import', requireAdmin, (req, res) => {
  const incoming = req.body;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    return res.status(400).json({ error: 'That file does not look like a valid config backup.' });
  }
  saveConfig(incoming);
  applySchedule();
  logger.info('Configuration restored from an imported backup.');
  res.json({ success: true });
});

router.post('/api/config/test-summary-email', requireAdmin, async (req, res) => {
  const current = getConfig();
  if (!current.actualUrl || !current.actualPassword || !current.syncId) {
    return res.status(400).json({ error: 'Actual Budget is not configured yet.' });
  }
  if (!current.emailUser || !current.smtpHost) {
    return res.status(400).json({ error: 'SMTP settings are required to send a test email.' });
  }
  try {
    await sendSummaryReport({ force: true });
    logger.info('Monthly Budget Summary test email sent.');
    res.json({ success: true });
  } catch (err) {
    logger.warn('Monthly Budget Summary test email failed: ' + err.message);
    res.json({ success: false, error: err.message });
  }
});

router.post('/api/config/test-weekly-summary-email', requireAdmin, async (req, res) => {
  const current = getConfig();
  if (!current.actualUrl || !current.actualPassword || !current.syncId) {
    return res.status(400).json({ error: 'Actual Budget is not configured yet.' });
  }
  if (!current.emailUser || !current.smtpHost) {
    return res.status(400).json({ error: 'SMTP settings are required to send a test email.' });
  }
  try {
    await sendWeeklySummaryReport({ force: true });
    logger.info('Weekly Budget Summary test email sent.');
    res.json({ success: true });
  } catch (err) {
    logger.warn('Weekly Budget Summary test email failed: ' + err.message);
    res.json({ success: false, error: err.message });
  }
});

router.post('/api/config/test-webhook', requireAdmin, async (req, res) => {
  const current = getConfig();
  const webhookUrl = req.body.webhookUrl || current.webhookUrl;
  const webhookPlatform = req.body.webhookPlatform || current.webhookPlatform;

  if (!webhookUrl) {
    return res.status(400).json({ error: 'A webhook URL is required to send a test message.' });
  }

  try {
    await sendWebhookReport(
      { webhookUrl, webhookPlatform },
      { added: [], bankSyncIssue: null, totalBalance: 0, publicUrl: current.publicUrl }
    );
    logger.info('Webhook test message sent.');
    res.json({ success: true });
  } catch (err) {
    logger.warn('Webhook test failed: ' + err.message);
    res.json({ success: false, error: err.message });
  }
});

// --- Sync ---
router.post('/api/sync', requireAdmin, (req, res) => {
  logger.info('Manual sync triggered via Web Dashboard.');
  syncAndReport();
  res.json({ success: true, message: 'Sync started' });
});

router.get('/api/sync/status', (req, res) => {
  res.json({ syncing: isSyncRunning() });
});

// Wipes the local synced cache and does a full fresh re-download from the
// real Actual server -- for when the numbers on a report page look wrong
// in a way that was never a thrown error (so the automatic self-heal in
// actualClient.js never triggered): a stale or duplicated local replica
// that's drifted from the server. Awaited directly rather than fire-and-
// forget like /api/sync above, since the admin clicking this wants to
// know it actually finished before trusting the numbers again.
router.post('/api/sync/force-resync', requireAdmin, async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    logger.warn('Force Full Resync triggered via Web Dashboard -- clearing local cache and re-downloading from the server.');
    await actualService.forceFullResync(config);
    res.json({ ok: true });
  } catch (err) {
    logger.error('Force Full Resync failed: ' + err.message);
    res.status(500).json({ error: 'Failed to resync: ' + err.message });
  }
});

// --- Live log streaming (SSE) ---
router.get('/api/logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  const sendLogs = () => {
    const files = fs.readdirSync(LOG_DIR).filter(f => f.startsWith('sync-')).sort().reverse();
    if (files.length > 0) {
      const latestLog = fs.readFileSync(path.join(LOG_DIR, files[0]), 'utf8');
      res.write(`data: ${JSON.stringify(latestLog)}\n\n`);
    }
  };

  sendLogs();
  const interval = setInterval(sendLogs, 2000);
  req.on('close', () => { clearInterval(interval); res.end(); });
});

function requireActualConfigured(req, res) {
  const config = getConfig();
  if (!config.actualUrl || !config.actualPassword || !config.syncId) {
    res.status(400).json({ error: 'Actual Budget is not configured yet.' });
    return null;
  }
  return config;
}

router.get('/api/data/accounts', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const accounts = await actualService.getAccounts({ includeClosed: req.query.includeClosed === 'true' });
    const withBalances = await Promise.all(accounts.map(async acc => ({
      ...acc,
      balance: await actualService.getAccountBalance(acc.id)
    })));
    res.json(withBalances);
  } catch (err) {
    logger.error('Data explorer accounts request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to load accounts.' });
  }
});

router.get('/api/data/summary', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const month = /^\d{4}-\d{2}$/.test(req.query.month) ? req.query.month : undefined;
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate) ? req.query.startDate : undefined;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate) ? req.query.endDate : undefined;
    const [incomeVsSpend, incomeVsSpendYTD, spendByCategory, balanceTrend, budgetVsActual] = await Promise.all([
      actualService.getIncomeVsSpend({ month, startDate, endDate }),
      actualService.getIncomeVsSpendYTD(),
      actualService.getSpendByCategory({ month, startDate, endDate }),
      actualService.getBalanceTrend({ month, startDate, endDate, investmentAccountIds: config.investmentAccountIds || [] }),
      actualService.getBudgetVsActual({ month, startDate, endDate })
    ]);
    // Grouped under each category's parent group (e.g. "Food & Dining"
    // holding Groceries + Restaurants), same as the sync email's Spend vs
    // Budget section, so the two never disagree on how a group total is
    // computed.
    res.json({ incomeVsSpend, incomeVsSpendYTD, spendByCategory, balanceTrend, budgetVsActual: actualService.groupBudgetCategoriesByParent(budgetVsActual) });
  } catch (err) {
    logger.error('Dashboard summary request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to load dashboard summary.' });
  }
});

router.get('/api/data/insights', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 3), 24);
    const annualReturnRatePct = req.query.annualReturnPct !== undefined
      ? Math.min(Math.max(parseFloat(req.query.annualReturnPct), -20), 30)
      : (config.insightsAnnualReturnPct ?? 7);
    const insights = await actualService.getFinancialInsights({ months, annualReturnRatePct, investmentAccountIds: config.investmentAccountIds || [] });
    res.json(insights);
  } catch (err) {
    logger.error('Financial insights request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute financial insights.' });
  }
});

router.get('/api/data/financial-health', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const targetMonths = req.query.targetMonths !== undefined
      ? Math.min(Math.max(parseInt(req.query.targetMonths, 10) || 6, 1), 24)
      : (config.financialHealthTargetMonths ?? 6);
    const targetSavingsPct = req.query.targetSavingsPct !== undefined
      ? Math.min(Math.max(parseFloat(req.query.targetSavingsPct), 0), 100)
      : (config.financialHealthTargetSavingsPct ?? 20);
    const health = await actualService.getFinancialHealthData({
      emergencyFundAccountIds: config.emergencyFundAccountIds || [],
      investmentAccountIds: config.investmentAccountIds || [],
      liabilityAccountIds: config.liabilityAccountIds || [],
      targetMonths, targetSavingsPct
    });
    res.json(health);
  } catch (err) {
    logger.error('Financial health request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute financial health.' });
  }
});

router.get('/api/data/financial-health/history', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const targetMonths = req.query.targetMonths !== undefined
      ? Math.min(Math.max(parseInt(req.query.targetMonths, 10) || 6, 1), 24)
      : (config.financialHealthTargetMonths ?? 6);
    const targetSavingsPct = req.query.targetSavingsPct !== undefined
      ? Math.min(Math.max(parseFloat(req.query.targetSavingsPct), 0), 100)
      : (config.financialHealthTargetSavingsPct ?? 20);
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 6, 3), 24);
    const history = await actualService.getFinancialHealthHistory({
      emergencyFundAccountIds: config.emergencyFundAccountIds || [],
      liabilityAccountIds: config.liabilityAccountIds || [],
      targetMonths, targetSavingsPct, months
    });
    res.json(history);
  } catch (err) {
    logger.error('Financial health history request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute financial health history.' });
  }
});

function csvEscape(value) {
  const str = String(value ?? '');
  return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
}

// Backs the "click a dashboard number to see the underlying transactions"
// drill-down — lets a user verify the Income/Spend figures independently
// instead of just trusting the budget engine's total.
router.get('/api/data/metric-transactions', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const metric = req.query.metric === 'income' ? 'income' : 'spend';
    const range = req.query.range === 'ytd' ? 'ytd' : undefined;
    const month = req.query.month || undefined;
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate) ? req.query.startDate : undefined;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate) ? req.query.endDate : undefined;
    const result = await actualService.getMetricTransactions({ metric, month, range, startDate, endDate });
    res.json(result);
  } catch (err) {
    logger.error('Metric transactions request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute metric transactions.' });
  }
});

router.get('/api/data/metric-transactions/export', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const metric = req.query.metric === 'income' ? 'income' : 'spend';
    const range = req.query.range === 'ytd' ? 'ytd' : undefined;
    const month = req.query.month || undefined;
    const startDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.startDate) ? req.query.startDate : undefined;
    const endDate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.endDate) ? req.query.endDate : undefined;
    const { transactions } = await actualService.getMetricTransactions({ metric, month, range, startDate, endDate });

    const rows = [['Date', 'Account', 'Category', 'Payee', 'Amount']];
    for (const t of transactions) {
      rows.push([t.date, t.account, t.category, t.payee_name || '', t.amount.toFixed(2)]);
    }
    const csv = rows.map(row => row.map(csvEscape).join(',')).join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${metric}-transactions.csv"`);
    res.send(csv);
  } catch (err) {
    logger.error('Metric transactions CSV export failed: ' + err.message);
    res.status(500).json({ error: 'Failed to export metric transactions.' });
  }
});

router.get('/api/data/fire-progress', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const fireAnnualExpenses = req.query.fireAnnualExpenses !== undefined
      ? parseFloat(req.query.fireAnnualExpenses) || 0
      : (config.fireAnnualExpenses || 0);
    const fireWithdrawalRatePct = req.query.fireWithdrawalRatePct !== undefined
      ? Math.min(Math.max(parseFloat(req.query.fireWithdrawalRatePct), 1), 20)
      : (config.fireWithdrawalRatePct ?? 4);
    const birthdate = req.query.birthdate !== undefined
      ? (req.query.birthdate || null)
      : (config.fireBirthdate || null);
    const progress = await actualService.getFireProgress({
      fireAnnualExpenses, fireWithdrawalRatePct, birthdate,
      annualReturnRatePct: config.insightsAnnualReturnPct ?? 7
    });
    res.json(progress);
  } catch (err) {
    logger.error('FIRE progress request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute FIRE progress.' });
  }
});

router.get('/api/data/budget-review', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const data = await actualService.getBudgetReviewData();
    res.json({ ...data, plannedBudget: config.plannedBudget || {} });
  } catch (err) {
    logger.error('Budget Review request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute the Budget Review.' });
  }
});

router.get('/api/data/budget-review/trends', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const data = await actualService.getBudgetReviewTrends();
    res.json(data);
  } catch (err) {
    logger.error('Budget Review trends request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute Budget Review trends.' });
  }
});

// Unlike every other /api/data/* route, Budget Templates forces a fresh
// refreshBudget() (a real downloadBudget() pull from the server) instead
// of the usual ensureReady() no-op. ensureReady only (re)connects once per
// config fingerprint and otherwise serves whatever was already in this
// process's local cache -- fine for data that only changes through this
// app's own sync, but Actual's own UI is an equally normal, frequently
// used place to write a category's #template/#goal note directly, so a
// stale cache here reads as "nothing set" for a template someone just
// added in Actual. The POST route refreshes for the same reason before
// its own read-modify-write splice (setCategoryTemplate) -- otherwise
// saving from a stale cache could silently overwrite a note someone just
// changed in Actual with the stale version this process last saw.
router.get('/api/data/budget-templates', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.refreshBudget(config);
    const data = await actualService.getBudgetTemplates();
    res.json(data);
  } catch (err) {
    logger.error('Budget Templates request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to load Budget Templates.' });
  }
});

router.post('/api/data/budget-templates', requireAdmin, async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  const { categoryId, templateString } = req.body || {};
  if (!categoryId) {
    res.status(400).json({ error: 'categoryId is required.' });
    return;
  }
  try {
    await actualService.refreshBudget(config);
    await actualService.setCategoryTemplate(categoryId, templateString || null);
    res.json({ ok: true });
  } catch (err) {
    logger.error('Budget Templates save failed: ' + err.message);
    res.status(500).json({ error: 'Failed to save the template.' });
  }
});

// Triggers Actual's own "Apply Template" action for one category --
// mutates the real budget (sets that category's budgeted amount for the
// current month to whatever its template computes to), so this is admin-
// only like the save route above. Unlike save, a failure here can be a
// genuinely actionable message from Actual's own engine (e.g. a schedule
// name it can't find), so that message is passed through to the client
// instead of a generic one.
router.post('/api/data/budget-templates/apply', requireAdmin, async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  const { categoryId } = req.body || {};
  if (!categoryId) {
    res.status(400).json({ error: 'categoryId is required.' });
    return;
  }
  try {
    await actualService.refreshBudget(config);
    await actualService.applyCategoryTemplate(categoryId);
    const data = await actualService.getBudgetTemplates();
    res.json({ ok: true, ...data });
  } catch (err) {
    logger.warn('Budget Templates apply failed: ' + err.message);
    res.status(500).json({ error: err.message || 'Failed to apply the template.' });
  }
});

router.get('/api/data/wrapped', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const year = req.query.year ? parseInt(req.query.year, 10) : undefined;
    const wrapped = await actualService.getWrappedData({ year });
    res.json(wrapped);
  } catch (err) {
    logger.error('Wrapped request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute your Wrapped.' });
  }
});

// Net worth history for the chart, plus the Net Savings Over Time section
// (formerly the standalone Trends page's own endpoint, folded in here when
// that page was retired — its month-over-month/year-over-year category
// tables didn't survive, just this savings view).
router.get('/api/data/networth', async (req, res) => {
  const config = requireActualConfigured(req, res);
  if (!config) return;
  try {
    await actualService.ensureReady(config);
    const months = Math.min(Math.max(parseInt(req.query.months, 10) || 12, 3), 24);
    const [history, savings] = await Promise.all([
      actualService.getNetWorthHistory({ liabilityAccountIds: config.liabilityAccountIds || [], months }),
      actualService.getSavingsOverTime({ months })
    ]);
    res.json({ history, ...savings });
  } catch (err) {
    logger.error('Net worth request failed: ' + err.message);
    res.status(500).json({ error: 'Failed to compute net worth history.' });
  }
});

// --- Auth ---
router.get('/api/auth/status', (req, res) => {
  const config = getConfig();
  res.json({ configured: !!config.dashboardPasswordHash });
});

router.post('/api/auth/login', (req, res) => {
  const ip = req.ip;
  if (auth.isLoginLocked(ip)) {
    const minutes = Math.ceil(auth.loginLockRemainingMs(ip) / 60000);
    return res.status(429).json({ error: `Too many failed attempts. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.` });
  }

  const { password } = req.body || {};
  if (!password) return res.status(400).json({ error: 'Password required' });

  const config = getConfig();
  let role = 'admin';

  if (!config.dashboardPasswordHash) {
    config.dashboardPasswordHash = auth.hashPassword(password);
    saveConfig(config);
    logger.info('Dashboard password configured for the first time.');
  } else if (auth.verifyPassword(password, config.dashboardPasswordHash)) {
    role = 'admin';
  } else if (config.viewerPasswordHash && auth.verifyPassword(password, config.viewerPasswordHash)) {
    role = 'viewer';
  } else {
    auth.recordLoginFailure(ip);
    logger.warn(`Failed dashboard login attempt from ${ip}.`);
    return res.status(401).json({ error: 'Invalid password' });
  }

  auth.recordLoginSuccess(ip);
  const expiresAt = Date.now() + auth.SESSION_TTL_MS;
  const token = auth.signSession(config.sessionSecret, expiresAt, role);
  const secureFlag = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${auth.SESSION_COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(auth.SESSION_TTL_MS / 1000)}${secureFlag}`);
  res.json({ success: true, role });
});

router.post('/api/auth/logout', (req, res) => {
  res.setHeader('Set-Cookie', `${auth.SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ success: true });
});

router.get('/api/auth/session', (req, res) => {
  res.json({ role: req.sessionRole });
});

// Sets or clears (empty password) the read-only viewer login. Kept separate
// from POST /api/config so it always requires re-entering a value rather
// than round-tripping a hash through the settings form.
router.post('/api/auth/viewer-password', requireAdmin, (req, res) => {
  const { password } = req.body || {};
  const current = getConfig();
  current.viewerPasswordHash = password ? auth.hashPassword(password) : '';
  saveConfig(current);
  logger.info(password ? 'Read-only viewer access enabled.' : 'Read-only viewer access disabled.');
  res.json({ success: true, enabled: !!password });
});

module.exports = router;
