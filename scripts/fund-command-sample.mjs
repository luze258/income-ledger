// Used by the opt-in Rust round trip. No browser profile, user database or HTTP listener.
import { createServer } from 'vite';
const vite = await createServer({
  configFile: false,
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null },
  optimizeDeps: { noDiscovery: true, include: [] },
});
try {
  const tx = await vite.ssrLoadModule('/src/funds/transactions.ts');
  const store = await vite.ssrLoadModule('/src/storage.ts');
  const { single, sale, stock } = await vite.ssrLoadModule('/src/funds/fixtures.test-support.ts');
  const { sell, receive, reverseReceipt, returnedStock, mergeRows } =
    await vite.ssrLoadModule('/src/orders.ts');
  const { cashLedger } = await vite.ssrLoadModule('/src/funds/cash.ts');
  const data = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k) => data.get(k) ?? null,
      setItem: (k, v) => data.set(k, v),
      removeItem: (k) => data.delete(k),
    },
  });
  let s = await store.initializeStorage();
  const steps = [];
  async function save(cmd) {
    const { snapshot } = await store.commitFundTransaction(cmd);
    const op = snapshot.fundOperations[snapshot.fundOperations.length - 1];
    const change = {
      ...cmd.changes,
      epoch: cmd.request.epoch,
      expectedVersion: cmd.request.expectedVersion,
      book: { ...cmd.book, fundOperations: [op] },
    };
    steps.push({ change, cash: cashLedger(snapshot).balanceCents });
    s = snapshot;
  }
  const date = '2026-10-25',
    paid = { status: 'paid' },
    pending = { status: 'pending' };
  const item = (id) => s.items.find((i) => i.id === id);
  await save(tx.enable(s, 200000, {}, {}, '2026-09-01'));
  await save(tx.purchase(s, stock[0], paid));
  await save(tx.purchase(s, stock[1], pending));
  const selection = { A: 2, B: 1 };
  const t = sell(s.items, selection, sale);
  await save(
    tx.sale(s, t.updates, t.movements, sale, selection, { shipping: pending, other: paid }),
  );
  for (const o of s.fundObligations.filter((v) => v.status === 'pending'))
    await save(tx.settleDue(s, o.id, { ...paid, date }));
  const a = { A: 1 };
  async function collect(amount) {
    const lines = receive(s.items, a, s.finance, date, amount);
    await save(tx.collect(s, item('A'), lines.updates, a, undefined, '核实实收'));
    return lines.lines[0].id;
  }
  await collect(45600);
  await collect(45500);
  await collect(45600);
  await save(tx.collect(s, item('A'), reverseReceipt(s.items, item('A')), a, undefined, '撤销'));
  await collect(45600);
  const buyer = {
    id: 'buyer',
    itemId: 'A',
    kind: 'return',
    quantity: 1,
    date,
    reason: '测试',
    refundCents: 3000,
    lossCents: 0,
  };
  await save(tx.afterSale(s, buyer, 0, paid));
  const back = returnedStock(item('A'), buyer);
  await save(tx.recover(s, buyer.id, back, date));
  await save(
    tx.afterSale(
      s,
      { ...buyer, id: 'loss', itemId: back.id, kind: 'write_off', refundCents: 0 },
      1500,
      paid,
    ),
  );
  await save(tx.send(s, 'B', 1, date, false, 1000, paid, false));
  const r = s.purchaseReturns[0].id;
  await save(tx.refund(s, r, 30000, date, false));
  const last = () => s.fundEntries[s.fundEntries.length - 1].id;
  await save(tx.correct(s, last(), '金额更正', { amount: 29000, date }));
  await save(tx.correct(s, last(), '冲销'));
  await save(tx.undoSend(s, r, '误记寄回'));
  await save(tx.manual(s, 'deposit', 3000, date, '追加'));
  await save(tx.checkCash(s, cashLedger(s).balanceCents - 100, '核实'));
  await save(tx.manual(s, 'withdrawal', 100, date, '提取', s.fundChecks[0].id));
  const next = { ...single, id: 'c', batchId: 'c' };
  await save(tx.purchase(s, next, paid));
  const direct = sell(s.items, { c: 1 }, sale);
  const receipt = receive(direct.updates, { c: 1 }, s.finance, date);
  await save(
    tx.sale(
      s,
      mergeRows(direct.updates, receipt.updates),
      direct.movements,
      sale,
      { c: 1 },
      { shipping: paid, other: pending },
    ),
  );
  await save(tx.purchase(s, { ...next, id: 'd', batchId: 'd' }, paid));
  await save(tx.voidPurchase(s, 'd', '误录'));
  process.stdout.write(JSON.stringify({ steps, final: s }));
} finally {
  await vite.close();
}
