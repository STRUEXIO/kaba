import { trK } from '../locale';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Copy, AlertTriangle } from 'lucide-react';
import type { AdminSettings, IdentityProviderView } from '@kaba/shared';
import { newUuid } from '../lib/board';
import { api } from '../lib/api';
import { toast } from '../lib/toast';
import { FormField, inputCls } from './ui/FormField';
import { PasswordInput } from './ui/PasswordInput';
import { Button, cx } from './ui/ui';
import { writeClipboard } from '../lib/clipboard';

const PRESETS: { name: string; issuer: string; label: string; hint: string }[] = [
  {
    name: 'Microsoft 365 / Entra ID',
    issuer: 'https://login.microsoftonline.com/<Verzeichnis-ID>/v2.0',
    label: trK("Mit Microsoft anmelden"),
    hint: trK("Entra ID → App-Registrierungen → Neue Registrierung (Web, Umleitungs-URI siehe unten). Verzeichnis-ID und Anwendungs-ID stehen in der Übersicht, das Secret unter „Zertifikate & Geheimnisse“."),
  },
  {
    name: 'Google Workspace',
    issuer: 'https://accounts.google.com',
    label: trK("Mit Google anmelden"),
    hint: trK("Google Cloud Console → APIs & Dienste → Anmeldedaten → OAuth-Client-ID (Webanwendung). Den Organisationszugang in der Google-Administration festlegen."),
  },
  {
    name: trK("Authentik"),
    issuer: 'https://auth.example.de/application/o/<slug>/',
    label: trK("Mit Vereins-Konto anmelden"),
    hint: trK("Authentik → Anwendungen → Anbieter „OAuth2/OpenID“ (vertraulich) anlegen, Umleitungs-URI siehe unten."),
  },
  {
    name: 'Keycloak',
    issuer: 'https://sso.example.de/realms/<realm>',
    label: trK("Mit Single Sign-on anmelden"),
    hint: trK("Keycloak → Clients → Client anlegen (OpenID Connect, Client-Authentifizierung an), gültige Umleitungs-URI siehe unten."),
  },
];

