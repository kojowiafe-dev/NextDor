"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { AuthUser, SignInPayload, SignUpPayload, UpdateProfilePayload } from "@/lib/auth/api";
import {
  signIn as apiSignIn,
  signInWithGoogle as apiSignInWithGoogle,
  signUp as apiSignUp,
  fetchCurrentUser,
  refreshAccessToken,
  tryRefreshAccessToken,
  setInMemoryRefreshToken,
  signOutApi,
  updateUserProfile as apiUpdateProfile,
  verifyEmail as apiVerifyEmail,
  SignUpResult,
} from "@/lib/auth/api";
import { installRetryOn401 } from "@/lib/auth/retryOn401";
import { API_BASE } from "@/lib/api-config";

type AuthContextValue = {
  user: AuthUser | null;
  token: string | null;
  isAuthenticated: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isOpsAdmin: boolean;
  isVendor: boolean;
  isLoading: boolean;
  login: (payload: SignInPayload) => Promise<AuthUser>;
  loginWithGoogle: (idToken: string) => Promise<AuthUser>;
  register: (payload: SignUpPayload) => Promise<SignUpResult>;
  verifyEmailSession: (payload: { email: string; code: string }) => Promise<AuthUser>;
  setSession: (user: AuthUser, accessToken: string, refreshToken?: string) => void;
  logout: () => Promise<void>;
  updateProfile: (payload: UpdateProfilePayload) => Promise<void>;
};

const AuthContext = createContext<AuthContextValue | null>(null);
const STORAGE_KEY = "nextdor-auth";
const TOKEN_KEY = "nextdor-token";

