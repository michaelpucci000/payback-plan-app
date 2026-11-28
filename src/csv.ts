import { Entry, Kind, isValidDate } from '../shared/plan';

export interface SheetRow { sheetId: string; kind: Kind; cents: number; date: string; note: string }

/** Minimal RFC 4180 parser: quoted fields, doubled quotes, CRLF. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], field = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

/** Sheets may export dates as 2026-06-01, '2026-06-01 or 6/1/2026. */
function normDate(raw: string): string | null {
  const s = raw.replace(/^'/, '').trim();
  if (isValidDate(s.slice(0, 10))) return s.slice(0, 10);
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) {
    const d = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
    if (isValidDate(d)) return d;
  }
  return null;
}

/** Reads a CSV download of the old Sheet's "Entries" tab (id, kind, cents, date, note, createdAt). */
export function parseSheetCsv(text: string): { rows: SheetRow[]; errors: string[] } {
  const table = parseCsv(text);
  const errors: string[] = [];
  if (!table.length) return { rows: [], errors: ['The file is empty.'] };
  const head = table[0].map((h) => h.trim().toLowerCase());
  const col = (name: string) => head.indexOf(name);
  const [iId, iKind, iCents, iDate, iNote] = ['id', 'kind', 'cents', 'date', 'note'].map(col);
  if ([iId, iKind, iCents, iDate].some((i) => i < 0)) {
    return { rows: [], errors: ['This doesn\'t look like the Entries tab. Expected columns: id, kind, cents, date, note.'] };
  }
  const rows: SheetRow[] = [];
  table.slice(1).forEach((r, n) => {
    const line = n + 2;
    const id = (r[iId] || '').trim();
    if (!id) return;
    const cents = Math.round(Number(String(r[iCents]).replace(/[^0-9.-]/g, '')));
    const date = normDate(r[iDate] || '');
    if (!(cents > 0)) { errors.push(`Row ${line}: amount "${r[iCents]}" isn't valid.`); return; }
    if (!date) { errors.push(`Row ${line}: date "${r[iDate]}" isn't valid.`); return; }
    rows.push({
      sheetId: id.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 60) || `row${line}`,
      kind: String(r[iKind]).trim() === 'debt' ? 'debt' : 'payment',
      cents, date, note: iNote >= 0 ? String(r[iNote] || '').slice(0, 80) : ''
    });
  });
  return { rows, errors };
}

const q = (v: string | number) => {
  const s = String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(entries: Entry[], nameOf: (uid?: string) => string): string {
  const head = ['id', 'kind', 'amount', 'date', 'note', 'logged_by', 'deleted'];
  const lines = [...entries].sort((a, b) => a.date.localeCompare(b.date)).map((e) => [
    e.id, e.kind, (e.cents / 100).toFixed(2), e.date, e.note || '', nameOf(e.createdBy), e.deleted ? 'yes' : 'no'
  ].map(q).join(','));
  return [head.join(','), ...lines].join('\r\n') + '\r\n';
}
