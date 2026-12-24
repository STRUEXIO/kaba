import { z } from 'zod';

export const cardSearchSchema = z.object({
  q: z.string().trim().max(200).default(''),
  boardId: z.string().uuid().optional(),
  state: z.enum(['active', 'archived', 'all']).default('active'),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export interface CardSearchItem {
  id: string;
  title: string;
  boardId: string;
  boardTitle: string;
  columnTitle: string;
  archivedAt: string | null;
  boardArchived: boolean;
  completedAt: string | null;
  dueAt: string | null;
  dueHasTime: boolean;
  canRestore: boolean;
}

export interface CardSearchResult {
  items: CardSearchItem[];
  total: number;
  hasMore: boolean;
}
