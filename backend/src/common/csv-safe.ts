/**
 * A spreadsheet runs a cell that starts like a formula. An apostrophe makes it
 * text; a value that already starts that way gets one more, so it comes back whole.
 */
const RISKY = /^'*[=+\-@\t\r]/;

export const csvGuard = (value: string): string => (RISKY.test(value) ? `'${value}` : value);
export const csvUnguard = (value: string): string => (value.startsWith("'") && RISKY.test(value) ? value.slice(1) : value);
