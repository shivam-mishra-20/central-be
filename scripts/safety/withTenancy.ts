/**
 * Import before anything that loads a model: the tenancy plugin only reaches
 * schemas compiled after it is registered.
 */
import './localHarness'; // blanks every .env variable first
import { registerTenancy } from '../../src/core/tenancy';

registerTenancy();
