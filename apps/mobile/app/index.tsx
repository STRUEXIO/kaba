import { Redirect } from 'expo-router';
import { useConnections } from '../src/state/connections';

/** Start: ohne Verbindung zur Begrüßung, sonst zur letzten Verbindung */
export default function Index() {
  const { ready, active } = useConnections();
  if (!ready) return null;
  return <Redirect href={active ? '/boards' : '/willkommen'} />;
}
