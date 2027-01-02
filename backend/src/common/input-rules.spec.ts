import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { QueryRulesPipe } from './input-rules';
import { SalesOrderDto } from '../sales-orders/sales-orders.controller';

const query = (value: object) => () => new QueryRulesPipe().transform(value, { type: 'query' });

describe('QueryRulesPipe', () => {
  it('passes ordinary and empty values', () => {
    expect(query({ page: '2', pageSize: '25', from: '2027-01-01', to: '', status: 'anything' })).not.toThrow();
  });

  it('refuses a page below one and a date that is not a date', () => {
    expect(query({ page: '-1' })).toThrow('Page numbers');
    expect(query({ from: 'yesterday' })).toThrow('valid date');
  });
});

describe('order amounts', () => {
  const errors = async (extra: object) => {
    const dto = plainToInstance(SalesOrderDto, { clientId: 'c', warehouseId: 'w', items: [{ productId: 'p', quantity: 1 }], ...extra });
    return (await validate(dto)).map((e) => e.property);
  };

  it('refuses negative shipping, negative discounts and more than the whole', async () => {
    expect(await errors({ shippingFee: -1 })).toEqual(['shippingFee']);
    expect(await errors({ discountValue: -1 })).toEqual(['discountValue']);
    expect(await errors({ discountType: 'PERCENT', discountValue: 101 })).toEqual(['discountValue']);
    expect(await errors({ discountType: 'FIXED', discountValue: 101 })).toEqual([]);
  });

  it('refuses a line with no quantity', async () => {
    expect(await errors({ items: [{ productId: 'p', quantity: 0 }] })).toEqual(['items']);
  });
});
