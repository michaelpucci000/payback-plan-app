import {
  Timestamp, collection, doc, onSnapshot, orderBy, query, serverTimestamp, updateDoc, writeBatch, addDoc, limit, setDoc, deleteDoc
} from 'firebase/firestore';
import { db } from './firebase';
import { Entry, Kind } from '../shared/plan';

export type Role = 'lender' | 'borrower';
export interface Member { name: string; email: string; role: Role }

export interface HistoryEvent {
  id: string;
  action: 'create' | 'edit' | 'delete' | 'restore' | 'endDate';
  entryId?: string;
  before: any;
  after: any;
  by: string;
  imported?: boolean;
  at: Date | null;
}

export interface Plan { endDate: string | null; members: Record<string, Member> }

export interface Data {
  plan: Plan | null;
  entries: Entry[];
  history: HistoryEvent[];
  fromCache: boolean;
  pending: boolean;
  syncedAt: Date | null;
  error: string | null;
}

const PLAN = 'plans/main';
const ENTRIES = `${PLAN}/entries`;

const toMillis = (v: unknown): number => (v instanceof Timestamp ? v.toMillis() : typeof v === 'number' ? v : 0);

export function subscribe(onChange: (d: Data) => void): () => void {
  const d: Data = { plan: null, entries: [], history: [], fromCache: true, pending: false, syncedAt: null, error: null };
  const meta = { plan: true, entries: true };
  const emit = () => {
    d.fromCache = meta.plan || meta.entries;
    if (!d.fromCache && !d.pending) d.syncedAt = new Date();
    onChange({ ...d });
  };
  const fail = (e: Error) => { d.error = e.message; emit(); };

  const unsubs = [
    onSnapshot(doc(db, PLAN), { includeMetadataChanges: true }, (s) => {
      const v = s.data();
      d.plan = v ? { endDate: v.endDate || null, members: v.members || {} } : null;
      meta.plan = s.metadata.fromCache;
      d.error = null;
      emit();
    }, fail),
    onSnapshot(collection(db, ENTRIES), { includeMetadataChanges: true }, (s) => {
      d.entries = s.docs.map((x) => {
        const v = x.data();
        return {
          id: x.id, kind: v.kind, cents: v.cents, date: v.date, note: v.note || '', deleted: !!v.deleted, imported: !!v.imported,
          createdBy: v.createdBy, updatedBy: v.updatedBy,
          createdAt: toMillis(v.createdAt) || Date.now(), updatedAt: toMillis(v.updatedAt) || Date.now()
        } as Entry;
      });
      meta.entries = s.metadata.fromCache;
      d.pending = s.metadata.hasPendingWrites;
      d.error = null;
      emit();
    }, fail),
    onSnapshot(query(collection(db, `${PLAN}/history`), orderBy('at', 'desc'), limit(300)), (s) => {
      d.history = s.docs.map((x) => {
        const v = x.data({ serverTimestamps: 'estimate' });
        return { id: x.id, ...v, at: v.at instanceof Timestamp ? v.at.toDate() : null } as HistoryEvent;
      });
      emit();
    }, () => { /* history is optional for the main screens */ })
  ];
  return () => unsubs.forEach((u) => u());
}

const stamp = (uid: string) => ({ updatedBy: uid, updatedAt: serverTimestamp() });

export function addEntry(uid: string, e: { kind: Kind; cents: number; date: string; note: string }) {
  return addDoc(collection(db, ENTRIES), {
    kind: e.kind, cents: e.cents, date: e.date, note: e.note.slice(0, 80), deleted: false,
    createdBy: uid, createdAt: serverTimestamp(), ...stamp(uid)
  });
}

export function editEntry(uid: string, id: string, e: { kind: Kind; cents: number; date: string; note: string }) {
  return updateDoc(doc(db, ENTRIES, id), { kind: e.kind, cents: e.cents, date: e.date, note: e.note.slice(0, 80), ...stamp(uid) });
}

export function setDeleted(uid: string, id: string, deleted: boolean) {
  return updateDoc(doc(db, ENTRIES, id), { deleted, ...stamp(uid) });
}

export function setEndDate(uid: string, month: string) {
  return updateDoc(doc(db, PLAN), { endDate: month, endDateUpdatedBy: uid, endDateUpdatedAt: serverTimestamp() });
}

/** One-time import of the old Sheet's rows. Uses the Sheet id in the doc id so a re-run skips rows already imported. */
export async function importEntries(uid: string, rows: { sheetId: string; kind: Kind; cents: number; date: string; note: string }[]) {
  for (let i = 0; i < rows.length; i += 400) {
    const batch = writeBatch(db);
    for (const r of rows.slice(i, i + 400)) {
      batch.set(doc(db, ENTRIES, `sheet-${r.sheetId}`), {
        kind: r.kind, cents: r.cents, date: r.date, note: r.note.slice(0, 80), deleted: false, imported: true,
        createdBy: uid, createdAt: serverTimestamp(), ...stamp(uid)
      });
    }
    await batch.commit();
  }
}

// ---------- ntfy alerts (per person, private) ----------

export interface NtfySettings { topic: string; showAmounts: boolean; enabled: boolean }

export function watchNtfy(uid: string, cb: (n: NtfySettings | null) => void): () => void {
  return onSnapshot(doc(db, `users/${uid}/settings/ntfy`), (s) => {
    const v = s.data();
    cb(v ? { topic: String(v.topic), showAmounts: !!v.showAmounts, enabled: v.enabled !== false } : null);
  }, () => cb(null));
}

export function newNtfyTopic(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return 'payback-' + Array.from(bytes, (b) => 'abcdefghijkmnopqrstuvwxyz23456789'[b % 33]).join('');
}

export function saveNtfy(uid: string, n: NtfySettings) {
  return setDoc(doc(db, `users/${uid}/settings/ntfy`), { topic: n.topic, showAmounts: n.showAmounts, enabled: n.enabled, updatedAt: Date.now() });
}

export function removeNtfy(uid: string) {
  return deleteDoc(doc(db, `users/${uid}/settings/ntfy`));
}