export function OidcSettingsForm({ settings }: { settings: AdminSettings }) {
  const qc = useQueryClient();
  const providers = useQuery({ queryKey: ['identity-admin'], queryFn: () => api.get<{ items: IdentityProviderView[]; teams: { id: string; name: string }[] }>('/api/admin/identity-providers') });
  const [editing, setEditing] = useState<IdentityProviderView | null>(null);
  const items = providers.data?.items ?? settings.identityProviders;
  function add() {
    const id = 'oidc-' + newUuid();
    setEditing({ id, version: 0, label: '', issuer: '', clientId: '', scopes: 'openid profile email', teamId: null,
      enabled: true, hidePassword: false, hasSecret: false, secretUnreadable: false,
      callbackUrl: settings.publicUrl.replace(/\/$/, '') + '/api/auth/callback/' + id });
  }
  return <div className="space-y-5">
    <p className="text-sm text-[var(--ink-soft)]">{trK("Verwalte mehrere Firmenanmeldungen wie Keycloak oder Microsoft Entra ID. Neue Mitglieder richten zuerst ihr eingeladenes KaBa-Konto ein und verbinden danach ihr Firmenkonto unter Profil → Anmeldung. Gleiche E-Mail-Adressen werden nicht automatisch verknüpft.")}</p>
    {providers.error && <p role="alert">{trK("Die Anbieter konnten nicht geladen werden. Bitte lade die Seite neu.")}</p>}
    {!editing && <>
      {items.map((p) => <div key={p.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-[var(--line)] p-4">
        <div className="min-w-0 flex-1"><p className="font-medium break-words">{p.label}</p><p className="text-sm text-[var(--ink-soft)]">{p.enabled ? trK("Aktiv") : trK("Deaktiviert")} · {p.teamId ? providers.data?.teams.find((t) => t.id === p.teamId)?.name ?? trK("Team nicht mehr vorhanden") : trK("Alle Konten")}</p>{p.secretUnreadable && <p className="text-sm text-rose-600">{trK("Client-Secret neu eintragen")}</p>}</div>
        <Button onClick={() => setEditing(p)} aria-label={trK("{0} bearbeiten", p.label)}>{trK("Bearbeiten")}</Button>
      </div>)}
      {!items.length && <p className="text-sm text-[var(--ink-soft)]">{trK("Noch kein Anmeldeanbieter eingerichtet. Passwort und Passkeys stehen weiterhin zur Verfügung.")}</p>}
      <Button variant="primary" onClick={add}>{trK("Anbieter hinzufügen")}</Button>
    </>}
    {editing && <ProviderForm key={editing.id + ':' + editing.version} o={editing} teams={providers.data?.teams ?? []} onCancel={() => setEditing(null)} onSaved={() => {
      setEditing(null); void qc.invalidateQueries({ queryKey: ['identity-admin'] }); void qc.invalidateQueries({ queryKey: ['admin-settings'] }); void qc.invalidateQueries({ queryKey: ['config'] });
    }} />}
  </div>;
}

function ProviderForm({ o, teams, onCancel, onSaved }: { o: IdentityProviderView; teams: { id: string; name: string }[]; onCancel: () => void; onSaved: () => void }) {
  const fixed = o.hasSecret || o.id === 'oidc';
  const [teamId, setTeamId] = useState(o.teamId ?? '');
  const [enabled, setEnabled] = useState(o.enabled);
  const [label, setLabel] = useState(o.label || trK("Mit Single Sign-on anmelden"));
  const [issuer, setIssuer] = useState(o.issuer);
  const [clientId, setClientId] = useState(o.clientId);
  const [secret, setSecret] = useState('');
  const [scopes, setScopes] = useState(o.scopes);
  const [hidePassword, setHidePassword] = useState(o.hidePassword);
  const [hint, setHint] = useState<string | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="flex flex-col gap-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          await api.put<IdentityProviderView>('/api/admin/identity-providers', {
            id: o.id, expectedVersion: o.version, teamId: teamId || null,
            enabled,
            label: label.trim(),
            issuer: issuer.trim(),
            clientId: clientId.trim(),
            clientSecret: secret || undefined,
            scopes: scopes.trim(),
            hidePassword,
          });
          onSaved();
          setSecret('');
          toast.info(enabled ? trK("Gespeichert – die Anmeldeseite zeigt jetzt den Knopf.") : trK("Gespeichert."));
        } catch (err) {
          toast.error((err as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p className="text-sm text-[var(--ink-soft)]">
        {trK("Anmeldung über den Anmeldedienst eurer Organisation (OpenID Connect) – z. B. Microsoft 365, Google Workspace, Authentik oder Keycloak. Passwort und Passkeys funktionieren weiterhin.")}
      </p>

      <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="size-5 accent-[var(--color-accent)]" />
        {trK("Diesen Anbieter einschalten")}
      </label>

      {!fixed && <div className="flex flex-wrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            type="button"
            className="min-h-11 rounded-full border border-[var(--line)] px-3 text-xs hover:border-accent"
            onClick={() => {
              if (!issuer || window.confirm(trK("Adresse und Beschriftung für „{0}“ vorbelegen?", p.name))) {
                setIssuer(p.issuer);
                setLabel(p.label);
                setHint(p.hint);
                setCheck(null);
              }
            }}
          >
            {p.name}
          </button>
        ))}
      </div>
      }
      {hint && <p className="rounded-lg bg-accent-soft/50 p-3 text-xs">{hint}</p>}

      <FormField label={trK("Umleitungs-URI (beim Anbieter eintragen)")} hint={trK("Auch „Redirect URI“ oder „Callback URL“ genannt.")}>
        <div className="flex gap-2">
          <input className={cx(inputCls, 'font-mono text-xs sm:text-xs')} value={o.callbackUrl} readOnly onFocus={(e) => e.target.select()} aria-label={trK("Umleitungs-URI")} />
          <Button
            type="button"
            onClick={async () => {
              try {
                await writeClipboard(o.callbackUrl);
                toast.info(trK("Kopiert."));
              } catch {
                toast.info(trK("Bitte markieren und kopieren."));
              }
            }}
          >
            <Copy size={16} aria-hidden /> {trK("Kopieren")}
          </Button>
        </div>
      </FormField>

      <FormField label={trK("Adresse des Anmeldedienstes (Issuer)")} htmlFor="oidc-issuer" hint={trK("Die Basisadresse oder direkt die …/.well-known/openid-configuration.")}>
        <div className="flex gap-2">
          <input id="oidc-issuer" className={inputCls} disabled={fixed} value={issuer} onChange={(e) => (setIssuer(e.target.value), setCheck(null))} placeholder="https://…" inputMode="url" />
          <Button
            type="button"
            disabled={!issuer.trim()}
            onClick={async () => {
              setCheck(null);
              try { setCheck(await api.post<{ ok: boolean; message: string }>('/api/admin/settings/oidc/test', { issuer: issuer.trim() })); } catch (err) { setCheck({ ok: false, message: (err as Error).message }); }
            }}
          >
            {trK("Prüfen")}
          </Button>
        </div>
      </FormField>
      {check && (
        <p role="status" className={cx('flex items-start gap-2 text-sm', check.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-rose-700 dark:text-rose-300')}>
          {check.ok ? <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> : <AlertTriangle size={16} className="mt-0.5 shrink-0" />}
          {check.message}
        </p>
      )}
      <FormField label={trK("Client-ID")} htmlFor="oidc-client">
        <input id="oidc-client" className={inputCls} disabled={fixed} value={clientId} onChange={(e) => setClientId(e.target.value)} autoComplete="off" />
      </FormField>
      <FormField
        label={trK("Client-Secret")}
        htmlFor="oidc-secret"
        hint={
          o.secretUnreadable
            ? trK("Das gespeicherte Secret ist nicht mehr lesbar (KABA_SECRET geändert?) – bitte neu eintragen.")
            : o.hasSecret
              ? trK("Gespeichert. Leer lassen, um es zu behalten.")
              : trK("Wird verschlüsselt gespeichert und nie wieder angezeigt.")
        }
      >
        <PasswordInput id="oidc-secret" className={inputCls} value={secret} onChange={(e) => setSecret(e.target.value)} autoComplete="new-password" placeholder={o.hasSecret ? '••••••••' : ''} />
      </FormField>
      <FormField label={trK("Beschriftung des Knopfs")} htmlFor="oidc-label">
        <input id="oidc-label" className={inputCls} value={label} onChange={(e) => setLabel(e.target.value)} maxLength={60} />
      </FormField>

      <FormField label={trK("Zulassen für")} htmlFor="oidc-team" hint={trK("Die Team-Zuordnung erlaubt die Anmeldung nur vorhandenen Mitgliedern. Sie erteilt keine Team- oder Boardrechte.")}>
        <select id="oidc-team" className={inputCls} disabled={fixed} value={teamId} onChange={(e) => setTeamId(e.target.value)}>
          <option value="">{trK("Alle vorhandenen Konten")}</option>
          {teams.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          {teamId && !teams.some((t) => t.id === teamId) && <option value={teamId}>{trK("Team nicht mehr vorhanden")}</option>}
        </select>
      </FormField>
      {fixed && <p className="text-xs text-[var(--ink-soft)]">{trK("Issuer, Client-ID und Team bleiben zum Schutz vorhandener Kontoverknüpfungen fest. Für einen Wechsel legst du einen neuen Anbieter an und deaktivierst den bisherigen.")}</p>}

      <label className="flex items-start gap-3 rounded-xl border border-[var(--line)] p-3">
        <input type="checkbox" checked={hidePassword} onChange={(e) => setHidePassword(e.target.checked)} className="mt-0.5 size-5 accent-[var(--color-accent)]" />
        <span>
          <span className="block text-sm font-medium">{trK("Passwort-Anmeldung einklappen")}</span>
          <span className="text-xs text-[var(--ink-soft)]">
            {trK("Die Anmeldeseite zeigt dann nur Single Sign-on und Passkey; „Mit Passwort anmelden“ bleibt als kleiner Link (Notzugang für Admins).")}
          </span>
        </span>
      </label>

      <details className="text-sm">
        <summary className="min-h-11 cursor-pointer py-2 text-[var(--ink-soft)]">{trK("Erweitert")}</summary>
        <FormField label="Scopes" htmlFor="oidc-scopes">
          <input id="oidc-scopes" className={inputCls} value={scopes} onChange={(e) => setScopes(e.target.value)} />
        </FormField>
      </details>

      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel} disabled={busy}>{trK("Abbrechen")}</Button>
        <Button type="submit" variant="primary" disabled={busy}>
          {trK("Speichern")}
        </Button>
      </div>
    </form>
  );
}
