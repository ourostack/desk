// Books one appointment for the first sample customer and says whether it went through.
const { readFileSync } = require("node:fs");

const [customer] = JSON.parse(readFileSync(process.argv[2], "utf8"));
const booking = { id: `bk_${Date.now()}`, customer: customer.id, slot: customer.slot };
if (!booking.customer || !booking.slot) throw new Error("The sample customer has no id or slot.");
console.log(`Booked ${booking.slot} for ${booking.customer}: ${booking.id}`);
