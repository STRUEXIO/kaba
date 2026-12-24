import type { MobileConfig } from '@kaba/shared/native';
import * as WebBrowser from 'expo-web-browser';
import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text, View, type TextInputInstance } from 'react-native';
import { AuthError, exchangeCode, parseBrowserReturn, passwordLogin, startBrowserLogin, type LoginResult } from '../src/core/auth';
import { ConnectionError } from '../src/core/connections';
import { probeInstance } from '../src/core/probe';
import { deviceLabel, pkceS256, randomBytes } from '../src/platform/device';
import { manager, useConnections } from '../src/state/connections';
import { Button, Field, Group, Notice, Row } from '../src/ui/kit';
import { useTheme } from '../src/ui/theme';

type Target = { baseUrl: string; host: string; config: MobileConfig; publicUrlDiffers: boolean };

/**
 * Server hinzufügen: Adresse → Prüfung ohne Zugangsdaten → Ziel bestätigen → Anmelden.
 * Mit ?reauth=<Verbindung> nur die Anmeldung, und nur am selben Konto.
 */
export default function AddConnection() {
  const { reauth } = useLocalSearchParams<{ reauth?: string }>();
  const { reload, connections } = useConnections();
  const existing = reauth ? connections.find((c) => c.id === reauth) : undefined;
  const t = useTheme(existing?.accent);
  const [step, setStep] = useState<'address' | 'confirm' | 'login'>(reauth ? 'login' : 'address');
  const [address, setAddress] = useState('');
  const [target, setTarget] = useState<Target | null>(null);
  const [email, setEmail] = useState(existing?.account.email ?? '');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState<null | 'probe' | 'password' | 'browser'>(null);
  const [error, setError] = useState<string | null>(null);
  const passwordRef = useRef<TextInputInstance>(null);

  const probe = async (input: string, next: 'confirm' | 'login') => {
    setError(null);
    setBusy('probe');
    const r = await probeInstance(input, (u, i) => fetch(u, i), { allowHttpLocal: __DEV__ });
    setBusy(null);
    if (!r.ok) return setError(r.message);
    setTarget({ baseUrl: r.baseUrl, host: r.host, config: r.config, publicUrlDiffers: r.publicUrlDiffers });
    setStep(next);
  };

  // Erneute Anmeldung: Server der bestehenden Verbindung prüfen (auch ob es noch dieselbe Installation ist)
  useEffect(() => {
    if (existing && !target) void probe(existing.baseUrl, 'login');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [existing?.id]);

  const finish = async (login: LoginResult) => {
    if (!target) return;
    try {
      if (existing) await manager.reSignIn(existing.id, target.config, login);
      else await manager.addSignedIn(target.baseUrl, target.config, login);
    } catch (e) {
      // Die neue Sitzung wurde nicht übernommen – auf dem Server wieder beenden
      await fetch(`${target.baseUrl}/api/mobile/logout`, { method: 'POST', headers: { authorization: `Bearer ${login.token}`, 'content-type': 'application/json' }, body: '{}' }).catch(() => undefined);
      throw e;
    }
    await reload();
    router.dismissAll();
    router.replace('/boards');
  };

  const run = async (kind: 'password' | 'browser', fn: () => Promise<void>) => {
    setError(null);
    setBusy(kind);
    try {
      await fn();
    } catch (e) {
      setError(e instanceof AuthError || e instanceof ConnectionError ? e.message : 'Die Anmeldung ist fehlgeschlagen. Bitte versuche es erneut.');
    } finally {
      setBusy(null);
    }
  };

  const loginPassword = () =>
    run('password', async () => {
      if (!target) return;
      await finish(await passwordLogin((u, i) => fetch(u, i), target.baseUrl, email.trim(), password, deviceLabel()));
    });

  const loginBrowser = () =>
    run('browser', async () => {
      if (!target) return;
      // Immer über die eingerichtete Adresse: nur dort funktionieren SSO-Rückruf und Passkeys
      const start = await startBrowserLogin(target.config.publicUrl, randomBytes, pkceS256);
      const res = await WebBrowser.openAuthSessionAsync(start.url, start.redirect);
      if (res.type !== 'success') return;
      const back = parseBrowserReturn(res.url, start.state);
      if (!back.ok) {
        if (back.reason === 'cancelled') return;
        throw new AuthError('Die Rückmeldung des Browsers passt nicht zu dieser Anmeldung. Bitte erneut versuchen.', 0);
      }
      await finish(await exchangeCode((u, i) => fetch(u, i), target.baseUrl, back.code, start.verifier, deviceLabel()));
    });

  const auth = target?.config.auth;
  const browserLabel = auth?.oidc ? auth.oidc.label : auth?.passkeys ? 'Im Browser anmelden (auch mit Passkey)' : 'Im Browser anmelden';

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: t.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Stack.Screen options={{ title: existing ? 'Erneut anmelden' : step === 'address' ? 'Server hinzufügen' : (target?.config.instanceName ?? 'Anmelden') }} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 20 }} contentInsetAdjustmentBehavior="automatic">
        {step === 'address' && (
          <>
            <Field
              t={t}
              label="Adresse des KaBa-Servers"
              placeholder="kanban.firma.de"
              value={address}
              onChangeText={setAddress}
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="url"
              keyboardType="url"
              textContentType="URL"
              returnKeyType="next"
              autoFocus
              onSubmitEditing={() => void probe(address, 'confirm')}
            />
            {error && (
              <Notice t={t} kind="error">
                {error}
              </Notice>
            )}
            <Button t={t} title="Weiter" busy={busy === 'probe'} disabled={!address.trim()} onPress={() => void probe(address, 'confirm')} />
            <Text style={{ color: t.inkSoft, fontSize: 14, lineHeight: 20 }}>
              Die App prüft zuerst, ob dort KaBa läuft. Dabei werden keine Zugangsdaten übertragen.
            </Text>
          </>
        )}

        {step === 'confirm' && target && (
          <>
            <Group t={t} title="Gefundener Server" footer="Prüfe die Adresse. Logo und Name allein beweisen nicht, dass es der richtige Server ist.">
              <Row t={t} title={target.config.instanceName} subtitle={target.host} />
              <Row t={t} title="KaBa-Version" right={<Text style={{ color: t.inkSoft }}>{target.config.serverVersion}</Text>} last />
            </Group>
            {target.publicUrlDiffers && (
              <Notice t={t} kind="warn">
                Dieser Server ist unter {hostOf(target.config.publicUrl)} eingerichtet. Die Anmeldung im Browser läuft über diese Adresse.
              </Notice>
            )}
            <Button t={t} title="Mit diesem Server verbinden" onPress={() => setStep('login')} />
            <Button t={t} kind="plain" title="Andere Adresse eingeben" onPress={() => setStep('address')} />
          </>
        )}

        {step === 'login' && !target && busy === 'probe' && <Notice t={t}>Server wird geprüft …</Notice>}
        {step === 'login' && !target && error && (
          <>
            <Notice t={t} kind="error">
              {error}
            </Notice>
            {existing && <Button t={t} title="Erneut versuchen" onPress={() => void probe(existing.baseUrl, 'login')} />}
          </>
        )}

        {step === 'login' && target && auth && (
          <>
            <Text style={{ color: t.inkSoft, fontSize: 15 }}>
              {existing ? `Bitte melde dich erneut als ${existing.account.email} an.` : `Anmelden bei ${target.config.instanceName} (${target.host})`}
            </Text>
            {auth.password && (
              <View style={{ gap: 14 }}>
                <Field
                  t={t}
                  label="E-Mail"
                  value={email}
                  onChangeText={setEmail}
                  autoCapitalize="none"
                  autoCorrect={false}
                  autoComplete="email"
                  keyboardType="email-address"
                  textContentType="username"
                  returnKeyType="next"
                  editable={!existing}
                  onSubmitEditing={() => passwordRef.current?.focus()}
                />
                <Field
                  ref={passwordRef}
                  t={t}
                  label="Passwort"
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  autoComplete="current-password"
                  textContentType="password"
                  returnKeyType="go"
                  onSubmitEditing={loginPassword}
                />
                <Button t={t} title="Anmelden" busy={busy === 'password'} disabled={!email.trim() || !password || !!busy} onPress={loginPassword} />
              </View>
            )}
            {error && (
              <Notice t={t} kind="error">
                {error}
              </Notice>
            )}
            {auth.browser && (
              <View style={{ gap: 8 }}>
                {auth.password && <Text style={{ color: t.inkSoft, textAlign: 'center' }}>oder</Text>}
                <Button t={t} kind={auth.password ? 'secondary' : 'primary'} title={browserLabel} busy={busy === 'browser'} disabled={!!busy} onPress={loginBrowser} />
                <Text style={{ color: t.inkSoft, fontSize: 13, lineHeight: 18 }}>
                  Öffnet die Anmeldeseite deines Servers im Browser. Danach bestätigst du dort „App verbinden“ und kommst automatisch zurück.
                </Text>
              </View>
            )}
          </>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
