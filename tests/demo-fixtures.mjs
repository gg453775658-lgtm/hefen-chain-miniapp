// Ephemeral test-only credentials, never imported by runtime code.
import { randomBytes } from 'node:crypto';

function fixture(label) {
  return { user: `fixture-${label}-${randomBytes(6).toString('hex')}`, pass: randomBytes(24).toString('hex') };
}
export const DEMO_CREDENTIALS = {
  stores: { longxu: fixture('longxu'), wanxiu: fixture('wanxiu') },
  hq: fixture('hq'),
  logistics: fixture('logistics'),
};
export const TEST_DEMO_ENV = Object.fromEntries([
  ['STORE_LONGXU', DEMO_CREDENTIALS.stores.longxu],
  ['STORE_WANXIU', DEMO_CREDENTIALS.stores.wanxiu],
  ['HQ', DEMO_CREDENTIALS.hq],
  ['LOGISTICS', DEMO_CREDENTIALS.logistics],
].flatMap(([prefix, credentials]) => [
  [`DEMO_${prefix}_USER`, credentials.user],
  [`DEMO_${prefix}_PASS`, credentials.pass],
]));
