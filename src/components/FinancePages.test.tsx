import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { FinancePanel } from './FinancePanel';
import { defaultFinance, financeSummary, splitReceipt } from '../finance';
import { monthlySummary, yearlySummary } from '../domain';
import { Stats } from '../pages/StatsPage';
import type { Item } from '../types';

vi.mock('../storage', () => ({ loadItemImage: vi.fn() }));
const sale: Item = {
  id: 'pending',
  name: '等待到账的交易',
  category: '电子产品',
  tags: [],
  quantity: 1,
  purchaseCents: 10000,
  purchaseDate: '2026-09-01',
  status: 'sold',
  saleCents: 15000,
  saleDate: '2026-10-01',
  paymentStatus: 'pending',
  createdAt: 1,
};
const items: Item[] = [
  sale,
  { ...sale, id: 'history', name: '历史待确认的交易', paymentStatus: 'historical' },
  {
    ...sale,
    id: 'received',
    name: '已到账有差额的交易',
    paymentStatus: 'received',
    receivedDate: '2026-10-02',
    receivedCents: 14000,
  },
];
const render = (props: Partial<Parameters<typeof FinancePanel>[0]> = {}) =>
  renderToStaticMarkup(
    <FinancePanel items={items} finance={defaultFinance()} onSave={async () => {}} {...props} />,
  );

describe('资金与回款页面边界', () => {
  it('零本金交易保留待回款状态，不再提示占用天数', () => {
    const html = render({
      view: 'receipts',
      filter: 'pending',
      items: [{ ...sale, purchaseCents: 0 }],
    });
    expect(html).toContain('当前未占用本金');
    expect(html).not.toContain('本金已占用');
    expect(html).toContain('标记到账');
  });

  it('资金概览不渲染完整业务记录', () => {
    const html = render({ view: 'overview' });
    expect(html).toContain('营运占用本金（不含历史待确认）');
    for (const item of items) expect(html).not.toContain(item.name);
    expect(html).not.toContain('标记到账');
  });
  it('历史交易和差额核对只在所选视图中展示', () => {
    const pending = render({ view: 'receipts', filter: 'pending' });
    expect(pending).toContain(sale.name);
    expect(pending).not.toContain(items[1].name);
    expect(pending).not.toContain(items[2].name);
    const historical = render({ view: 'receipts', filter: 'historical' });
    expect(historical).toContain(items[1].name);
    expect(historical).not.toContain(sale.name);
    const differences = render({ view: 'receipts', filter: 'unreconciled' });
    expect(differences).toContain(items[2].name);
    expect(differences).toContain('核对结算差额');
    expect(differences).not.toContain(sale.name);
  });
  it('回款列表分页限制初次渲染记录数', () => {
    const many = Array.from({ length: 23 }, (_, index) => ({
      ...sale,
      id: `sale-${index}`,
      name: `分页交易-${index}-结束`,
    }));
    const html = render({ items: many, view: 'receipts', filter: 'pending', pageSize: 10 });
    expect(html).toContain('分页交易-0-结束');
    expect(html).toContain('分页交易-9-结束');
    expect(html).not.toContain('分页交易-10-结束');
    expect(html).toContain('下一页');
  });
  it('售后页面保留退货恢复库存入口，并可单独查看待收回', () => {
    const finance = {
      ...defaultFinance(),
      afterSales: [
        {
          id: 'return',
          itemId: sale.id,
          kind: 'return' as const,
          date: '2026-10-02',
          quantity: 1,
          refundCents: 1000,
          lossCents: 0,
          reason: '待收回原因',
          deductedFromReceipt: false,
        },
        {
          id: 'refund',
          itemId: sale.id,
          kind: 'partial_refund' as const,
          date: '2026-10-02',
          quantity: 1,
          refundCents: 500,
          lossCents: 0,
          reason: '已完成部分退款',
          deductedFromReceipt: false,
        },
      ],
    };
    const html = render({ finance, view: 'afterSales', initialAfterFilter: 'waiting' });
    expect(html).toContain('待收回原因');
    expect(html).toContain('确认收回');
    expect(html).not.toContain('已完成部分退款');
    expect(html).not.toContain('标记到账');
  });
});

describe('分次到账的报表口径', () => {
  it('统计页收到完整快照时不把关闭库存或回收站商品排入榜单', () => {
    const stock: Item = {
      id: 'stock',
      name: '正常库存',
      category: '测试',
      tags: [],
      status: 'in_stock',
      purchaseCents: 100,
      purchaseDate: '2026-10-01',
      createdAt: 1,
    };
    const rows: Item[] = [
      stock,
      {
        ...stock,
        id: 'closed',
        name: '已寄回',
        closedAt: 2,
        closedReason: 'purchase_return',
        closedSourceId: 'ret',
      },
      { ...sale, name: '已删除交易', deletedAt: 3 },
    ];
    const html = renderToStaticMarkup(<Stats items={rows} view="ranking" />);
    expect(html).toContain('正常库存');
    expect(html).not.toContain('已寄回');
    expect(html).not.toContain('已删除交易');
  });
  const batch = { ...sale, purchaseCents: 40000, saleCents: 87000, quantity: 2 };
  const split = splitReceipt(batch, 1, 43500, '2026-10-05', 'received');

  it('月报和年报按记录计数，售出金额守恒，只有到账部分计入确认收益', () => {
    for (const summarize of [monthlySummary, yearlySummary]) {
      const [original] = summarize([batch]);
      expect(original).toMatchObject({ count: 1, revenueCents: 87000, profitCents: 7000 });
      expect(summarize(split)).toEqual([{ ...original, count: 2 }]);
    }
    expect(financeSummary(split, defaultFinance(), '2026-10').receivedProfit).toBe(3500);
  });

  it.each(['overview', 'month', 'year', 'ranking'] as const)('%s 说明记录与订单的区别', (view) => {
    const html = renderToStaticMarkup(<Stats items={split} view={view} />);
    expect(html).toContain('分次到账');
    expect(html).toContain('记录数不代表订单数或件数');
    if (view === 'ranking') expect(html).toContain('按单条售出记录排名');
    else expect(html).toContain('按售出日期统计，含待回款');
    if (view === 'overview') {
      expect(html).toContain('平均每条售出净收益');
      expect(html).toContain('¥35.00');
    }
  });
});
