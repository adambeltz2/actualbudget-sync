const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// getInvestmentPerformance needs a live server (api.getAccountBalance,
// api.runQuery's groupBy('date')), stubbed the same way
// actualServiceBalanceTrend.test.js's fake query engine already does --
// reused verbatim here since getDailyBalanceHistoryForDays (what
// getInvestmentPerformance is built on) needs the exact same capabilities.
const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === '@actual-app/api') return request;
  return origResolveFilename.call(this, request, ...args);
};

function matchesFilter(row, field, condition) {
  if (condition && typeof condition === 'object') {
    if ('$oneof' in condition) return condition.$oneof.includes(row[field]);
    if ('$ne' in condition) return row[field] !== condition.$ne;
    if ('$gt' in condition) return row[field] > condition.$gt;
    if ('$gte' in condition) return row[field] >= condition.$gte;
    if ('$lt' in condition) return row[field] < condition.$lt;
    if ('$lte' in condition) return row[field] <= condition.$lte;
  }
  return row[field] === condition;
}

function applyFilters(data, filters) {
  return data.filter(row => filters.every(f => {
    const [field, condition] = Object.entries(f)[0];
    return matchesFilter(row, field, condition);
  }));
}

function installFakeApi({ transactions, balances }) {
  const fakeApi = {
    getAccounts: async () => Object.keys(balances).map(id => ({ id, closed: false })),
    getAccountBalance: async (id) => Math.round((balances[id] || 0) * 100)
  };
  const q = () => {
    const state = { _filters: [], _groupBy: null };
    const chain = {
      options: () => chain,
      filter: (f) => { state._filters.push(f); return chain; },
      groupBy: (field) => { state._groupBy = field; return chain; },
      select: () => chain,
      ...state
    };
    Object.defineProperty(chain, '_filters', { get: () => state._filters });
    Object.defineProperty(chain, '_groupBy', { get: () => state._groupBy });
    return chain;
  };
  fakeApi.runQuery = async (queryState) => {
    const matched = applyFilters(transactions, queryState._filters);
    if (queryState._groupBy === 'date') {
      const byDate = new Map();
      for (const row of matched) byDate.set(row.date, (byDate.get(row.date) || 0) + row.amount);
      return { data: [...byDate.entries()].map(([date, total]) => ({ date, total })) };
    }
    return { data: matched };
  };
  require.cache['@actual-app/api'] = {
    id: '@actual-app/api', filename: '@actual-app/api', loaded: true,
    exports: Object.assign(fakeApi, { q })
  };
}

function loadActualService() {
  delete require.cache[require.resolve('../src/actualClient')];
  delete require.cache[require.resolve('../src/actualService')];
  return require('../src/actualService');
}

function daysAgoStr(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

describe('getInvestmentPerformance', () => {
  test('returns trailing 30/60/90/365-day net change, each window including only its own transactions', () => {
    // Current balance $1,000 = $700 (baseline, 400 days ago -- outside
    // every window) + $100 (200 days ago -- inside 365d only)
    // + $150 (45 days ago -- inside 60d/90d/365d, NOT 30d)
    // + $50 (10 days ago -- inside every window).
    installFakeApi({
      balances: { brokerage: 1000 },
      // Transaction amounts are in cents (matching Actual's real data
      // model, same convention getDailyBalanceHistoryForDays assumes).
      transactions: [
        { account: 'brokerage', date: daysAgoStr(400), amount: 70000 },
        { account: 'brokerage', date: daysAgoStr(200), amount: 10000 },
        { account: 'brokerage', date: daysAgoStr(45), amount: 15000 },
        { account: 'brokerage', date: daysAgoStr(10), amount: 5000 }
      ]
    });
    const actualService = loadActualService();

    return actualService.getInvestmentPerformance({ investmentAccountIds: ['brokerage'] }).then(stats => {
      const byLabel = Object.fromEntries(stats.map(s => [s.label, s.net]));
      assert.equal(stats.length, 4);
      assert.ok(Math.abs(byLabel['30 Days'] - 50) < 0.02);
      assert.ok(Math.abs(byLabel['60 Days'] - 200) < 0.02);
      assert.ok(Math.abs(byLabel['90 Days'] - 200) < 0.02);
      assert.ok(Math.abs(byLabel['1 Year'] - 300) < 0.02);
    });
  });

  test('no investment accounts configured returns an empty list without touching the API', async () => {
    installFakeApi({ balances: {}, transactions: [] });
    const actualService = loadActualService();
    const stats = await actualService.getInvestmentPerformance({ investmentAccountIds: [] });
    assert.deepEqual(stats, []);
  });
});
