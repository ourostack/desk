const BASE = process.env.FERNWAY_URL ?? "https://api.fernway.example/v2";

async function status(number, { fetch = globalThis.fetch, key = process.env.FERNWAY_KEY } = {}) {
  const response = await fetch(`${BASE}/parcels/${encodeURIComponent(number)}`, { headers: { authorization: `Bearer ${key}` } });
  if (response.status === 404) return "Fernway doesn't know that number.";
  if (!response.ok) throw new Error(`Fernway answered ${response.status}`);
  const parcel = await response.json();
  const last = parcel.scans.at(-1);
  return parcel.delivered ? `Delivered at ${last.place}.` : `At ${last.place}. Expected ${parcel.expected}.`;
}

module.exports = { status };

if (require.main === module) {
  status(process.argv[2]).then(console.log, (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
