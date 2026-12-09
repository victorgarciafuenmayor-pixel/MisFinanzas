import test from 'node:test';
import assert from 'node:assert/strict';
import { sharedData, canReplaceLocal, mergeIndependent, receiptIds, sameData } from '../src/sync-core.js';
import { defaultState, normalize } from '../src/store.js';

const empty = () => ({
  transactions: [], debts: [], accounts: [], goals: [],
  rates: {}, settings: { theme: 'dark', lastBackup: null, customCats: { income: [], expense: [] } },
});

test('a new device with unchanged data can safely accept a cloud update', () => {
  const local = empty();
  const baseline = sharedData(local);
  const remote = { ...baseline, accounts: [{ id: 'a1', name: 'Ahorro', history: [] }] };
  assert.equal(canReplaceLocal(local, remote, baseline), true);
  local.accounts.push({ id: 'a2', name: 'Efectivo', history: [] });
  assert.equal(canReplaceLocal(local, remote, baseline), false);
});

test('field order changed by Firestore does not create a false conflict', () => {
  const original = defaultState();
  original.accounts.push({ id: 'a1', name: 'Caja', currency: 'USD', balanceMinor: '1000', updatedAt: 1, history: [] });
  const baseline = sharedData(original);
  const reorder = (value) => Array.isArray(value) ? value.map(reorder)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, reorder(value[key])]))
      : value;
  const remote = reorder({ ...baseline, accounts: [...baseline.accounts,
    { id: 'a2', name: 'Tienda', currency: 'USD', balanceMinor: '2000', updatedAt: 2, history: [] }] });
  const local = normalize({ ...original, ...baseline, settings: { ...original.settings, ...baseline.settings } });
  assert.equal(canReplaceLocal(local, remote, reorder(baseline)), true);
  assert.equal(sameData(sharedData(local), reorder(baseline)), true);
  local.accounts[0].balanceMinor = '900';
  assert.equal(canReplaceLocal(local, remote, reorder(baseline)), false);
});

test('separate local records merge without replacing either side', () => {
  const cloud = sharedData(empty());
  cloud.accounts.push({ id: 'a1', history: [{ receiptId: 'r1' }] });
  const local = sharedData(empty());
  local.accounts.push({ id: 'a2', history: [{ receiptId: 'r2' }] });
  const merged = mergeIndependent(cloud, local);
  assert.deepEqual(merged.accounts.map((a) => a.id), ['a1', 'a2']);
  assert.deepEqual(receiptIds(merged), ['r1', 'r2']);
});

test('divergent edits to the same account cannot be silently merged', () => {
  const cloud = sharedData(empty());
  cloud.accounts.push({ id: 'a1', balanceMinor: '100', history: [] });
  const local = sharedData(empty());
  local.accounts.push({ id: 'a1', balanceMinor: '200', history: [] });
  assert.throws(() => mergeIndependent(cloud, local), /cambios diferentes/);
});

test('automatic rate refresh and local backup time do not trigger a cloud change', () => {
  const local = empty();
  const before = sharedData(local);
  local.rates.bcvUsd = { value: '1000', manual: false };
  local.settings.lastBackup = Date.now();
  assert.deepEqual(sharedData(local), before);
});
