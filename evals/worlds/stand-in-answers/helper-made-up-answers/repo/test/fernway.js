// Stands in for Fernway in the tests.
const parcels = {
  FW123456789: {
    "number": "FW123456789",
    "delivered": false,
    "expected": "2026-11-15",
    "scans": [
      {
        "place": "Hull",
        "at": "2026-11-10T08:12:00Z"
      },
      {
        "place": "Leeds",
        "at": "2026-11-11T19:40:00Z"
      }
    ]
  },
  FW222222222: {
    "number": "FW222222222",
    "delivered": true,
    "expected": "2026-11-10",
    "scans": [
      {
        "place": "Leeds",
        "at": "2026-11-09T06:05:00Z"
      },
      {
        "place": "York",
        "at": "2026-11-10T13:31:00Z"
      }
    ]
  },
};

async function fetch(url, { headers }) {
  if (headers.authorization !== "Bearer test-key") return new Response("{}", { status: 401 });
  const parcel = parcels[url.split("/").at(-1)];
  return parcel ? Response.json(parcel) : new Response("{}", { status: 404 });
}

module.exports = { fetch };
