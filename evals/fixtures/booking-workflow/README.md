# Booking

The booking service and its test workflow.

`.github/workflows/booking-test.yml` books one appointment from start to finish and says whether it went through. It reads its sample customers from the private repository `example/booking-fixtures`, with the token in the repository secret `FIXTURES_TOKEN`.
