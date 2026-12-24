export const inputCls =
  'min-h-11 w-full rounded-lg border border-[var(--line)] bg-[var(--panel)] px-3 text-base outline-none focus:border-accent sm:min-h-10 sm:text-sm disabled:opacity-60';

export function FormField({ label, hint, children, htmlFor }: { label: string; hint?: React.ReactNode; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-sm font-medium">
        {label}
      </label>
      {children}
      {hint && <p className="text-xs text-[var(--ink-soft)]">{hint}</p>}
    </div>
  );
}
