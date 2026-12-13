// Helpers for stored values, shared by the board record and the sprint log.
import { createHash } from 'node:crypto';

/** A digest of a value's JSON, so the same content is recognised when it comes again. */
export const digest = (value: unknown) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);

/** A time as a fixed-width part of a key or ID, so they sort by time. */
export const pad = (at: number) => String(at).padStart(13, '0');

/** A value's size as app storage counts it. */
export const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
