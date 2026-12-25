import { trK } from './locale.js';
import { z } from 'zod';

/** Nur übergebene Schalter ändern, damit parallele Geräte andere Schalter erhalten. */
export const navigationPrefsPatchSchema = z.object({
  showOverview: z.boolean().optional(),
  showPlanning: z.boolean().optional(),
}).strict().refine((v) => Object.keys(v).length > 0, trK("Mindestens eine Einstellung angeben."));
