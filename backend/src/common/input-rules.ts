import { applyDecorators, BadRequestException, Injectable, type ArgumentMetadata, type PipeTransform } from '@nestjs/common';
import { ValidateBy, type ValidationOptions } from 'class-validator';

/** A date the database can store. */
export const isDateText = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/** A date field; an empty box means no date. */
export function IsDateText(options?: ValidationOptions) {
  return applyDecorators(
    ValidateBy(
      {
        name: 'isDateText',
        validator: {
          validate: (value) => value === '' || isDateText(value),
          defaultMessage: () => 'Enter a valid date',
        },
      },
      options,
    ),
  );
}

/** A whole-document discount: never negative, and never more than the whole when it is a percentage. */
export function IsDocumentDiscount() {
  return applyDecorators(
    ValidateBy({
      name: 'isDocumentDiscount',
      validator: {
        validate: (value, args) =>
          typeof value === 'number' &&
          value >= 0 &&
          !((args?.object as { discountType?: string }).discountType === 'PERCENT' && value > 100),
        defaultMessage: () => 'The discount must be zero or more, and a percentage cannot pass 100',
      },
    }),
  );
}

const COUNTS = new Set(['page', 'pageSize', 'limit', 'days']);
const DATES = new Set(['from', 'to', 'startDate', 'endDate']);

/**
 * Page numbers and dates in the address bar reach the database as they are, and
 * a wrong one used to come back as a server error.
 */
@Injectable()
export class QueryRulesPipe implements PipeTransform {
  transform(value: unknown, metadata: ArgumentMetadata) {
    if (metadata.type !== 'query') return value;
    const entries = metadata.data ? [[metadata.data, value]] : Object.entries((value as object) ?? {});
    for (const [key, v] of entries as [string, unknown][]) {
      if (v === undefined || v === null || v === '') continue;
      if (COUNTS.has(key) && !(Number.isInteger(Number(v)) && Number(v) >= 1)) {
        throw new BadRequestException('Page numbers must be whole numbers, starting at 1');
      }
      if (DATES.has(key) && !isDateText(v)) throw new BadRequestException('Enter a valid date');
    }
    return value;
  }
}
