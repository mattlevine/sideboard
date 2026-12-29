import { it } from 'vitest';
import { probeTestIsolation } from '../../../packages/core/src/testing/test-isolation-probe.js';

it('cannot write to the real store', () => probeTestIsolation('desktop'));
