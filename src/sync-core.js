// Keep automatic rate updates and device-only backup reminders out of cloud changes.
export function sharedData(state) {
  const { lastBackup, theme, ...settings } = state.settings;
  return structuredClone({
    transactions: state.transactions,
    debts: state.debts,
    accounts: state.accounts,
    goals: state.goals,
    settings,
    rates: Object.fromEntries(Object.entries(state.rates).filter(([, rate]) => rate?.manual)),
  });
}

export function hasFinancialData(data) {
  return ['transactions', 'debts', 'accounts', 'goals'].some((key) => data[key]?.length);
}

export function receiptIds(data) {
  return [...new Set([
    ...data.transactions.map((t) => t.receiptId),
    ...data.accounts.flatMap((a) => a.history.map((h) => h.receiptId)),
  ].filter(Boolean))];
}

// Firestore may return map fields in a different order from localStorage.
// Array order is preserved because it controls the order of same-day entries.
export function sameData(a, b) {
  const canonical = (value) => Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]))
      : value;
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

export function canReplaceLocal(local, remote, baseline) {
  const current = sharedData(local);
  return sameData(current, baseline) || sameData(current, remote);
}

// Merge separate installations by stable IDs. Divergent edits to one record
// require human review; silently choosing one could lose an account movement.
export function mergeIndependent(cloud, local) {
  const merged = { ...cloud };
  for (const key of ['transactions', 'debts', 'accounts', 'goals']) {
    const byId = new Map(cloud[key].map((item) => [item.id, item]));
    for (const item of local[key]) {
      const previous = byId.get(item.id);
      if (previous && !sameData(previous, item)) {
        throw new Error(`La misma entrada de ${key} tiene cambios diferentes en los dos dispositivos. Ningún dato fue reemplazado.`);
      }
      if (!previous) byId.set(item.id, item);
    }
    merged[key] = [...byId.values()];
  }
  merged.settings = { ...local.settings, ...cloud.settings,
    customCats: {
      income: [...new Set([...(cloud.settings.customCats?.income || []), ...(local.settings.customCats?.income || [])])],
      expense: [...new Set([...(cloud.settings.customCats?.expense || []), ...(local.settings.customCats?.expense || [])])],
    },
  };
  merged.rates = { ...local.rates, ...cloud.rates };
  return merged;
}
