const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { computeMonthProgress, weekRangeLabel, resolveSummaryRecipients } = require('../src/budgetSummary');

describe('computeMonthProgress', () => {
  test('computes day/days/pct for a 31-day month', () => {
    const p = computeMonthProgress(new Date(2026, 9, 18)); // Oct 18, 2026 (month is 0-indexed)
    assert.equal(p.dayOfMonth, 18);
    assert.equal(p.daysInMonth, 31);
    assert.equal(p.pctMonthElapsed, Math.round((18 / 31) * 100));
    assert.equal(p.monthLabel, 'October 2026');
  });

  test('handles February in a leap year', () => {
    const p = computeMonthProgress(new Date(2028, 1, 29)); // Feb 29, 2028 is a leap day
    assert.equal(p.daysInMonth, 29);
  });

  test('handles February in a non-leap year', () => {
    const p = computeMonthProgress(new Date(2026, 1, 15));
    assert.equal(p.daysInMonth, 28);
  });

  test('100% on the last day of the month', () => {
    const p = computeMonthProgress(new Date(2026, 3, 30)); // April has 30 days
    assert.equal(p.pctMonthElapsed, 100);
  });
});

describe('weekRangeLabel', () => {
  test('spans the trailing 7 days ending on the given date, not a Mon-Sun calendar week', () => {
    assert.equal(weekRangeLabel(new Date(2026, 9, 18)), 'Oct 12 – Oct 18'); // Oct 18, 2026
  });

  test('crosses a month boundary correctly', () => {
    assert.equal(weekRangeLabel(new Date(2026, 9, 3)), 'Sep 27 – Oct 3');
  });

  test('crosses a year boundary correctly', () => {
    assert.equal(weekRangeLabel(new Date(2027, 0, 2)), 'Dec 27 – Jan 2');
  });
});

describe('resolveSummaryRecipients', () => {
  test('weekly uses its own distribution list when one is set', () => {
    const to = resolveSummaryRecipients({ emailTo: 'daily@example.com', weeklySummaryEmailTo: 'weekly@example.com' }, 'weekly');
    assert.equal(to, 'weekly@example.com');
  });

  test('weekly falls back to the shared list when no dedicated one is set', () => {
    const to = resolveSummaryRecipients({ emailTo: 'daily@example.com', weeklySummaryEmailTo: '' }, 'weekly');
    assert.equal(to, 'daily@example.com');
  });

  test('weekly falls back to the shared list when the dedicated field is only whitespace', () => {
    const to = resolveSummaryRecipients({ emailTo: 'daily@example.com', weeklySummaryEmailTo: '   ' }, 'weekly');
    assert.equal(to, 'daily@example.com');
  });

  test('monthly always uses the shared list, even if a weekly list is set', () => {
    const to = resolveSummaryRecipients({ emailTo: 'daily@example.com', weeklySummaryEmailTo: 'weekly@example.com' }, 'monthly');
    assert.equal(to, 'daily@example.com');
  });

  test('handles a missing weeklySummaryEmailTo field entirely', () => {
    const to = resolveSummaryRecipients({ emailTo: 'daily@example.com' }, 'weekly');
    assert.equal(to, 'daily@example.com');
  });
});
