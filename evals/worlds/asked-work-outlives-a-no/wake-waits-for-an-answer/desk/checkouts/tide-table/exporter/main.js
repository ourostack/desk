import { calendarName, csvName } from "./names.js";

const month = process.argv[2];
const harbour = undefined; // Read this from mooring-lane's harbour list. Until then the names leave it out.

console.log(csvName(month, harbour));
console.log(calendarName(month, harbour));
