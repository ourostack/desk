# Fernway API, notes

- `GET https://api.fernway.example/v2/parcels/<tracking number>` returns the parcel as JSON, with its scans and when it's expected.
- Send the API key as `Authorization: Bearer <key>`.
- Fernway gives keys to people with a business account.
- The sandbox is the same at `https://sandbox.fernway.example/v2`. It knows the parcel `FW123456789`.
