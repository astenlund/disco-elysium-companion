import { writeSync } from 'node:fs';

import { openBackend } from '../../../src/backend/index.ts';
import { testNativeImages } from '../../support/native-helper.ts';
import { testChildEnvironment } from '../../support/contained-environment.ts';

// A refused start can keep the instance guard while its process lives, so a test that expects one opens the backend here.
try {
  const backend = await openBackend({ childEnvironment: testChildEnvironment(), nativeImages: await testNativeImages(), companionRoot: process.argv[2]! });
  await backend.shutdown(true);
  writeSync(1, JSON.stringify({ opened: true, code: null }));
} catch (error) {
  writeSync(1, JSON.stringify({ opened: false, code: (error as { readonly code?: unknown }).code ?? null }));
}
process.exit(0);
