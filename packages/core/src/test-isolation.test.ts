import { it } from 'vitest';
import { probeTestIsolation } from './testing/test-isolation-probe.js';

it('cannot write to the real store', () => probeTestIsolation('core'));
