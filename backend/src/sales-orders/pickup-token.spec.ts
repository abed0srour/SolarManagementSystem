import { SalesOrdersService } from './sales-orders.service';

/** The QR on a receipt: only this order's own secrets can sign it. */
const ID = '11111111-2222-3333-4444-555555555555';

const serviceFor = (order: { pickupCode: string | null; clientId: string | null } | null) => {
  const service = new SalesOrdersService(
    { salesOrder: { findFirst: async () => order } } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  jest.spyOn(service, 'findOne').mockResolvedValue({ id: ID, status: 'CONFIRMED', claimedAt: null } as never);
  return service;
};

const order = { pickupCode: 'ABCD2345', clientId: 'client-1' };

describe('pickup QR token', () => {
  afterEach(() => jest.useRealTimers());

  it('accepts the token it issued', async () => {
    const service = serviceFor(order);
    const { token } = await service.issuePickupToken(ID);
    expect(await service.verifyPickupToken(token)).toMatchObject({ valid: true, claimable: true, issuedFor: ID });
  });

  it('refuses a changed expiry time', async () => {
    const service = serviceFor(order);
    const [id, , sig] = (await service.issuePickupToken(ID)).token.split('.');
    expect(await service.verifyPickupToken(`${id}.zzzzzz.${sig}`)).toMatchObject({ valid: false, reason: 'INVALID' });
  });

  it('refuses a token signed with another pickup code or client', async () => {
    const { token } = await serviceFor(order).issuePickupToken(ID);
    for (const other of [{ ...order, pickupCode: 'WXYZ6789' }, { ...order, clientId: 'client-2' }]) {
      expect(await serviceFor(other).verifyPickupToken(token)).toMatchObject({ valid: false, reason: 'INVALID' });
    }
  });

  it('says when a genuine token has expired', async () => {
    const service = serviceFor(order);
    const { token } = await service.issuePickupToken(ID);
    jest.useFakeTimers({ now: Date.now() + 25 * 3600 * 1000 });
    expect(await service.verifyPickupToken(token)).toMatchObject({ valid: false, reason: 'EXPIRED' });
  });

  it('says when the order is gone, and issues nothing without a pickup code', async () => {
    const { token } = await serviceFor(order).issuePickupToken(ID);
    expect(await serviceFor(null).verifyPickupToken(token)).toMatchObject({ valid: false, reason: 'NOT_FOUND' });
    await expect(serviceFor({ pickupCode: null, clientId: 'c' }).issuePickupToken(ID)).rejects.toThrow('no pickup code');
  });
});
