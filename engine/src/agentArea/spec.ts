// Airtable → Postgres step 2, "agent area" (Alex 2026-12-11): Decisions, Activity Log, System Issues and Dulcy Reply
// Agent Events move fully to Postgres. The four tables, field by field, as Airtable has them (live schema read
// 2026-12-11). None of them has a formula, lookup or rollup field, so every value is stored as written.
// Postgres keeps the same record IDs (rec…) and the same field IDs, so every caller works unchanged.

export type FieldType = 'singleLineText' | 'multilineText' | 'url' | 'singleSelect' | 'dateTime' | 'number' | 'multipleRecordLinks';
export interface AreaField { id: string; name: string; type: FieldType; linkedTableId?: string }
export interface AreaTable { id: string; key: AreaKey; name: string; fields: AreaField[]; /** dateTime fields whose latest value stands in for "last modified" on rows copied from Airtable. */ touchedBy: string[] }
export type AreaKey = 'decisions' | 'activity' | 'issues' | 'events';

const f = (id: string, name: string, type: FieldType, linkedTableId?: string): AreaField => ({ id, name, type, ...(linkedTableId ? { linkedTableId } : {}) });

export const AREA_TABLES: AreaTable[] = [
  {
    id: 'tbldkqPZFBxeEVqg3', key: 'decisions', name: 'Decisions', touchedBy: ['fldsYKJsYSN2LfAd7'],
    fields: [
      f('fldxt2f4sQhBHje9E', 'Title', 'singleLineText'), f('fld165gTuw6x42nUz', 'Agent', 'singleSelect'), f('fldtrMYNj5kHZgtf2', 'Status', 'singleSelect'),
      f('fld56YtMn1GufxyOe', 'Client', 'singleLineText'), f('fld0OlnGJ5FFEDCok', 'Issue', 'multilineText'), f('fldxArl8q8r43fq6l', 'Checked', 'multilineText'),
      f('fldNtMhO2GYWd7abK', 'Proposed Fix', 'multilineText'), f('fldqoWVHJsnDSCuZU', 'Details', 'multilineText'), f('fldF1Mzz8TG8SKv82', 'Action', 'singleSelect'),
      f('fldoFEqnb3EOLrCr6', 'Action Input', 'multilineText'), f('fld18bA2Og3RYN6Xs', 'Slack Channel', 'singleLineText'), f('fldYGi5iwSTPu9acZ', 'Slack TS', 'singleLineText'),
      f('fldEaACq14wBicg2r', 'Decided By', 'singleLineText'), f('fldsYKJsYSN2LfAd7', 'Decided At', 'dateTime'), f('fldieK9oRM5evXAkF', 'Result', 'multilineText'),
      f('fldfFXcrX5ZoGbVkp', 'Emails Record', 'singleLineText'),
    ],
  },
  {
    id: 'tbl4DK6tEuy2ZEmbP', key: 'activity', name: 'Activity Log', touchedBy: ['fldZ6krYaZOeCmaxK'],
    fields: [
      f('fldglUB3EzzQVC3ZO', 'Event', 'singleLineText'), f('fldZ6krYaZOeCmaxK', 'When', 'dateTime'), f('fldAOwjBYPCrHZmCS', 'Agent', 'singleSelect'),
      f('fldvkg6fn4bH2bkD2', 'Type', 'singleSelect'), f('fldaF3yo6pfSlARXl', 'Details', 'multilineText'),
      f('fld8Y7XpBp1TkBBHR', 'Campaign', 'multipleRecordLinks', 'tblAVAA6uBPaMj28P'), f('fldGDAB3nxnq0aFZi', 'Lead List', 'multipleRecordLinks', 'tblVOg9BkPOMmnitt'),
      f('fld4yGB92KMRFs3wa', 'Email Account', 'multipleRecordLinks', 'tblMSOBJ0wMgxSg4l'), f('fldochT4jrMAOPgyc', 'Client', 'multipleRecordLinks', 'tblcjRBGJEWh5KgOt'),
      f('fldKsBCwrXLw7PBmp', 'Job ID', 'singleLineText'), f('fldLzQgUEDsg8bKWb', 'EmailBison Campaign ID', 'number'),
    ],
  },
  {
    id: 'tblZvXQongRlV0vsl', key: 'issues', name: 'System Issues', touchedBy: ['fldUve1N9gdMv6lTP', 'fld987UVKzm8db9JP', 'fldbXMDnUa05WIEpH'],
    fields: [
      f('fldWzB0PQnRKmH580', 'Title', 'singleLineText'), f('fldPSwaufqiC5LOs5', 'Source', 'singleSelect'), f('fldM2brGop7OH65B7', 'Status', 'singleSelect'),
      f('fld6vQo2PkK7Z2pVv', 'Signature', 'singleLineText'), f('fldvYmZZ8fMsvf5l0', 'Where', 'singleLineText'), f('fldpOAYlKcEqcvZxq', 'Error', 'multilineText'),
      f('fldQFBKDP7hGZ0hlG', 'Occurrences', 'number'), f('fldbXMDnUa05WIEpH', 'First Seen', 'dateTime'), f('fldUve1N9gdMv6lTP', 'Last Seen', 'dateTime'),
      f('fldqc20AhaO4KwvId', 'Why', 'multilineText'), f('fldAYyN9T53XWonuM', 'Fix', 'multilineText'), f('fld03exyUOIK3dzKC', 'Fix Type', 'singleSelect'),
      f('fld2UNAOEKEjUPiGV', 'Fix Ref', 'url'), f('fldps8hdsXGLcn9R3', 'Rollback', 'multilineText'), f('fldGe3RonGYk26I4O', 'Details JSON', 'multilineText'),
      f('fld01Y7LfoLJKPC6b', 'Decision Record', 'singleLineText'), f('fld987UVKzm8db9JP', 'Applied At', 'dateTime'), f('fld9ALWbV1otQ7lsg', 'Result', 'multilineText'),
    ],
  },
  {
    id: 'tblHznksXyc3DZAUu', key: 'events', name: 'Dulcy Reply Agent Events', touchedBy: ['fldgng5VTX3XiNLWK'],
    fields: [
      f('fldlKUsURw7f2bSRQ', 'Event Key', 'singleLineText'), f('fldun4BpZgyjeT885', 'Email Record ID', 'singleLineText'), f('fldQQKG5xTxrrZ2ka', 'Workspace Record ID', 'singleLineText'),
      f('fldw1k2PFFl9WVDZx', 'Reply ID', 'singleLineText'), f('fldMhznPsjYmLOCI1', 'Event Type', 'singleSelect'), f('fldRe3oVLYFudMurc', 'Intent', 'singleSelect'),
      f('fldIvZn6rRYGcFiQx', 'State', 'singleLineText'), f('fldVPEjp5B3MYgdcF', 'Actor', 'singleSelect'), f('fldgng5VTX3XiNLWK', 'Occurred At', 'dateTime'),
      f('fldnyxeHccV6xD7Rr', 'Summary', 'multilineText'), f('fld3rX6aky1cc7vli', 'Payload JSON', 'multilineText'), f('flddnFGZ644vqEwpL', 'Error', 'multilineText'),
    ],
  },
];

export const AREA_BY_ID = new Map(AREA_TABLES.map((t) => [t.id, t]));
export const AREA_BY_KEY = new Map(AREA_TABLES.map((t) => [t.key, t]));
/** 'decisions' / 'Decisions' / 'tbldkq…' → the table. */
export function areaTable(x: string): AreaTable | undefined {
  const s = String(x ?? '').trim();
  return AREA_BY_ID.get(s) ?? AREA_BY_KEY.get(s.toLowerCase() as AreaKey) ?? AREA_TABLES.find((t) => t.name.toLowerCase() === s.toLowerCase());
}
/** A field of a table by ID or by name (Airtable accepts both). */
export function areaField(t: AreaTable, idOrName: string): AreaField | undefined {
  return t.fields.find((x) => x.id === idOrName) ?? t.fields.find((x) => x.name === idOrName) ?? t.fields.find((x) => x.name.toLowerCase() === String(idOrName).toLowerCase());
}
export const isRecId = (x: unknown): x is string => typeof x === 'string' && /^rec[A-Za-z0-9]{14}$/.test(x);
