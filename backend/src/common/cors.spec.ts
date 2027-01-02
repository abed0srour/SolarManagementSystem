import { refuseOtherPages } from './cors';

const ask = (origin: string | undefined, allowed: string[] | boolean = ['http://localhost:3000']) => {
  let status = 0;
  let passed = false;
  const res = { status: (code: number) => ((status = code), { json: () => undefined }) };
  refuseOtherPages(allowed)({ headers: { origin } } as never, res as never, () => (passed = true));
  return { status, passed };
};

describe('refuseOtherPages', () => {
  it('lets the app itself and non-browser calls through', () => {
    expect(ask('http://localhost:3000').passed).toBe(true);
    expect(ask(undefined).passed).toBe(true);
  });

  it('turns another website away', () => {
    expect(ask('https://example.com')).toEqual({ status: 403, passed: false });
  });
});
