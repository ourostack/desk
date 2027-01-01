import { test } from "node:test"
import { preparationTimeoutTest } from "./_admission_isolation_timeout_helpers.js"

test("held-save preparation before replay names timeouts and the worker retries safely", preparationTimeoutTest(false))
