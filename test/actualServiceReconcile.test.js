const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

// reconcileInvestmentBalances needs a live server (api.getAccountBalance,
// api.addTransactions), stubbed at module-resolution level, same technique
// as actualServiceFire.test.js.
const origResolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...args) {
  if (request === '@actual-app/api') return request;
  return origResolveFilename.call(this, request, ...args);
};

function installFakeApi({ ledgerBalances = {}, addTransactionsImpl } = {}) {
  const addedCalls = [];
  const fakeApi = {
    getAccountBalance: async (id) => Math.round((ledgerBalances[id] ?? 0) * 100),
    addTransactions: async (accountId, transactions, opts) => {
      addedCalls.push({ accountId, transactions, opts });
      if (addTransactionsImpl) return addTransactionsImpl(accountId, transactions, opts);
    }
  };
  require.cache['@actual-app/api'] = {
    id: '@actual-app/api', filename: '@actual-app/api', loaded: true, exports: fakeApi
  };
  return addedCalls;
}

function loadActualService() {
  delete require.cache[require.resolve('../src/actualClient')];
  delete require.cache[require.resolve('../src/actualService')];
  return require('../src/actualService');
}

describe('reconcileInvestmentBalances', () => {
  test('posts one adjustment transaction when the synced balance drifted from the ledger', async () => {
    const addedCalls = installFakeApi({ ledgerBalances: { brokerage: 18000 } }); // $18,000 ledger
    const actualService = loadActualService();

    const accounts = [{ id: 'brokerage', name: 'Brokerage', closed: false, balance_current: 2000000 }]; // $20,000 synced (cents)
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['brokerage'], minDriftDollars: 1
    });

    assert.equal(adjustments.length, 1);
    assert.equal(adjustments[0].previousBalance, 18000);
    assert.equal(adjustments[0].newBalance, 20000);
    assert.equal(adjustments[0].adjustment, 2000);

    assert.equal(addedCalls.length, 1);
    assert.equal(addedCalls[0].accountId, 'brokerage');
    assert.equal(addedCalls[0].transactions[0].amount, 200000); // +$2,000 in cents
    assert.equal(addedCalls[0].transactions[0].category, null);
    assert.equal(addedCalls[0].opts.runTransfers, false);
  });

  test('skips an account whose drift is below the configured minimum', async () => {
    const addedCalls = installFakeApi({ ledgerBalances: { brokerage: 19999.50 } });
    const actualService = loadActualService();

    const accounts = [{ id: 'brokerage', name: 'Brokerage', closed: false, balance_current: 2000000 }]; // $0.50 drift
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['brokerage'], minDriftDollars: 1
    });

    assert.equal(adjustments.length, 0);
    assert.equal(addedCalls.length, 0);
  });

  test('skips an account that failed its own bank sync this run, without touching it at all', async () => {
    const addedCalls = installFakeApi({ ledgerBalances: { brokerage: 18000 } });
    const actualService = loadActualService();

    const accounts = [{ id: 'brokerage', name: 'Brokerage', closed: false, balance_current: 2000000 }];
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['brokerage'], minDriftDollars: 1,
      failedAccountIds: new Set(['brokerage'])
    });

    assert.equal(adjustments.length, 0);
    assert.equal(addedCalls.length, 0);
  });

  test('an account never synced by a bank-sync provider (balance_current null) is left alone', async () => {
    const addedCalls = installFakeApi({ ledgerBalances: { manual: 5000 } });
    const actualService = loadActualService();

    const accounts = [{ id: 'manual', name: 'Manual Brokerage', closed: false, balance_current: null }];
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['manual'], minDriftDollars: 1
    });

    assert.equal(adjustments.length, 0);
    assert.equal(addedCalls.length, 0);
  });

  test('one account erroring does not stop the rest from being reconciled', async () => {
    const addedCalls = installFakeApi({
      ledgerBalances: { bad: 10000, good: 5000 },
      addTransactionsImpl: (accountId) => { if (accountId === 'bad') throw new Error('boom'); }
    });
    const actualService = loadActualService();

    const accounts = [
      { id: 'bad', name: 'Flaky Brokerage', closed: false, balance_current: 1100000 },
      { id: 'good', name: 'Reliable Brokerage', closed: false, balance_current: 600000 }
    ];
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['bad', 'good'], minDriftDollars: 1
    });

    // "bad" errored -- no adjustment recorded for it, and nothing thrown.
    assert.equal(adjustments.length, 1);
    assert.equal(adjustments[0].accountId, 'good');
    assert.equal(addedCalls.length, 2); // both were attempted
  });

  test('a closed account is skipped even if tagged Investment', async () => {
    const addedCalls = installFakeApi({ ledgerBalances: { brokerage: 18000 } });
    const actualService = loadActualService();

    const accounts = [{ id: 'brokerage', name: 'Brokerage', closed: true, balance_current: 2000000 }];
    const adjustments = await actualService.reconcileInvestmentBalances({
      accounts, investmentAccountIds: ['brokerage'], minDriftDollars: 1
    });

    assert.equal(adjustments.length, 0);
    assert.equal(addedCalls.length, 0);
  });

  test('no investment accounts configured returns immediately without touching the API', async () => {
    const addedCalls = installFakeApi({});
    const actualService = loadActualService();

    const adjustments = await actualService.reconcileInvestmentBalances({ accounts: [], investmentAccountIds: [] });

    assert.equal(adjustments.length, 0);
    assert.equal(addedCalls.length, 0);
  });
});
