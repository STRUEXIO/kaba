import { useQuery } from '@tanstack/react-query';
import type { DashboardListItem, DashboardPrefs } from '@kaba/shared';
import { api } from './api';

export type DashboardList = { dashboards: DashboardListItem[]; prefs: DashboardPrefs; adminTeams: { id: string; name: string }[] };

export function useDashboards(enabled = true) {
  return useQuery({ queryKey: ['dashboards'], queryFn: () => api.get<DashboardList>('/api/dashboards'), enabled, staleTime: 30_000 });
}
