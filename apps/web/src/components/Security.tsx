import { trK, uiRegion } from '../locale';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Fingerprint, LogIn, Plus, Smartphone, Trash2 } from 'lucide-react';
import type { LoginProvider } from '@kaba/shared';
import { api } from '../lib/api';
import { signIn, signOut, useMe, usePublicConfig } from '../lib/auth';
import { queryClient } from '../lib/board';
import { deletePasskey, linkOidc, listAccounts, listPasskeys, passkeysSupported, registerPasskey, unlinkOidc, loginErrorText } from '../lib/sso';
import { isNotFresh } from '../lib/freshSession';
import { toast } from '../lib/toast';
import { Button } from './ui/ui';

const fmt = new Intl.DateTimeFormat(uiRegion(), { dateStyle: 'medium' });

/** Verbundene Anmeldewege der Person (credential = Passwort, oidc = Anmeldedienst) */
export function useAccounts() {
  return useQuery({ queryKey: ['me', 'accounts'], queryFn: listAccounts });
}

function defaultName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'Mac';
  if (/Windows/.test(ua)) return trK("Windows-PC");
  return trK("Dieses Gerät");
}

export function SecuritySection() {
  const { data: cfg } = usePublicConfig();
  const { data: accounts } = useAccounts();
  const canPasskey = !!cfg?.login?.passkeys && passkeysSupported();
  const { data: passkeys } = useQuery({ queryKey: ['me', 'passkeys'], queryFn: listPasskeys, enabled: !!cfg?.login?.passkeys });
  const [busy, setBusy] = useState(false);
  const [reauth, setReauth] = useState(false);
  const fail = (err: unknown) => { if (isNotFresh(err)) setReauth(true); else toast.error((err as Error).message); };
  const [passkeyName, setPasskeyName] = useState(defaultName);
  const providers = useQuery({ queryKey: ['me', 'identity-providers'], queryFn: () => api.get<LoginProvider[]>('/api/me/identity-providers') });
  const linkedIds = accounts?.filter((id) => id === 'oidc' || id.startsWith('oidc-')) ?? [];
  const available = providers.data ?? [];
  const listed = [...available, ...(providers.isPending ? [] : linkedIds).filter((id) => !available.some((p) => p.id === id)).map((id) => ({ id, label: trK("Nicht verfügbarer Anmeldeanbieter") }))];
  const outcome = new URLSearchParams(location.search).get('anmeldung');

  return (
    <section className="flex flex-col gap-4">
      <h2 className="text-lg font-semibold">{trK("Anmeldung")}</h2>

      {outcome === 'verbunden' && <p role="status" className="text-sm text-emerald-700 dark:text-emerald-300">{trK("Firmenkonto verbunden. Du kannst dich jetzt über den Anbieter anmelden.")}</p>}
      {outcome === 'fehler' && <p role="alert" className="text-sm text-rose-600">{loginErrorText('oidc_failed')}</p>}
      {reauth && <Reauth hasPassword={!!accounts?.includes('credential')} onDone={() => setReauth(false)} />}
      {providers.error && <p role="alert" className="text-sm">{trK("Anmeldeanbieter konnten nicht geladen werden.")}</p>}
      {!!listed.length && <p className="text-sm text-[var(--ink-soft)]">{trK("Verbinde dein Firmenkonto einmal hier. Verwende dieselbe E-Mail-Adresse wie in KaBa. Danach genügt der Anbieter-Knopf auf der Anmeldeseite. Ist deine letzte Anmeldung länger her, fragt KaBa vorher kurz nach.")}</p>}
      {listed.map((provider) => {
        const linked = linkedIds.includes(provider.id);
        return <div key={provider.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--line)] p-3">
          <LogIn size={18} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />
          <div className="min-w-0 flex-1 text-sm"><p className="font-medium break-words">{provider.label}</p><p className="text-xs text-[var(--ink-soft)]">{linked ? trK("Verbunden") : trK("Noch nicht verbunden")}</p></div>
          <Button disabled={busy || !accounts} onClick={async () => {
            if (linked && !window.confirm(trK("Verknüpfung entfernen? Richte vorher einen anderen Anmeldeweg ein."))) return;
            setBusy(true);
            try {
              if (linked) { await unlinkOidc(provider.id); await queryClient.invalidateQueries({ queryKey: ['me', 'accounts'] }); }
              else await linkOidc(provider.id);
            } catch (err) { fail(err); } finally { setBusy(false); }
          }}>{linked ? trK("Trennen") : trK("Verbinden")}</Button>
        </div>;
      })}

      {cfg?.login?.passkeys && (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-[var(--ink-soft)]">
            {trK("Mit einem Passkey meldest du dich per Fingerabdruck, Gesichtserkennung oder Geräte-PIN an – ohne Passwort. Er wird auf deinem Gerät bzw. im Passwort-Manager gespeichert.")}
          </p>
          {!!passkeys?.length && (
            <ul className="flex flex-col divide-y divide-[var(--line)] rounded-xl border border-[var(--line)]">
              {passkeys.map((p) => (
                <li key={p.id} className="flex items-center gap-3 px-3 py-2">
                  <Fingerprint size={18} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">{p.name || 'Passkey'}</p>
                    <p className="truncate text-xs text-[var(--ink-soft)]">
                      {p.createdAt ? trK("angelegt am {0}", fmt.format(new Date(p.createdAt))) : ''}
                      {p.backedUp ? (" " + trK("· auf mehreren Geräten verfügbar")) : ''}
                    </p>
                  </div>
                  <button
                    aria-label={trK("Passkey „{0}“ entfernen", p.name || 'Passkey')}
                    className="inline-flex size-11 items-center justify-center rounded-md text-[var(--ink-soft)] hover:text-rose-600"
                    onClick={async () => {
                      if (!window.confirm(trK("Passkey „{0}“ entfernen? Mit diesem Gerät meldest du dich danach wieder anders an.", p.name || 'Passkey'))) return;
                      try { await deletePasskey(p.id); await queryClient.invalidateQueries({ queryKey: ['me', 'passkeys'] }); }
                      catch (err) { fail(err); }
                    }}
                  >
                    <Trash2 size={16} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {canPasskey ? (
            <form className="flex flex-wrap items-end gap-3" onSubmit={(e) => e.preventDefault()}>
            <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">{trK("Name für den Passkey")}
              <input className="min-h-11 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-3" value={passkeyName} onChange={(e) => setPasskeyName(e.target.value)} maxLength={80} />
            </label>
            <Button type="button"
              className="self-start"
              disabled={busy}
              onClick={async () => {
                const name = passkeyName;
                setBusy(true);
                try {
                  if (await registerPasskey(name.trim() || defaultName())) {
                    toast.info(trK("Passkey angelegt. Ab jetzt kannst du dich damit anmelden."));
                    void queryClient.invalidateQueries({ queryKey: ['me', 'passkeys'] });
                  }
                } catch (err) {
                  fail(err);
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Plus size={16} /> {trK("Passkey hinzufügen")}
            </Button>
            </form>
          ) : (
            <p className="text-xs text-[var(--ink-soft)]">{trK("Dieser Browser unterstützt keine Passkeys.")}</p>
          )}
        </div>
      )}
    </section>
  );
}

interface AppSession {
  id: string;
  device: string;
  createdAt: string;
  lastSeenAt: string;
}

/** Angemeldete KaBa-Apps (0.56): sehen und einzeln abmelden – z. B. bei verlorenem Handy */
export function AppSessionsSection() {
  const { data: sessions } = useQuery({ queryKey: ['me', 'app-sessions'], queryFn: () => api.get<AppSession[]>('/api/mobile/sessions') });
  if (!sessions?.length) return null;
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{trK("Angemeldete Apps")}</h2>
      <p className="text-sm text-[var(--ink-soft)]">{trK("Diese Geräte nutzen dein Konto über die KaBa-App. Abmelden beendet dort sofort den Zugriff.")}</p>
      <ul className="flex flex-col divide-y divide-[var(--line)] rounded-xl border border-[var(--line)]">
        {sessions.map((s) => (
          <li key={s.id} className="flex items-center gap-3 px-3 py-2">
            <Smartphone size={18} className="shrink-0 text-[var(--ink-soft)]" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium">{s.device}</p>
              <p className="text-xs text-[var(--ink-soft)]">
                {trK("Verbunden")} {fmt.format(new Date(s.createdAt))} {trK("· zuletzt aktiv")} {fmt.format(new Date(s.lastSeenAt))}
              </p>
            </div>
            <Button
              size="sm"
              onClick={async () => {
                if (!window.confirm(trK("„{0}“ abmelden? Die App auf diesem Gerät muss sich danach neu anmelden.", s.device))) return;
                try {
                  await api.del(`/api/mobile/sessions/${s.id}`);
                  toast.info(trK("Die App wurde abgemeldet."));
                } catch (err) {
                  toast.error((err as Error).message);
                }
                void queryClient.invalidateQueries({ queryKey: ['me', 'app-sessions'] });
              }}
            >
              {trK("Abmelden")}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** Sicherheitsbestätigung ohne Umweg: Passwort ergibt eine frische Sitzung; ohne Passwort neu anmelden und zurück. */
function Reauth({ hasPassword, onDone }: { hasPassword: boolean; onDone: () => void }) {
  const { data: me } = useMe();
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [wrong, setWrong] = useState(false);
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-amber-400/60 p-3" data-reauth>
      <p className="text-sm">{trK("Zur Sicherheit bestätige bitte kurz, dass du es bist. Deine letzte Anmeldung ist länger als einen Tag her.")}</p>
      {hasPassword && me ? (
        <form className="flex flex-wrap items-end gap-3" onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true); setWrong(false);
          try {
            await signIn(me.email, password);
            setPassword('');
            toast.info(trK("Bestätigt. Tippe jetzt noch einmal auf die gewünschte Aktion."));
            onDone();
          } catch { setWrong(true); } finally { setBusy(false); }
        }}>
          <label className="flex min-w-0 flex-1 flex-col gap-1 text-sm">{trK("Dein Passwort")}
            <input type="password" autoComplete="current-password" required className="min-h-11 rounded-lg border border-[var(--line)] bg-[var(--panel)] px-3" value={password} onChange={(e) => setPassword(e.target.value)} />
          </label>
          <Button type="submit" disabled={busy}>{trK("Bestätigen")}</Button>
          {wrong && <p role="alert" className="w-full text-sm text-rose-600">{trK("Das Passwort stimmt nicht. Versuch es noch einmal.")}</p>}
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-sm text-[var(--ink-soft)]">{trK("Melde dich einmal neu an. Danach kommst du hierher zurück.")}</p>
          <Button onClick={() => void signOut('/profil')}>{trK("Neu anmelden")}</Button>
        </div>
      )}
    </div>
  );
}
