import React from "react";
import type { User, Session } from "@supabase/supabase-js";
import { supabase, isSupabaseConfigured } from "./supabase";
import { setStorageUserId } from "./storage";
import { isDemoMode } from "./demoMode";

type AuthState = {
  user: User | null;
  session: Session | null;
  loading: boolean;
  signInWithEmail: (email: string) => Promise<{ error: Error | null }>;
  signInWithPassword: (email: string, password: string) => Promise<{ error: Error | null }>;
  signUp: (email: string, password: string) => Promise<{ error: Error | null }>;
  resetPassword: (email: string) => Promise<{ error: Error | null }>;
  /** False when the server could not be reached and the session is still there. */
  signOut: () => Promise<boolean>;
};

const AuthContext = React.createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<User | null>(null);
  const [session, setSession] = React.useState<Session | null>(null);
  const [loading, setLoading] = React.useState(true);

  React.useEffect(() => {
    if (!supabase) {
      setLoading(false);
      return;
    }

    // Get initial session
    void supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      setUser(session?.user ?? null);
      // Set user ID for scoped localStorage
      setStorageUserId(session?.user?.id ?? null);
      setLoading(false);
    });

    // Listen for auth changes
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      // Update user ID for scoped localStorage
      setStorageUserId(session?.user?.id ?? null);
      setLoading(false);
    });

    return () => subscription.unsubscribe();
  }, []);

  const signInWithEmail = async (email: string) => {
    if (!supabase) {
      return { error: new Error("Supabase not configured") };
    }

    const { error } = await supabase.auth.signInWithOtp({
      email,
      options: {
        emailRedirectTo: window.location.origin,
      },
    });

    return { error: error ? new Error(error.message) : null };
  };

  const signInWithPassword = async (email: string, password: string) => {
    if (!supabase) {
      return { error: new Error("Supabase not configured") };
    }

    const { error } = await supabase.auth.signInWithPassword({
      email,
      password,
    });

    return { error: error ? new Error(error.message) : null };
  };

  const signUp = async (email: string, password: string) => {
    if (!supabase) {
      return { error: new Error("Supabase not configured") };
    }

    const { error } = await supabase.auth.signUp({
      email,
      password,
    });

    return { error: error ? new Error(error.message) : null };
  };

  const resetPassword = async (email: string) => {
    if (!supabase) {
      return { error: new Error("Supabase not configured") };
    }

    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin,
    });

    return { error: error ? new Error(error.message) : null };
  };

  const signOut = async () => {
    if (!supabase) return true;
    const result = await supabase.auth.signOut();
    return !result?.error;
  };

  const value: AuthState = {
    user,
    session,
    loading,
    signInWithEmail,
    signInWithPassword,
    signUp,
    resetPassword,
    signOut,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = React.useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}

export function useRequireAuth() {
  const auth = useAuth();

  // If Supabase is not configured, allow access (local-only mode)
  if (!isSupabaseConfigured()) {
    return { ...auth, isAuthenticated: true };
  }

  // Demo mode bypasses auth so portfolio visitors can explore the board
  // without signing up. Persists to localStorage; never touches Supabase.
  if (isDemoMode()) {
    return { ...auth, isAuthenticated: true, loading: false };
  }

  return { ...auth, isAuthenticated: !!auth.user };
}
