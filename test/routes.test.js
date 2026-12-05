const { test, describe, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

// routes.js's query-string parsing/clamping/config-fallback logic
// (fire-progress) had no direct test coverage -- every other test
// exercises the pure functions one layer down. Stubs src/config.js
// (hardcoded /data/config.json, no override -- same require.cache technique
// syncJob.test.js already established) and src/actualService.js (so we can
// capture exactly what params the route computed and handed it, without
// running the real @actual-app/api-backed logic at all -- that's already
// covered by actualService's own test files).
//
// requireAuth (session/login) is applied in index.js, not inside routes.js
// itself, so mounting the router alone in a bare Express app exercises the
// real route handlers with no auth layer to route around.

function installFakeConfig(config) {
  const resolved = require.resolve('../src/config');
  require.cache[resolved] = {
    id: resolved, filename: resolved, loaded: true,
    exports: { getConfig: () => config, saveConfig: () => {} }
  };
}

function installFakeActualService() {
  const calls = {};
  const resolved = require.resolve('../src/actualService');
  const fake = {
    ensureReady: async () => {},
    getFireProgress: async (params) => { calls.getFireProgress = params; return { ok: true }; }
  };
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: fake };
  return calls;
}

const BASE_CONFIG = {
  actualUrl: 'https://example.com', actualPassword: 'pw', syncId: 'sync-1',
  fireAnnualExpenses: 40000, fireWithdrawalRatePct: 4,
  insightsAnnualReturnPct: 7
};

// Fresh app + fresh routes.js require per test, so each test's fakes are
// picked up cleanly (routes.js captures actualService/config at require time).
function freshApp(config) {
  installFakeConfig(config);
  const calls = installFakeActualService();
  delete require.cache[require.resolve('../src/routes')];
  const routes = require('../src/routes');
  const app = express();
  app.use(express.json());
  app.use(routes);
  return { app, calls };
}

async function withServer(app, fn) {
  const server = app.listen(0);
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

after(() => {
  // Leave the real modules in place for any test file that runs after this
  // one in the same process.
  delete require.cache[require.resolve('../src/config')];
  delete require.cache[require.resolve('../src/actualService')];
  delete require.cache[require.resolve('../src/routes')];
});

describe('GET /api/data/fire-progress', () => {
  test('400s when Actual Budget is not configured', async () => {
    const { app } = freshApp({ ...BASE_CONFIG, actualUrl: '' });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/fire-progress`);
      assert.equal(res.status, 400);
    });
  });

  test('with no query params, every value falls back to config', async () => {
    const { app, calls } = freshApp(BASE_CONFIG);
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/fire-progress`);
      assert.equal(res.status, 200);
      assert.equal(calls.getFireProgress.fireAnnualExpenses, 40000);
      assert.equal(calls.getFireProgress.fireWithdrawalRatePct, 4);
      assert.equal(calls.getFireProgress.annualReturnRatePct, 7);
    });
  });

  test('query params override config values', async () => {
    const { app, calls } = freshApp(BASE_CONFIG);
    await withServer(app, async (base) => {
      await fetch(`${base}/api/data/fire-progress?fireAnnualExpenses=55000&fireWithdrawalRatePct=3.5`);
      assert.equal(calls.getFireProgress.fireAnnualExpenses, 55000);
      assert.equal(calls.getFireProgress.fireWithdrawalRatePct, 3.5);
    });
  });

  test('fireWithdrawalRatePct is clamped to [1, 20]', async () => {
    const { app, calls } = freshApp(BASE_CONFIG);
    await withServer(app, async (base) => {
      await fetch(`${base}/api/data/fire-progress?fireWithdrawalRatePct=0.1`);
      assert.equal(calls.getFireProgress.fireWithdrawalRatePct, 1);
      await fetch(`${base}/api/data/fire-progress?fireWithdrawalRatePct=99`);
      assert.equal(calls.getFireProgress.fireWithdrawalRatePct, 20);
    });
  });

  test('birthdate falls back to config when omitted, and an empty query value means no birthdate', async () => {
    const { app, calls } = freshApp({ ...BASE_CONFIG, fireBirthdate: '1985-05-01' });
    await withServer(app, async (base) => {
      await fetch(`${base}/api/data/fire-progress`);
      assert.equal(calls.getFireProgress.birthdate, '1985-05-01');
      await fetch(`${base}/api/data/fire-progress?birthdate=`);
      assert.equal(calls.getFireProgress.birthdate, null);
      await fetch(`${base}/api/data/fire-progress?birthdate=1990-01-01`);
      assert.equal(calls.getFireProgress.birthdate, '1990-01-01');
    });
  });
});

