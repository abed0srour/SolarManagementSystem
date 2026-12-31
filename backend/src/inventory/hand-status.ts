import { UnitStatus } from '@prisma/client';

/**
 * Why a serial's status may not be changed by hand, or null when it may. A sale,
 * a refund and a supplier return move money and stock together with the unit, so
 * only they can put a unit into or take it out of those states.
 */
export const handRefusal = (from: UnitStatus, to: UnitStatus): string | null => {
  if (from === 'SOLD' || to === 'SOLD') return 'A sold serial only changes through a sale or a refund';
  if (from === 'RETURNED_TO_SUPPLIER' || to === 'RETURNED_TO_SUPPLIER') {
    return 'A serial returned to a supplier only changes through a supplier return';
  }
  return null;
};
