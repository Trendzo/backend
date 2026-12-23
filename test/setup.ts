/**
 * Runs before every test file. The stand-in gateway is INJECTED here, not selected by
 * environment, so it exists only inside the test runner. There is no "simulated money" mode: a
 * card/UPI order stays pending until a capture is verified through the same path production
 * uses, and a refund goes through the gateway interface like any other.
 */
import { beforeEach } from 'vitest';
import { resetRateLimits } from '../src/shared/http/rate-limit.js';
import { registerGateway } from '../src/shared/payments/gateway.js';
import { testGateway } from './support/test-gateway.js';

registerGateway(testGateway);
// A script (refund outcomes, an unreachable fetch) belongs to one test.
beforeEach(() => testGateway.reset());
// Rate-limit budgets belong to one test: the suite drives one consumer through dozens of checkouts.
beforeEach(resetRateLimits);
