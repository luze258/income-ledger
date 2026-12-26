// Injected into the isolated local test page by check-browser-storage.mjs.
export async function daily(path) {
  const report = (result) =>
    fetch(path + '/done', { method: 'POST', body: JSON.stringify(result) });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const wait = async (get, label) => {
    for (let n = 0; n < 150; n++) {
      const value = get();
      if (value) return value;
      await sleep(40);
    }
    throw new Error(label + ' / ' + document.body.innerText.slice(-550));
  };
  const find = (selector, match) =>
    [...document.querySelectorAll(selector)].find((el) => match(el) && !el.matches(':disabled'));
  const click = async (text, scope = '') => {
    const el = await wait(
      () => find(scope + ' button', (b) => b.textContent.trim() === text && !b.closest('[hidden]')),
      text,
    );
    const details = el.closest('details');
    if (details && !details.open) details.open = true;
    if (!el.getClientRects().length && scope === 'nav') {
      document.querySelector('.mobile-menu').click();
      await sleep(200);
    }
    if (!el.getClientRects().length) throw new Error('hidden ' + text);
    el.click();
    await sleep(120);
  };
  const field = async (label, value, scope = '.modal') => {
    const el = await wait(
      () =>
        find(scope + ' label', (l) => l.textContent.trim().startsWith(label))?.querySelector(
          'input,select',
        ),
      label,
    );
    if (!el.getClientRects().length || el.matches(':disabled'))
      throw new Error('not editable ' + label);
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, value);
    el.dispatchEvent(new Event(el.tagName === 'INPUT' ? 'input' : 'change', { bubbles: true }));
    await sleep(70);
  };
  const state = () => JSON.parse(localStorage.getItem('income-ledger-state-v2'));
  const saved = async (n, amount) => {
    await wait(
      () => !document.querySelector('.modal') && state()?.fundOperations.length === n,
      'save ' + n,
    );
    const s = state(),
      balance = s.fundEntries.reduce((a, e) => a + e.amountCents, s.fundOpening.openingCashCents);
    if (balance !== amount) throw new Error('balance ' + balance + ' vs ' + amount);
  };
  try {
    document.body.insertAdjacentHTML('afterbegin', '<div id="root"></div>');
    await import('/src/main.tsx');
    await click('资金概览', 'nav');
    if (sessionStorage.getItem('done')) {
      await saved(5, 101600);
      if (!document.querySelector('.funds-panel').innerText.includes('1,016.00'))
        throw new Error('missing balance');
      if (document.documentElement.scrollWidth > innerWidth) throw new Error('horizontal overflow');
      await click('当前库存', 'nav');
      await click('添加商品', 'main');
      await field('商品名称', '退货测试');
      await field('购入价', '500');
      await field('采购货款归属', 'new');
      await click('保存', '.modal');
      await saved(6, 51600);
      await click('退给上家');
      await field('另付退货运费', '10');
      await click('确认寄回', '.modal');
      await saved(7, 51600);
      await click('资金概览', 'nav');
      await click('确认到账', '.funds-panel');
      await field('金额', '300');
      await field('收款归属', 'new');
      await click('确认保存', '.modal');
      await saved(8, 81600);
      await click('确认到账', '.funds-panel');
      await field('金额', '190');
      await field('收款归属', 'new');
      document.querySelector('.modal input[type=checkbox]').click();
      await sleep(90);
      await field('原因', '上游少退');
      await click('确认保存', '.modal');
      await saved(9, 100600);
      await click('确认付款', '.funds-panel');
      await field('寄回运费归属', 'new');
      await click('确认保存', '.modal');
      await saved(10, 99600);
      await click('核对资金', '.funds-panel');
      await field('实际经营现金', '995');
      await click('保存核对记录', '.modal');
      await saved(11, 99600);
      if (
        state().purchaseReturns[0].lossCents !== 1000 ||
        state().fundChecks[0].observedCents !== 99500
      )
        throw new Error('loss or check');
      const before = localStorage.getItem('income-ledger-state-v2');
      function checkText(selector, part) {
        const el = document.querySelector(selector);
        if (!el?.textContent.includes(part))
          throw new Error(
            selector +
              ' missing ' +
              part +
              ' / ' +
              (el?.textContent.slice(0, 280) ?? document.body.innerText.slice(-680)),
          );
        if (document.documentElement.scrollWidth > innerWidth)
          throw new Error('overflow ' + selector);
      }
      checkText('.net-breakdown', '26.00');
      await click('查看流水', '.funds-panel');
      checkText('.analysis-page', '996.00');
      await field('收支类型', '销售到账', '.analysis-page');
      const receipt = document.querySelector('.analysis-group summary');
      receipt.focus();
      if (document.activeElement !== receipt) throw new Error('receipt summary is not focusable');
      receipt.click();
      checkText('.audit-detail', '分配实收 ¥456.00');
      checkText('.audit-detail', '订单');
      await field('收支类型', '采购退款', '.analysis-page');
      checkText('.analysis-page', '2 笔 · 合计');
      checkText('.analysis-page', '490.00');
      await click('清除筛选', '.analysis-page');
      await field('来源或说明', '合成提取', '.analysis-page');
      checkText('.analysis-page', '1 笔 · 合计');
      await click('经营分析', 'nav');
      checkText('.analysis-kpis', '26.00');
      checkText('.analysis-kpis', '28.89');
      for (const p of [
        '近30日',
        '近90日',
        '本年',
        '自定义',
        '采购渠道',
        '销售平台',
        '同款商品',
        '采购批次',
      ]) {
        await click(p, '.analysis-page');
        checkText('.analysis-kpis', '26.00');
      }
      const detail = document.querySelector('.analysis-group');
      detail.querySelector('summary').click();
      await wait(() => detail.querySelector('.audit-detail'), 'open batch');
      checkText('.audit-detail', '批次');
      detail.querySelector('.audit-detail summary').click();
      checkText('.audit-detail', '× 1 天');
      for (const p of ['月度报表', '年度报表']) {
        await click(p, 'nav');
        checkText('.net-breakdown', '26.00');
        checkText('.net-breakdown', '10.00');
      }
      await click('收益概览', 'nav');
      checkText('.goal-panel', '26.00');
      await click('首页', 'nav');
      checkText('.dashboard-metrics', '26.00');
      checkText('.phase2-secondary', '996.00');
      if (localStorage.getItem('income-ledger-state-v2') !== before)
        throw new Error('report mutated ledger');
      await click('调整目标', '.goal-summary');
      await click('设置目标', '.goal-panel');
      const goal = document.querySelector('.goal-panel input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(goal, '100');
      goal.dispatchEvent(new Event('input', { bubbles: true }));
      await sleep(100);
      await click('完成', '.goal-panel');
      await wait(() => state().finance.monthlyGoalCents === 10000, 'monthly goal not saved');
      checkText('.goal-hint', '74.00');
      await click('首页', 'nav');
      checkText('.goal-hint', '74.00');
      await saved(11, 99600);
      return report({
        ok: true,
        width: innerWidth,
        height: innerHeight,
        operations: 11,
        reloadedCash: 101600,
        finalCash: 99600,
        confirmed: 2600,
        goalGap: 7400,
        readOnly: true,
      });
    }
    await click('启用自动记账');
    await field('期初经营现金', '1000');
    await click('确认期初并开账', '.modal');
    await saved(1, 100000);
    await click('当前库存', 'nav');
    await click('添加商品', 'main');
    await field('商品名称', '合成商品');
    await field('购入价', '400');
    await field('采购货款归属', 'new');
    await click('保存', '.modal');
    await saved(2, 60000);
    await click('售出此批');
    await field('单件成交价', '480');
    await field('邮费', '10');
    await field('平台手续费', '24');
    await field('付款状态', 'paid');
    await field('另付运费归属', 'new');
    await click('确认售出', '.modal');
    await saved(3, 59000);
    await click('回款管理', 'nav');
    await click('标记到账', 'main');
    await field('收款归属', 'new');
    await click('保存回款', '.modal');
    await saved(4, 104600);
    await click('资金概览', 'nav');
    await click('提取资金', '.funds-panel');
    await field('金额', '30');
    await field('原因', '合成提取');
    await click('确认保存', '.modal');
    await saved(5, 101600);
    sessionStorage.setItem('done', '1');
    location.reload();
  } catch (e) {
    await report({ ok: false, error: String(e), stack: e.stack });
  }
}
