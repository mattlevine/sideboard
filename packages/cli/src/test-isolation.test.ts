import { it } from 'vitest';
import { probeTestIsolation } from '../../core/src/testing/test-isolation-probe.js';

it('cannot write to the real store', () => probeTestIsolation('cli'));
