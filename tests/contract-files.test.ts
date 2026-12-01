import { describe, expect, it } from 'vitest';
import { contractPdf } from '../src/modules/contracts/pdf';
import { driveScriptCode } from '../src/modules/contracts/files';

describe('contract pdf', () => {
  it('renders Vietnamese text and embeds fonts', async () => {
    const buf = await contractPdf({
      code: 'HD1', status: 'signed', totalAmount: 1000000, paidAmount: 400000, discount: 0, packageName: 'Gói Năm', saleName: 'Nguyễn A', ptName: null,
      startDate: new Date('2026-12-01T00:00:00Z'), endDate: null, signedAt: new Date(), signatureData: null,
      member: { name: 'Trần Thị Bích', code: 'M1', phone: '0900' }, package: { name: 'Gói Năm', category: 'member' }, branch: { name: 'Chi nhánh 1' },
    } as never);
    expect(buf.subarray(0, 4).toString()).toBe('%PDF');
    expect(buf.length).toBeGreaterThan(5000);
  });
  it('script embeds the secret', () => {
    expect(driveScriptCode('abc')).toContain("const SECRET = 'abc';");
  });
});
