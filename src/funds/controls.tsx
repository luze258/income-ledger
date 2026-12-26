import { createContext, useContext, useEffect } from 'react';
import type { FundChange } from '../storage';
import type { Basis, Ledger, Terms } from './transactions';
import { money } from '../domain';
import './funds.css';

export type FundTools = { ledger: Ledger; submit: (cmd: FundChange) => Promise<void> };
export const FundContext = createContext<FundTools | null>(null);
export const useFunds = () => useContext(FundContext);
export function BasisField({
  date,
  value,
  onChange,
  label = '收款归属',
  newOnly = false,
}: {
  date: string;
  value?: Basis;
  onChange: (v?: Basis) => void;
  label?: string;
  newOnly?: boolean;
}) {
  const fund = useFunds();
  const legacy = !!fund && date <= fund.ledger.fundOpening!.businessDate;
  useEffect(() => {
    if (!legacy && value) onChange(undefined);
  }, [legacy, value, onChange]);
  if (!legacy) return null;
  return (
    <label>
      {label}（开账日及以前的业务必选）
      <select
        value={value ?? ''}
        onChange={(e) => onChange((e.target.value as Basis) || undefined)}
      >
        <option value="">请选择归属</option>
        {!newOnly && <option value="included">已包含在期初，不改现金</option>}
        <option value="new">期初后实际收付</option>
      </select>
      {newOnly && <small>已计入期初的退款请勿重复登记。</small>}
    </label>
  );
}
export function PaymentFields({
  label,
  amount,
  date,
  value,
  onChange,
  allowUnknown = false,
  paidOnly = false,
  historical = false,
}: {
  label: string;
  amount: number;
  date: string;
  value: Terms;
  onChange: (v: Terms) => void;
  allowUnknown?: boolean;
  paidOnly?: boolean;
  historical?: boolean;
}) {
  const fund = useFunds();
  if (!fund || !amount) return null;
  return (
    <div className="fund-fields full">
      <b>
        {label} · {money(amount)}
      </b>
      {!paidOnly && (
        <label>
          付款状态
          <select
            value={value.status}
            onChange={(e) => onChange({ ...value, status: e.target.value as Terms['status'] })}
          >
            <option value="paid">已付款</option>
            <option value="pending">待支付</option>
            {allowUnknown && <option value="unknown">待确认</option>}
          </select>
        </label>
      )}
      {value.status === 'paid' && (
        <>
          {historical && value.basis === 'included' ? (
            <small>沿用原有付款日，缺失时保留未知。</small>
          ) : (
            <label>
              实际付款日
              <input
                type="date"
                value={value.date ?? date}
                onChange={(e) => onChange({ ...value, date: e.target.value })}
              />
            </label>
          )}
          <BasisField
            label={label + '归属'}
            date={date}
            value={value.basis}
            onChange={(basis) => onChange({ ...value, basis })}
          />
          <small>
            {value.basis === 'included'
              ? '不重复扣款'
              : date <= fund.ledger.fundOpening!.businessDate && !value.basis
                ? '确认期初归属后计算现金'
                : '本次扣款 ' + money(amount)}
          </small>
        </>
      )}
    </div>
  );
}
export function Field({
  label,
  value,
  set,
  type = 'number',
}: {
  label: string;
  value: string;
  set: (v: string) => void;
  type?: string;
}) {
  return (
    <label>
      {label}
      <input
        type={type}
        step={type === 'number' ? '0.01' : undefined}
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  );
}
