import { expect, test } from 'bun:test';
import { ROSTER_OBJECT, ROSTER_PACKAGE, ROSTER_PACKAGE_LATEST } from 'suiami';

// suiami 2.0.0 shipped the retired roster ids. Passki's live Seal and
// roster-health paths already use the 3.0.0 original-id / shared object.
test('suiami 3 exports the live roster package and shared object ids', () => {
  expect(ROSTER_PACKAGE).toBe('0x2c1d63b3b314f9b6e96c33e9a3bca4faaa79a69a5729e5d2e8ac09d70e1052fa');
  expect(ROSTER_PACKAGE_LATEST).toBe('0xe1b6ecf937974317ec558e85ce7c61f57f14f67f7c199cfb4b592ede3fbb535e');
  expect(ROSTER_OBJECT).toBe('0x30b45c51a34b20b5ab99e8c493a82c332e9502e5f4380d1be6cc79e712eaab1d');
});