function isJwtExpired(jwtToken: string): boolean {
  try {
    const parts = jwtToken.split(".");
    if (parts.length !== 3) return false;
    const base64Url = parts[1];
    const base64 = base64Url.replace(/-/g, "+").replace(/_/g, "/");
    const jsonPayload = decodeURIComponent(
      atob(base64)
        .split("")
        .map((c) => "%" + ("00" + c.charCodeAt(0).toString(16)).slice(-2))
        .join("")
    );
    const parsed = JSON.parse(jsonPayload);
    if (typeof parsed.exp !== "number") return false;
    // Expired if current time is past exp minus a 30s buffer
    return Date.now() >= (parsed.exp - 30) * 1000;
  } catch {
    return false;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState(false);
  // Incremented on any explicit login/logout/session change so in-flight initAuth() calls never overwrite a logout
  const authEpochRef = useRef(0);

  // When the backend refuses an access token before it expires (the user was
  // signed out elsewhere, or a stolen refresh token was detected), refresh and
  // retry the request; end the session only if the refresh is refused.
  // Declared before the restore effect below so it is in place for its first check.
  useEffect(() => {
    return installRetryOn401({
      apiBase: API_BASE,
      getToken: () => localStorage.getItem(TOKEN_KEY),
      refresh: tryRefreshAccessToken,
      onRefreshed: (accessToken) => {
        localStorage.setItem(TOKEN_KEY, accessToken);
        if (localStorage.getItem("vendor_token")) localStorage.setItem("vendor_token", accessToken);
        setSessionCookie();
        setToken(accessToken);
      },
      onSessionEnded: () => {
        authEpochRef.current += 1;
        clearSessionCookie();
        setUser(null);
        setToken(null);
        localStorage.removeItem(STORAGE_KEY);
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem("vendor_token");
        localStorage.removeItem("nextdor-refresh-token");
      },
    });
  }, []);

  // Restore and verify session on initial mount
  useEffect(() => {
    let isMounted = true;
    const initEpoch = authEpochRef.current;
    const isStale = () => !isMounted || authEpochRef.current !== initEpoch;

    async function initAuth() {
      try {
        localStorage.removeItem("nextdor-refresh-token");
        const storedUser = localStorage.getItem(STORAGE_KEY);
        const storedToken = localStorage.getItem(TOKEN_KEY);

        if (storedUser && storedToken) {
          const parsedUser = JSON.parse(storedUser) as AuthUser;
          if (!isStale()) {
            setUser(parsedUser);
            setToken(storedToken);
          }

          const expired = isJwtExpired(storedToken);

          if (!expired) {
            setSessionCookie();
            // Token is still active and valid — verify quietly in background
            try {
              const freshUser = await fetchCurrentUser(storedToken);
              if (freshUser && !isStale() && localStorage.getItem(TOKEN_KEY) === storedToken) {
                setUser(freshUser);
                localStorage.setItem(STORAGE_KEY, JSON.stringify(freshUser));
              }
            } catch {
              // Network blip / transient timeout — preserve authenticated session
            }
          } else {
            // Access token expired — attempt silent refresh
            try {
              const newAccessToken = await refreshAccessToken();
              if (isStale()) return;
              if (newAccessToken) {
                setSessionCookie();
                const refreshedUser = await fetchCurrentUser(newAccessToken);
                if (refreshedUser && !isStale()) {
                  setUser(refreshedUser);
                  setToken(newAccessToken);
                  localStorage.setItem(STORAGE_KEY, JSON.stringify(refreshedUser));
                  localStorage.setItem(TOKEN_KEY, newAccessToken);
                  if (refreshedUser.role === "vendor_owner" || refreshedUser.role === "vendor_staff" || refreshedUser.vendorId) {
                    localStorage.setItem("vendor_token", newAccessToken);
                  }
                }
              } else {
                // Refresh failed — both access and refresh tokens expired
                clearSessionCookie();
                if (!isStale()) {
                  setUser(null);
                  setToken(null);
                  localStorage.removeItem(STORAGE_KEY);
                  localStorage.removeItem(TOKEN_KEY);
                  localStorage.removeItem("vendor_token");
                  localStorage.removeItem("nextdor-refresh-token");
                }
              }
            } catch {
              // Refresh endpoint error
            }
          }
        }
      } catch (err) {
        console.warn("Could not restore user session:", err);
      } finally {
        if (isMounted) setHydrated(true);
      }
    }

    initAuth();

    return () => {
      isMounted = false;
    };
  }, []);

function setSessionCookie() {
  if (typeof document !== "undefined") {
    document.cookie = "nextdor_session=1; path=/; max-age=2592000; SameSite=Lax";
  }
}

function clearSessionCookie() {
  if (typeof document !== "undefined") {
    document.cookie = "nextdor_session=; path=/; expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax";
  }
}

  const login = useCallback(async (payload: SignInPayload): Promise<AuthUser> => {
    authEpochRef.current += 1;
    const { user: authUser, accessToken } = await apiSignIn(payload);
    setUser(authUser);
    setToken(accessToken);

    if (typeof window !== "undefined") {
      setSessionCookie();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
      localStorage.setItem(TOKEN_KEY, accessToken);
      if (authUser.role === "vendor_owner" || authUser.role === "vendor_staff" || authUser.vendorId) {
        localStorage.setItem("vendor_token", accessToken);
      }
    }

    return authUser;
  }, []);

  const loginWithGoogle = useCallback(async (idToken: string): Promise<AuthUser> => {
    authEpochRef.current += 1;
    const { user: authUser, accessToken } = await apiSignInWithGoogle(idToken);
    setUser(authUser);
    setToken(accessToken);

    if (typeof window !== "undefined") {
      setSessionCookie();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
      localStorage.setItem(TOKEN_KEY, accessToken);
      if (authUser.role === "vendor_owner" || authUser.role === "vendor_staff" || authUser.vendorId) {
        localStorage.setItem("vendor_token", accessToken);
      }
    }

    return authUser;
  }, []);

  const register = useCallback(async (payload: SignUpPayload): Promise<SignUpResult> => {
    return apiSignUp(payload);
  }, []);

  const verifyEmailSession = useCallback(
    async (payload: { email: string; code: string }): Promise<AuthUser> => {
      authEpochRef.current += 1;
      const { user: authUser, accessToken } = await apiVerifyEmail(payload);
      setUser(authUser);
      setToken(accessToken);

      if (typeof window !== "undefined") {
        setSessionCookie();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
        localStorage.setItem(TOKEN_KEY, accessToken);
        if (authUser.role === "vendor_owner" || authUser.role === "vendor_staff" || authUser.vendorId) {
          localStorage.setItem("vendor_token", accessToken);
        }
      }

      return authUser;
    },
    [],
  );

  const setSession = useCallback(
    (authUser: AuthUser, accessToken: string, refreshToken?: string) => {
      authEpochRef.current += 1;
      setUser(authUser);
      setToken(accessToken);

      if (typeof window !== "undefined") {
        setSessionCookie();
        localStorage.setItem(STORAGE_KEY, JSON.stringify(authUser));
        localStorage.setItem(TOKEN_KEY, accessToken);
        if (refreshToken) {
          setInMemoryRefreshToken(refreshToken);
        }
        if (authUser.role === "vendor_owner" || authUser.role === "vendor_staff" || authUser.vendorId) {
          localStorage.setItem("vendor_token", accessToken);
        }
      }
    },
    [],
  );

  const logout = useCallback(async () => {
    authEpochRef.current += 1;
    setUser(null);
    setToken(null);

    if (typeof window !== "undefined") {
      clearSessionCookie();
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem("vendor_token");
      localStorage.removeItem("nextdor-refresh-token");
    }

    await signOutApi();
  }, []);

  const updateProfile = useCallback(
    async (payload: UpdateProfilePayload) => {
      if (!user) throw new Error("Not authenticated");
      const updated = await apiUpdateProfile(user.id, payload);
      setUser(updated);
      if (typeof window !== "undefined") {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(updated));
      }
    },
    [user],
  );

  const value = useMemo<AuthContextValue>(
    () => ({
      user,
      token,
      isAuthenticated: !!user,
      isAdmin: user?.role === "admin" || user?.role === "super_admin",
      isSuperAdmin: user?.role === "super_admin",
      isOpsAdmin: user?.role === "admin",
      isVendor: user?.role === "vendor_owner" || user?.role === "vendor_staff" || !!user?.vendorId,
      isLoading: !hydrated,
      login,
      loginWithGoogle,
      register,
      verifyEmailSession,
      setSession,
      logout,
      updateProfile,
    }),
    [user, token, hydrated, login, loginWithGoogle, register, verifyEmailSession, setSession, logout, updateProfile],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within AuthProvider");
  }
  return context;
}
