import { laneKey, sameLane } from '../../../lib/conductor/lane-key.js';

describe('lane key', () => {
  test.each([
    ['rf-3538 templates lane A 5', 'rf-3538 templates lane A'],
    ['Conductor 89', 'Conductor'],
    ['lane b', 'lane b'],
    ['  rf-3561 area guide build 12  ', 'rf-3561 area guide build'],
    ['rf-3561', 'rf-3561'],
  ])('%s -> %s', (name, key) => expect(laneKey(name)).toBe(key));

  test('no name, or a bare number, is no lane', () => {
    expect(laneKey(null)).toBeNull();
    expect(laneKey('   ')).toBeNull();
    expect(laneKey(undefined)).toBeNull();
  });

  test('sameLane needs both names', () => {
    expect(sameLane('lane a 2', 'lane a')).toBe(true);
    expect(sameLane('lane a', 'lane b')).toBe(false);
    expect(sameLane(null, null)).toBe(false);
  });
});
