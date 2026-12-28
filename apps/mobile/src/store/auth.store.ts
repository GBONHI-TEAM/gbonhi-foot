import { create, type StoreApi, type UseBoundStore } from 'zustand';
import type { User, Session } from '@supabase/supabase-js';

interface AuthState {
  user: User | null;
  session: Session | null;
  isLoading: boolean;
  // Sortie VOLONTAIRE en cours (déconnexion / suppression de compte / retour à
  // l'inscription). Tant que c'est vrai, l'AuthGate ne force plus « vérifie ton
  // numéro » ni l'écran OTP : il purge les parcours en cours et ramène l'utilisateur
  // vers `authResetTarget` dès que la session est réellement nulle. Évite de rester
  // coincé sur la vérification du numéro après suppression du compte.
  authResetting: boolean;
  authResetTarget: string | null;
  // OTP SMS vérifié pour la session d'auth EN COURS (mémoire uniquement,
  // jamais persisté). Décision 28/12 : toute NOUVELLE connexion (Google,
  // Apple, téléphone, inscription) repasse par le code SMS, même si le
  // numéro est déjà connu. Une session restaurée au redémarrage de l'app
  // est considérée vérifiée (pas de code à chaque ouverture).
  phoneOtpVerified: boolean;
  // L'écran OTP vient de valider un code qui va créer la session
  // (connexion/inscription téléphone) : le prochain SIGNED_IN ne doit pas
  // redemander un code. Consommé une seule fois par l'AuthGate.
  otpSessionExpected: boolean;
  setSession: (session: Session | null) => void;
  setUser: (user: User | null) => void;
  setLoading: (isLoading: boolean) => void;
  setPhoneOtpVerified: (verified: boolean) => void;
  expectOtpSession: () => void;
  consumeOtpSession: () => boolean;
  beginAuthReset: (target?: string) => void;
  endAuthReset: () => void;
  reset: () => void;
}

export const useAuthStore: UseBoundStore<StoreApi<AuthState>> = create<AuthState>((set) => ({
  user: null,
  session: null,
  isLoading: true,
  authResetting: false,
  authResetTarget: null,
  phoneOtpVerified: false,
  otpSessionExpected: false,
  setSession: (session) => set({ session, user: session?.user ?? null }),
  setUser: (user) => set({ user }),
  setLoading: (isLoading) => set({ isLoading }),
  setPhoneOtpVerified: (verified) => set({ phoneOtpVerified: verified }),
  expectOtpSession: () => set({ otpSessionExpected: true }),
  consumeOtpSession: () => {
    const expected = useAuthStore.getState().otpSessionExpected;
    if (expected) set({ otpSessionExpected: false });
    return expected;
  },
  beginAuthReset: (target = '/(auth)/login') =>
    set({ authResetting: true, authResetTarget: target, phoneOtpVerified: false, otpSessionExpected: false }),
  endAuthReset: () => set({ authResetting: false, authResetTarget: null }),
  reset: () => set({ user: null, session: null, isLoading: false, authResetting: false, authResetTarget: null, phoneOtpVerified: false, otpSessionExpected: false }),
}));
