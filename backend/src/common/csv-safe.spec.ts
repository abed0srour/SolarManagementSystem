import { csvGuard, csvUnguard } from './csv-safe';

it.each(['=1+1', '+961 3 000000', '-5', '@name', "'=quoted", 'Cable', ''])('keeps %p whole and harmless', (value) => {
  const written = csvGuard(value);
  expect(written).not.toMatch(/^[=+\-@]/);
  expect(csvUnguard(written)).toBe(value);
});
