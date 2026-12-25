import { currentLanguage } from '@kaba/shared';
import { hasAnyDraft } from '../lib/drafts';

export function LanguagePicker() {
  const lang = currentLanguage();
  return (
    <select
      className="min-h-11 max-w-28 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-2 text-sm"
      aria-label="Sprache / Language"
      value={lang}
      onChange={(event) => {
        const next = event.target.value;
        if (hasAnyDraft() && !window.confirm(lang === 'de' ? 'Seite neu laden und Sprache wechseln?' : 'Reload and switch languages?')) {
          event.target.value = lang;
          return;
        }
        const url = new URL(location.href);
        url.searchParams.set('lang', next);
        location.replace(url.href);
      }}
    >
      <option value="de" lang="de">Deutsch</option>
      <option value="en" lang="en">English</option>
    </select>
  );
}
