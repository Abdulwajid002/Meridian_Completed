import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import api from '../services/api';

/**
 * Authentication context.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. `logout` is defined before the effect that uses it and wrapped in
 *    useCallback, so the dependency array is honest. Previously the effect
 *    referenced a `const` declared 50 lines below it and omitted it from its
 *    deps — it happened to work, but it was a stale-closure bug waiting to
 *    land.
 *
 * 2. Added refreshUser(), so the Profile page can update the cached session
 *    after a save without a full page reload.
 *
 * 3. localStorage reads are wrapped in try/catch. A corrupted
 *    `meridian_user` value used to throw inside useState's initialiser, which
 *    blanks the entire app with no recoverable error.
 */

const AuthContext = createContext();

function readStoredUser() {
  try {
    const saved = localStorage.getItem('meridian_user');
    return saved ? JSON.parse(saved) : null;
  } catch {
    // Corrupt value — discard it rather than crashing on boot.
    localStorage.removeItem('meridian_user');
    return null;
  }
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(readStoredUser);
  const [token, setToken] = useState(() => localStorage.getItem('meridian_token'));
  const [loading, setLoading] = useState(true);

  const logout = useCallback(() => {
    setToken(null);
    setUser(null);
    localStorage.removeItem('meridian_token');
    localStorage.removeItem('meridian_user');
  }, []);

  const persistSession = useCallback((receivedToken, receivedUser) => {
    setToken(receivedToken);
    setUser(receivedUser);
    localStorage.setItem('meridian_token', receivedToken);
    localStorage.setItem('meridian_user', JSON.stringify(receivedUser));
  }, []);

  /** Re-fetch the profile and update the cached copy. */
  const refreshUser = useCallback(async () => {
    try {
      const res = await api.get('/users/profile');
      if (res.data?.user) {
        setUser(res.data.user);
        localStorage.setItem('meridian_user', JSON.stringify(res.data.user));
        return res.data.user;
      }
    } catch {
      // The axios interceptor already handles a 401 by clearing the session.
    }
    return null;
  }, []);

  // Validate the stored token on mount by calling a protected endpoint.
  useEffect(() => {
    let cancelled = false;

    const verifyAuth = async () => {
      if (!token) {
        setLoading(false);
        return;
      }

      try {
        const res = await api.get('/users/profile');
        if (!cancelled && res.data?.user) {
          setUser(res.data.user);
          localStorage.setItem('meridian_user', JSON.stringify(res.data.user));
        }
      } catch (err) {
        if (!cancelled) {
          console.error('Session verification failed:', err.message);
          logout();
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    verifyAuth();
    return () => {
      cancelled = true;
    };
  }, [token, logout]);

  const login = async (email, password) => {
    const response = await api.post('/auth/login', { email, password });
    const { token: receivedToken, user: receivedUser } = response.data;
    persistSession(receivedToken, receivedUser);
    return response.data;
  };

  const requestSignupOtp = async (full_name, email, password) => {
    const response = await api.post('/auth/signup-otp', { full_name, email, password });
    return response.data;
  };

  const verifySignupOtp = async (email, otp) => {
    const response = await api.post('/auth/verify-signup-otp', { email, otp });
    const { token: receivedToken, user: receivedUser } = response.data;
    persistSession(receivedToken, receivedUser);
    return response.data;
  };

  const requestForgotPasswordOtp = async (email) => {
    const response = await api.post('/auth/forgot-password-otp', { email });
    return response.data;
  };

  const verifyForgotPasswordOtp = async (email, otp, new_password) => {
    const response = await api.post('/auth/verify-forgot-password-otp', {
      email,
      otp,
      new_password,
    });
    return response.data;
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        login,
        logout,
        refreshUser,
        requestSignupOtp,
        verifySignupOtp,
        requestForgotPasswordOtp,
        verifyForgotPasswordOtp,
        isAuthenticated: Boolean(token),
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
