const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// getFireProgress needs a live server (api.getAccounts/getAccountBalance/
// getBudgetMonths/getBudgetMonth), stubbed at module-resolution level, same
// technique as actualServiceTemplates.test.js -- checked against the real
// actualService.js wiring, not just insights.js's pure math one layer down.
const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === '@actual-app/api') return request;
  return origResolveFilename.call(this, request, ...args);
};

// 24 months back through next month, so getTrailingAverageIncomeSpend's
// trailing-12-full-months window always finds every month it asks for
// "available", whatever today's real date happens to be when this runs.
function allMonthsAround(centerDate = new Date()) {
  const months = [];
  for (let i = -24; i <= 1; i++) {
    const d = new Date(centerDate.getFullYear(), centerDate.getMonth() + i, 1);
    months.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`);
  }
  return months;
}

function installFakeApi({ balances = [], incomeCents = 500000, spendCents = 300000 } = {}) {
  const fakeApi = {
    getAccounts: async () => balances.map((b, i) => ({ id: `acc${i}`, closed: false })),
    getAccountBalance: async (id) => {
      const idx = Number(id.replace('acc', ''));
      return balances[idx];
    },
    getBudgetMonths: async () => allMonthsAround(),
    getBudgetMonth: async () => ({ totalIncome: incomeCents, totalSpent: -spendCents })
  };
  require.cache['@actual-app/api'] = {
    id: '@actual-app/api', filename: '@actual-app/api', loaded: true, exports: fakeApi
  };
}

function loadActualService() {
  delete require.cache[require.resolve('../src/actualClient')];
  delete require.cache[require.resolve('../src/actualService')];
  return require('../src/actualService');
}

describe('ageInMonths', () => {
  test('whole months between two dates, floored to the completed month', () => {
    installFakeApi();
    const actualService = loadActualService();
    assert.equal(actualService.ageInMonths('1990-06-15', new Date('2020-06-15')), 360);
    // One day short of the birthday month ticking over -- still the prior month.
    assert.equal(actualService.ageInMonths('1990-06-15', new Date('2020-06-14')), 359);
  });

  test('never returns negative (a birthdate in the future floors at 0)', () => {
    installFakeApi();
    const actualService = loadActualService();
    assert.equal(actualService.ageInMonths('2099-01-01', new Date('2026-01-01')), 0);
  });
});

describe('getFireProgress', () => {
  test('without a birthdate, ageAtFI is null', async () => {
    installFakeApi({ balances: [500000 * 100] }); // $500,000 net worth in cents
    const actualService = loadActualService();
    const progress = await actualService.getFireProgress({ fireAnnualExpenses: 40000, fireWithdrawalRatePct: 4 });
    assert.equal(progress.ageAtFI, null);
  });

  test('with a birthdate and a reachable target, ageAtFI reflects today\'s age plus years to FI', async () => {
    // Net worth already at the FIRE number (40000 * 25 = 1,000,000) -> 0
    // months to FI, so ageAtFI should equal today's age exactly.
    installFakeApi({ balances: [1000000 * 100] });
    const actualService = loadActualService();
    const thirtyYearsAgo = new Date();
    thirtyYearsAgo.setFullYear(thirtyYearsAgo.getFullYear() - 30);
    const birthdate = thirtyYearsAgo.toISOString().slice(0, 10);

    const progress = await actualService.getFireProgress({
      fireAnnualExpenses: 40000, fireWithdrawalRatePct: 4, birthdate
    });
    assert.equal(progress.yearsToFI, 0);
    assert.ok(progress.ageAtFI);
    assert.equal(progress.ageAtFI.years, 30);
  });

  test('a birthdate with no reachable target (yearsToFI null) leaves ageAtFI null too', async () => {
    // Zero net worth, income == spend (no monthly contribution) -> the
    // target is never reached, so monthsToReachTarget resolves null.
    installFakeApi({ balances: [0], incomeCents: 300000, spendCents: 300000 });
    const actualService = loadActualService();
    const progress = await actualService.getFireProgress({
      fireAnnualExpenses: 40000, fireWithdrawalRatePct: 4, birthdate: '1990-01-01'
    });
    assert.equal(progress.yearsToFI, null);
    assert.equal(progress.ageAtFI, null);
  });
});
