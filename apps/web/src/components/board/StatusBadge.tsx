import { createContext, useContext, useMemo, type ReactNode, type CSSProperties } from 'react';
import type { Column, ViewConfig, ColumnColor } from '@kaba/shared';
import { SymbolIcon } from '../ui/SymbolIcon';
export const StatusAppearance = createContext<{config:ViewConfig;columns:Column[]}>({config:{filter:{},sort:'manual',density:'standard'},columns:[]});
const palette:Record<string,string>={green:'#10b981',yellow:'#fbbf24',orange:'#f97316',red:'#f43f5e',purple:'#8b5cf6',blue:'#3b82f6',sky:'#38bdf8',lime:'#84cc16',pink:'#ec4899',gray:'#94a3b8'};
export const statusColor=(c?:ColumnColor|null)=>c==='brand'?'var(--color-accent)':c?.startsWith('#')?c:c?palette[c]:undefined;
export function StatusBadge({column,mode='both',header=false,colorMode='column'}:{column?:Column;mode?:'none'|'icon'|'title'|'both';header?:boolean;colorMode?:'column'|'icon'|'title'|'both'}){
 if(!column||mode==='none')return null;const color=statusColor(column.color);const iconColor=!header||colorMode==='icon'||colorMode==='both';const titleColor=header&&(colorMode==='title'||colorMode==='both');
 return <span title={column.title} aria-label={column.title} data-status-badge={mode} className={header?'inline-flex max-w-full items-center gap-1.5 align-middle':'mr-1 inline-flex max-w-36 items-center gap-1.5 rounded-md px-1.5 py-1 align-middle text-xs font-medium'} style={{'--symbol-color':color,backgroundColor:!header&&color?`color-mix(in srgb, ${color} 18%, transparent)`:undefined,borderLeft:!header&&color?`3px solid ${color}`:undefined} as CSSProperties}>{mode!=='title'&&<span className={iconColor&&color?'symbol-tone':undefined}><SymbolIcon name={column.icon}/></span>}{mode!=='icon'&&<span className={titleColor&&color?'symbol-tone truncate':'truncate'}>{column.title}</span>}</span>;
}
export function ListStatus({id}:{id:string}){const {config,columns}=useContext(StatusAppearance);return <StatusBadge column={columns.find(c=>c.id===id)} mode={config.listStatus??'none'}/>;}

export function StatusProvider({config,columns,children}:{config:ViewConfig;columns:Column[];children:ReactNode}) {const value=useMemo(()=>({config,columns}),[config,columns]);return <StatusAppearance.Provider value={value}>{children}</StatusAppearance.Provider>;}
