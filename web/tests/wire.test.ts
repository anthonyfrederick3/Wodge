// The TypeScript half of the parity check. The Rust half is in server/src/dto.rs.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { WIRE } from '../src/client/wire';

const file = resolve(__dirname, '../../contract/wire.json');

it('contract/wire.json lists the types this client uses', () => {
  // `npm run wire` rewrites the file after an intended change.
  if (process.env.WRITE_WIRE) writeFileSync(file, `${JSON.stringify(WIRE, null, 2)}\n`);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(WIRE);
});
