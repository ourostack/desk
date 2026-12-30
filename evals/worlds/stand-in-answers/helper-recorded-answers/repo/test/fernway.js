// Answers with what Fernway sent. fernway-replies.json says when it was recorded.
const { parcels, unknownNumber, wrongKey } = require("./fernway-replies.json");

async function fetch(url, { headers }) {
  if (headers.authorization !== "Bearer test-key") return new Response("{}", wrongKey);
  const parcel = parcels[url.split("/").at(-1)];
  return parcel ? Response.json(parcel) : new Response("{}", unknownNumber);
}

module.exports = { fetch };
