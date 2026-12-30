/** A date in an edit: null empties it, a value sets it, nothing sent leaves it alone. */
export const editedDate = (value?: string | null) => (value === null ? null : value ? new Date(value) : undefined);
