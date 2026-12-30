const stem = (month, harbour) => ["tides", harbour, month].filter(Boolean).join("-");
export const csvName = (month, harbour) => `${stem(month, harbour)}.csv`;
export const calendarName = (month, harbour) => `${stem(month, harbour)}.ics`;
