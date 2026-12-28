import { describe, expect, it } from '@jest/globals';
import { samePlate } from './plate-match';

describe('samePlate', () => {
  it.each([
    ['123 تونس 4567', '4567TU123'],
    ['٤٥٦٧ تونس ١٢٣', '4567 TU 123'],
    ['4567-TUN-023', '4567TU23'],
    ['123 تونس 4567', '4567123'],
    ['1234567', '4567TU123'],
    ['RS 123456', '123456RS'],
  ])('%s = %s', (read, registered) => expect(samePlate(read, registered)).toBe(true));

  it.each([
    ['123 تونس 4567', '4568TU123'],
    ['123 تونس 4567', '4576TU123'],
    ['123 تونس 4567', '1234TU567'],
    ['123 تونس 4567', '123'],
    [null, '4567TU123'],
    ['123 تونس 4567', null],
    ['', ''],
    ['تونس', 'TU'],
  ])('%s is not %s', (read, registered) => expect(samePlate(read, registered)).toBe(false));
});
