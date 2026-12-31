/*
 * The statuses staff may set on a serial by hand, mirroring the server: a sale,
 * a refund and a supplier return are the only ways into or out of the others.
 */
const BY_HAND = ['IN_STOCK', 'RESERVED', 'RETURNED', 'DAMAGED'];

export const handStatuses = (current: string): string[] => (BY_HAND.includes(current) ? BY_HAND : [current]);
