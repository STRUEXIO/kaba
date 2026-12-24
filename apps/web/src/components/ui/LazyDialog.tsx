import { Suspense, useEffect, useState, type ReactNode } from 'react';

/** Dialog erst beim ersten Öffnen laden (0.106). Danach bleibt er eingehängt – Eingaben und Schließen wie gewohnt. */
export function LazyDialog({ open, children }: { open: boolean; children: ReactNode }) {
  const [used, setUsed] = useState(open);
  useEffect(() => {
    if (open) setUsed(true);
  }, [open]);
  return used || open ? <Suspense fallback={null}>{children}</Suspense> : null;
}
