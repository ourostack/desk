export const plusDays = (date, days) => new Date(date.getTime() + days * 86400000).toISOString().slice(0, 10);
