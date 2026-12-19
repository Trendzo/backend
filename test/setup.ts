/**
 * Runs before every test file. Money simulation and the stand-in gateway are INJECTED here,
 * not selected by environment, so they exist only inside the test runner.
 */
import { enableMoneySimulation } from '../src/shared/payments/simulation-guard.js';
import { registerGateway } from '../src/shared/payments/gateway.js';
import { TestGateway } from './support/test-gateway.js';

enableMoneySimulation('immediate');
registerGateway(new TestGateway());
