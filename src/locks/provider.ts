import type { LockProvider, RexMobileConfig } from '../types.js';
import { BuiltinLockProvider } from './builtin.js';
import { ExternalLockProvider } from './external.js';

export { BuiltinLockProvider } from './builtin.js';
export { ExternalLockProvider, parseExternalLockStatus } from './external.js';

export function createLockProvider(config: RexMobileConfig, cwd?: string): LockProvider {
  if (config.locks.provider === 'external') {
    return new ExternalLockProvider(config, cwd);
  }
  return new BuiltinLockProvider(config);
}
