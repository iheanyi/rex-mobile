import type { LockProvider, RexMobileConfig } from '../types.js';
import { BuiltinLockProvider } from './builtin.js';

export { BuiltinLockProvider } from './builtin.js';

export function createLockProvider(config: RexMobileConfig): LockProvider {
  return new BuiltinLockProvider(config);
}
