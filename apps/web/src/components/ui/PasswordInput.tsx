import { trK } from '../../locale';
import { forwardRef, useState, type InputHTMLAttributes } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { cx } from './ui';

/** Passwortfeld mit Anzeigen/Verbergen-Schalter */
export const PasswordInput = forwardRef<HTMLInputElement, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>>(function PasswordInput(
  { className, ...rest },
  ref,
) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <input ref={ref} type={show ? 'text' : 'password'} spellCheck={false} autoCapitalize="off" {...rest} className={cx(className, 'pr-12')} />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? trK("Passwort verbergen") : trK("Passwort anzeigen")}
        aria-pressed={show}
        className="absolute top-1/2 right-1 inline-flex size-10 -translate-y-1/2 items-center justify-center rounded-lg text-[var(--ink-soft)] hover:text-[var(--ink)]"
      >
        {show ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </div>
  );
});
