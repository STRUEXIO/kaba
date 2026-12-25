import { trK } from '../src/locale';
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
      setError(e instanceof AuthError || e instanceof ConnectionError ? e.message : trK("Die Anmeldung ist fehlgeschlagen. Bitte versuche es erneut."));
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
        throw new AuthError(trK("Die Rückmeldung des Browsers passt nicht zu dieser Anmeldung. Bitte erneut versuchen."), 0);
      }
      await finish(await exchangeCode((u, i) => fetch(u, i), target.baseUrl, back.code, start.verifier, deviceLabel()));
    });

  const auth = target?.config.auth;
  const browserLabel = auth?.oidc ? auth.oidc.label : auth?.passkeys ? trK("Im Browser anmelden (auch mit Passkey)") : trK("Im Browser anmelden");

  return (
    <KeyboardAvoidingView style={{ flex: 1, backgroundColor: t.bg }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <Stack.Screen options={{ title: existing ? trK("Erneut anmelden") : step === 'address' ? trK("Server hinzufügen") : (target?.config.instanceName ?? trK("Anmelden")) }} />
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 20, gap: 20 }} contentInsetAdjustmentBehavior="automatic">
        {step === 'address' && (
          <>
            <Field
              t={t}
              label={trK("Adresse des KaBa-Servers")}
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
            <Button t={t} title={trK("Weiter")} busy={busy === 'probe'} disabled={!address.trim()} onPress={() => void probe(address, 'confirm')} />
            <Text style={{ color: t.inkSoft, fontSize: 14, lineHeight: 20 }}>
              {trK("Die App prüft zuerst, ob dort KaBa läuft. Dabei werden keine Zugangsdaten übertragen.")}
            </Text>
          </>
        )}

        {step === 'confirm' && target && (
          <>
            <Group t={t} title={trK("Gefundener Server")} footer="Prüfe die Adresse. Logo und Name allein beweisen nicht, dass es der richtige Server ist.">
              <Row t={t} title={target.config.instanceName} subtitle={target.host} />
              <Row t={t} title="KaBa-Version" right={<Text style={{ color: t.inkSoft }}>{target.config.serverVersion}</Text>} last />
            </Group>
            {target.publicUrlDiffers && (
              <Notice t={t} kind="warn">
                {trK("Dieser Server ist unter")} {hostOf(target.config.publicUrl)} {trK("eingerichtet. Die Anmeldung im Browser läuft über diese Adresse.")}
              </Notice>
            )}
            <Button t={t} title={trK("Mit diesem Server verbinden")} onPress={() => setStep('login')} />
            <Button t={t} kind="plain" title={trK("Andere Adresse eingeben")} onPress={() => setStep('address')} />
          </>
        )}

        {step === 'login' && !target && busy === 'probe' && <Notice t={t}>{trK("Server wird geprüft …")}</Notice>}
        {step === 'login' && !target && error && (
          <>
            <Notice t={t} kind="error">
              {error}
            </Notice>
            {existing && <Button t={t} title={trK("Erneut versuchen")} onPress={() => void probe(existing.baseUrl, 'login')} />}
          </>
        )}

        {step === 'login' && target && auth && (
          <>
            <Text style={{ color: t.inkSoft, fontSize: 15 }}>
              {existing ? trK("Bitte melde dich erneut als {0} an.", existing.account.email) : trK("Anmelden bei {0} ({1})", target.config.instanceName, target.host)}
            </Text>
            {auth.password && (
              <View style={{ gap: 14 }}>
                <Field
                  t={t}
                  label={trK("E-Mail")}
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
                  label={trK("Passwort")}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                  autoComplete="current-password"
                  textContentType="password"
                  returnKeyType="go"
                  onSubmitEditing={loginPassword}
                />
                <Button t={t} title={trK("Anmelden")} busy={busy === 'password'} disabled={!email.trim() || !password || !!busy} onPress={loginPassword} />
              </View>
            )}
            {error && (
              <Notice t={t} kind="error">
                {error}
              </Notice>
            )}
            {auth.browser && (
              <View style={{ gap: 8 }}>
                {auth.password && <Text style={{ color: t.inkSoft, textAlign: 'center' }}>{trK("oder")}</Text>}
                <Button t={t} kind={auth.password ? 'secondary' : 'primary'} title={browserLabel} busy={busy === 'browser'} disabled={!!busy} onPress={loginBrowser} />
                <Text style={{ color: t.inkSoft, fontSize: 13, lineHeight: 18 }}>
                  {trK("Öffnet die Anmeldeseite deines Servers im Browser. Danach bestätigst du dort „App verbinden“ und kommst automatisch zurück.")}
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