// Budget Templates' apply route is admin-only, so this needs a session
// role injected ahead of routes.js -- the fire-progress tests above never
// exercise an admin route and so never needed one. Its own freshApp
// variant stubs refreshBudget/applyCategoryTemplate/getBudgetTemplates
// instead of getFireProgress above.
function installFakeActualServiceForApply({ applyCategoryTemplate, getBudgetTemplates, forceFullResync } = {}) {
  const calls = {};
  const resolved = require.resolve('../src/actualService');
  const fake = {
    refreshBudget: async () => {},
    applyCategoryTemplate: async (categoryId) => {
      calls.applyCategoryTemplate = categoryId;
      if (applyCategoryTemplate) await applyCategoryTemplate(categoryId);
    },
    getBudgetTemplates: async () => (getBudgetTemplates ? getBudgetTemplates() : { month: '2026-12', rows: [] }),
    forceFullResync: async (config) => {
      calls.forceFullResync = config;
      if (forceFullResync) await forceFullResync(config);
    }
  };
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: fake };
  return calls;
}

function freshAppWithRole(config, role, fakeOverrides) {
  installFakeConfig(config);
  const calls = installFakeActualServiceForApply(fakeOverrides);
  delete require.cache[require.resolve('../src/routes')];
  const routes = require('../src/routes');
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.sessionRole = role; next(); });
  app.use(routes);
  return { app, calls };
}

describe('POST /api/data/budget-templates/apply', () => {
  test('403s for a non-admin session', async () => {
    const { app } = freshAppWithRole(BASE_CONFIG, 'viewer');
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/budget-templates/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ categoryId: 'cat1' })
      });
      assert.equal(res.status, 403);
    });
  });

  test('400s when categoryId is missing', async () => {
    const { app } = freshAppWithRole(BASE_CONFIG, 'admin');
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/budget-templates/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({})
      });
      assert.equal(res.status, 400);
    });
  });

  test('applies the template and returns the refreshed rows for an admin session', async () => {
    const { app, calls } = freshAppWithRole(BASE_CONFIG, 'admin', {
      getBudgetTemplates: () => ({ month: '2026-12', rows: [{ categoryId: 'cat1', computable: true }] })
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/budget-templates/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ categoryId: 'cat1' })
      });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.ok, true);
      assert.equal(data.rows[0].categoryId, 'cat1');
      assert.equal(calls.applyCategoryTemplate, 'cat1');
    });
  });

  test('passes Actual\'s own error message through to the client', async () => {
    const { app } = freshAppWithRole(BASE_CONFIG, 'admin', {
      applyCategoryTemplate: async () => { throw new Error('budget-apply-category-template: schedule not found'); }
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/data/budget-templates/apply`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ categoryId: 'cat1' })
      });
      const data = await res.json();
      assert.equal(res.status, 500);
      assert.match(data.error, /schedule not found/);
    });
  });
});

describe('POST /api/sync/force-resync', () => {
  test('403s for a non-admin session', async () => {
    const { app } = freshAppWithRole(BASE_CONFIG, 'viewer');
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/sync/force-resync`, { method: 'POST' });
      assert.equal(res.status, 403);
    });
  });

  test('400s when Actual Budget is not configured', async () => {
    const { app } = freshAppWithRole({ ...BASE_CONFIG, actualUrl: '' }, 'admin');
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/sync/force-resync`, { method: 'POST' });
      assert.equal(res.status, 400);
    });
  });

  test('wipes and re-downloads the cache for an admin session', async () => {
    const { app, calls } = freshAppWithRole(BASE_CONFIG, 'admin');
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/sync/force-resync`, { method: 'POST' });
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.ok, true);
      assert.ok(calls.forceFullResync);
    });
  });

  test('surfaces a resync failure to the client', async () => {
    const { app } = freshAppWithRole(BASE_CONFIG, 'admin', {
      forceFullResync: async () => { throw new Error('connection refused'); }
    });
    await withServer(app, async (base) => {
      const res = await fetch(`${base}/api/sync/force-resync`, { method: 'POST' });
      const data = await res.json();
      assert.equal(res.status, 500);
      assert.match(data.error, /connection refused/);
    });
  });
});
