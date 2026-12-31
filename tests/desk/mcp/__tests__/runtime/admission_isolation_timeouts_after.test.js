import { test } from "node:test"
import { preparationTimeoutTest } from "./_admission_isolation_timeout_helpers.js"

test("held-save preparation after replay names timeouts and the worker retries safely", preparationTimeoutTest(true))
