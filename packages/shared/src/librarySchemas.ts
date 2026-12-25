import { trK } from './locale.js';
/** Zod-Schemas der Bibliothek – getrennt von library.ts, damit zod nicht im Startpaket des Browsers landet (0.106) */
import { z } from 'zod';
import { LIBRARY_BULK_MAX, LIBRARY_NAME_MAX } from './library.js';

const name = z.string().trim().min(1, trK("Bitte einen Namen angeben.")).max(LIBRARY_NAME_MAX);
export const libraryFolderSchema = z.object({ name, parentId: z.string().uuid().nullable().default(null) });
export const libraryFolderPatchSchema = z.object({ name: name.optional(), parentId: z.string().uuid().nullable().optional() });
export const libraryFilePatchSchema = z.object({ name: name.optional(), folderId: z.string().uuid().nullable().optional() });
/** `teamId` (0.58): in die Team-Bibliothek des Boards ablegen statt in die Board-Bibliothek */
export const libraryToSchema = z.object({ folderId: z.string().uuid().nullable().default(null), name: name.optional(), teamId: z.string().uuid().optional() });
export const libraryUseSchema = z.object({ fileId: z.string().uuid(), asCover: z.boolean().default(false) });

export const libraryBulkSchema = z.object({
  action: z.enum(['move', 'trash', 'restore', 'delete']),
  fileIds: z.array(z.string().uuid()).min(1).max(LIBRARY_BULK_MAX),
  folderId: z.string().uuid().nullable().optional(),
});
export type LibraryBulk = z.infer<typeof libraryBulkSchema>;
export const libraryUpdateAttachmentsSchema = z.object({ attachmentIds: z.array(z.string().uuid()).max(500).optional() });

export const libraryPublishSchema = z.object({
  mode: z.enum(['none', 'all', 'boards']),
  boardIds: z.array(z.string().uuid()).max(500).default([]),
});
export const libraryTeamSettingsSchema = z.object({ edit: z.enum(['admins', 'members']) });
