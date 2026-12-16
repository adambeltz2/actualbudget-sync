const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// getBalanceTrend calls into @actual-app/api, which requires a live server
// connection -- same module-resolution stub technique as
// actualServiceUncategorized.test.js. This fake query engine actually
// applies filters/groupBy/calculate to fixture data (rather than ignoring
// them), since the cash/investment split depends on the account-scoped
// query producing the right subset.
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
    const state = { _filters: [], _groupBy: null, _calculate: null };
    const chain = {
      options: () => chain,
      filter: (f) => { state._filters.push(f); return chain; },
      groupBy: (field) => { state._groupBy = field; return chain; },
      select: () => chain,
      calculate: (c) => { state._calculate = c; return chain; },
      ...state
    };
    // Re-bind so each chained call sees the latest state object (the
    // uncategorized-transactions stub's simpler version doesn't need
    // this since it never groups/calculates).
    Object.defineProperty(chain, '_filters', { get: () => state._filters });
    Object.defineProperty(chain, '_groupBy', { get: () => state._groupBy });
    Object.defineProperty(chain, '_calculate', { get: () => state._calculate });
    return chain;
  };
  fakeApi.runQuery = async (queryState) => {
    const matched = applyFilters(transactions, queryState._filters);
    if (queryState._calculate) {
      const total = matched.reduce((sum, r) => sum + r.amount, 0);
      return { data: matched.length > 0 ? total : null };
    }
    if (queryState._groupBy === 'date') {
      const byDate = new Map();
      for (const row of matched) {
        byDate.set(row.date, (byDate.get(row.date) || 0) + row.amount);
      }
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

describe('getBalanceTrend', () => {
  test('without investmentAccountIds, returns the same {date, balance} shape as before', async () => {
    installFakeApi({
      balances: { checking: 1000, savings: 500 },
      transactions: [
        { account: 'checking', date: '2026-10-05', amount: -10000 } // -$100 on day 5
      ]
    });
    const actualService = loadActualService();
    const trend = await actualService.getBalanceTrend({ startDate: '2026-10-01', endDate: '2026-10-07' });
    assert.ok(trend.every(p => p.cashBalance === undefined && p.investmentBalance === undefined));
    // Current total balance is $1500; day 5 had a -$100 transaction, so
    // day 1-4 should sit $100 higher than day 5 onward.
    assert.equal(trend[0].balance, 1600);
    assert.equal(trend[6].balance, 1500);
  });

  test('splits cash vs investment, and a transfer between them nets to ~$0 on the combined total', async () => {
    // $500 moves from Checking into Brokerage on day 3 -- two legs of the
    // same transfer. Combined net worth is unaffected on any day; the
    // split should show Cash drop by $500 and Investments rise by $500
    // on that same day.
    installFakeApi({
      balances: { checking: 1000, brokerage: 2000 },
      transactions: [
        { account: 'checking', date: '2026-10-03', amount: -50000 },
        { account: 'brokerage', date: '2026-10-03', amount: 50000 }
      ]
    });
    const actualService = loadActualService();
    const trend = await actualService.getBalanceTrend({
      startDate: '2026-10-01', endDate: '2026-10-05', investmentAccountIds: ['brokerage']
    });

    const day1 = trend.find(p => p.date === '2026-10-01');
    const day3 = trend.find(p => p.date === '2026-10-03');
    const day5 = trend.find(p => p.date === '2026-10-05');

    // Before the transfer: cash $1500, investments $1500.
    assert.equal(day1.cashBalance, 1500);
    assert.equal(day1.investmentBalance, 1500);
    // After the transfer: cash $1000, investments $2000 (today's actual values).
    assert.equal(day5.cashBalance, 1000);
    assert.equal(day5.investmentBalance, 2000);
    // The combined total line never moves -- same net worth before and after.
    assert.equal(day1.balance, day3.balance);
    assert.equal(day3.balance, day5.balance);
  });

  test('no investment accounts tagged (empty array) behaves exactly like omitting the option', async () => {
    installFakeApi({ balances: { checking: 300 }, transactions: [] });
    const actualService = loadActualService();
    const trend = await actualService.getBalanceTrend({ startDate: '2026-10-01', endDate: '2026-10-02', investmentAccountIds: [] });
    assert.ok(trend.every(p => p.cashBalance === undefined));
  });
});
