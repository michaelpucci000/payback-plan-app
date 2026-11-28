import { describe, expect, it } from 'vitest';
import { parseCsv, parseSheetCsv, toCsv } from '../../src/csv';

describe('parseCsv', () => {
  it('handles quotes, commas and CRLF', () => {
    expect(parseCsv('a,b\r\n"x, y","say ""hi"""\r\n')).toEqual([['a', 'b'], ['x, y', 'say "hi"']]);
  });
});

describe('parseSheetCsv', () => {
  const csv = [
    'id,kind,cents,date,note,createdAt',
    'abc-1,debt,350000,2026-06-01,The loan,1780000000000',
    "abc-2,payment,30000,'2026-07-30,Venmo,1780000000001",
    'abc-3,payment,35000,9/30/2026,"Zelle, partial",1780000000002',
    'abc-4,payment,0,2026-10-01,,1',
    'abc-5,payment,100,2026-02-30,,1'
  ].join('\n');

  it('reads the old Entries tab, including Sheets date formats', () => {
    const { rows, errors } = parseSheetCsv(csv);
    expect(rows.map((r) => [r.sheetId, r.kind, r.cents, r.date, r.note])).toEqual([
      ['abc-1', 'debt', 350000, '2026-06-01', 'The loan'],
      ['abc-2', 'payment', 30000, '2026-07-30', 'Venmo'],
      ['abc-3', 'payment', 35000, '2026-09-30', 'Zelle, partial']
    ]);
    expect(errors).toHaveLength(2);
  });

  it('rejects the wrong file', () => {
    expect(parseSheetCsv('key,value\nendDate,2027-06').errors[0]).toContain('Entries tab');
  });
});

describe('toCsv', () => {
  it('exports sorted rows with quoting', () => {
    const out = toCsv([
      { id: 'b', kind: 'payment', cents: 15000, date: '2026-11-20', note: 'Venmo, phone', createdBy: 'u2' },
      { id: 'a', kind: 'debt', cents: 400000, date: '2026-06-01', note: '', createdBy: 'u1', deleted: true }
    ], (u) => (u === 'u1' ? 'Alex' : 'Sam'));
    expect(out.split('\r\n')).toEqual([
      'id,kind,amount,date,note,logged_by,deleted',
      'a,debt,4000.00,2026-06-01,,Alex,yes',
      'b,payment,150.00,2026-11-20,"Venmo, phone",Sam,no',
      ''
    ]);
  });
});
