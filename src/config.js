const fs = require('fs');
const crypto = require('crypto');
const { encrypt, decrypt } = require('./secretCrypto');

// Path inside the container that maps to the host's ./data folder
const CONFIG_PATH = '/data/config.json';

// Encrypted at rest when CONFIG_ENCRYPTION_KEY is set (see secretCrypto.js).
// Webhook URLs are bearer credentials (anyone holding one can post as this
// integration), so they get the same at-rest treatment as passwords.
const SECRET_FIELDS = ['actualPassword', 'emailPass', 'webhookUrl'];

function defaultConfig() {
  return {
    actualUrl: '', actualPassword: '', syncId: '',
    cronSchedules: ['0 6,12 * * *'], enableEmail: false, emailOnRestart: false,
    smtpHost: '', smtpPort: '465', emailUser: '', emailPass: '', emailTo: '',
    // Reuses the same SMTP credentials/recipients as the daily sync email
    // above — just a separate schedule and separate content (budget-to-date,
    // no transaction detail). Defaults to mid-month (the 15th) since this is
    // a progress check, not an end-of-month recap.
    enableSummaryEmail: false, summaryEmailDayOfMonth: 15, summaryEmailHour: 8,
    // Weekly Summary is the same month-to-date snapshot as the Monthly one
    // above (same buildSummaryReportHtml, just a 'weekly' frequency) — an
    // independent schedule you can run alongside the monthly email, not a
    // replacement for it. weeklySummaryEmailDayOfWeek: 0=Sunday..6=Saturday.
    // weeklySummaryEmailTo is a separate distribution list from the shared
    // emailTo above (e.g. a wider or narrower audience than the daily sync
    // noise warrants) — left blank, Weekly Summary falls back to emailTo.
    enableWeeklySummaryEmail: false, weeklySummaryEmailDayOfWeek: 1, weeklySummaryEmailHour: 8, weeklySummaryEmailTo: '',
    publicUrl: '',
    dashboardPasswordHash: '', sessionSecret: crypto.randomBytes(32).toString('hex'),
    viewerPasswordHash: '',
    dashboardWidgets: { incomeVsSpend: true, incomeVsSpendYTD: true, spendByCategory: true, balanceTrend: true, budgetVsActual: true, insights: true, financialHealth: true, fire: true },
    insightsAnnualReturnPct: 7,
    insightsLookback: '6',
    emergencyFundAccountIds: [], investmentAccountIds: [], liabilityAccountIds: [], financialHealthTargetMonths: 6, financialHealthTargetSavingsPct: 20,
    // SimpleFIN (and other bank-sync providers) report an investment
    // account's real current balance on every sync, but Actual only stores
    // that figure in a separate field it never turns into a transaction --
    // the actual ledger balance this app (and Actual's own budget math)
    // computes from transactions can silently drift from it indefinitely.
    // Opt-in: off by default, and scoped to investmentAccountIds above.
    // investmentReconcileMinDrift is in whole dollars -- below it, a sync
    // skips that account rather than posting an adjustment for a rounding-
    // sized difference.
    enableInvestmentAutoReconcile: false, investmentReconcileMinDrift: 1,
    // Dashboard's FIRE widget: the classic "4% rule" only -- no tax,
    // Social Security, or account-type modeling (that fuller math moved to
    // a separate app; see backlog.md). fireBirthdate is optional and used
    // for exactly one thing: the widget's "age at FI" readout -- left
    // blank, the widget works exactly as if it didn't exist.
    fireAnnualExpenses: null, fireWithdrawalRatePct: 4, fireBirthdate: '',
    // Budget Review's "Planned" column — a per-category monthly figure you're
    // trying out, set directly on that page. Purely a planning aid stored
    // here for convenience across visits; it's never written back to Actual
    // Budget's own category budgets.
    plannedBudget: {},
    emailSections: { balances: true, transactions: true, budgetVsActual: true },
    lastSyncAt: null, lastSyncStatus: null, lastSyncError: null, lastSyncAccountErrors: [],
    // Populated by applySchedule() (scheduler.js) whenever a cron-validation
    // library upgrade tightens its rules and a previously-valid, hand-written
    // Advanced-mode schedule no longer parses -- otherwise that entry is
    // silently skipped (logged, but only to ./logs) and a sync schedule that
    // fired yesterday just stops firing with nothing visible in the
    // dashboard. Cleared the next time every current schedule validates.
    invalidCronSchedules: [],
    webhookEnabled: false, webhookPlatform: 'discord', webhookUrl: ''
  };
}

function getConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const fresh = defaultConfig();
    saveConfig(fresh);
    return fresh;
  }

  const stored = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  if (!stored.sessionSecret) {
    stored.sessionSecret = crypto.randomBytes(32).toString('hex');
    saveConfig(stored);
  }
  // Pre-P44 configs stored a single cron string under `cronSchedule`
  // instead of the `cronSchedules` array multiple sync times now need —
  // migrated once, in place, the first time an old config is read.
  if (!stored.cronSchedules && stored.cronSchedule) {
    stored.cronSchedules = [stored.cronSchedule];
    delete stored.cronSchedule;
    saveConfig(stored);
  }

  const merged = { ...defaultConfig(), ...stored };
  for (const field of SECRET_FIELDS) {
    merged[field] = decrypt(merged[field]);
  }
  return merged;
}

function saveConfig(newConfig) {
  const toWrite = { ...newConfig };
  for (const field of SECRET_FIELDS) {
    toWrite[field] = encrypt(toWrite[field]);
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(toWrite, null, 2));
}

module.exports = { CONFIG_PATH, getConfig, saveConfig, defaultConfig };
