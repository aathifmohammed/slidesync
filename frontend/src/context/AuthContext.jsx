import { createContext, useContext, useEffect, useState } from "react";
import { apiFetch, getStoredToken } from "../api";

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const [token, setToken] = useState(() => getStoredToken());
  const [admin, setAdmin] = useState(null);
  const [loading, setLoading] = useState(Boolean(getStoredToken()));

  useEffect(() => {
    let cancelled = false;
    async function verifySession() {
      if (!token) {
        setAdmin(null);
        setLoading(false);
        return;
      }
      try {
        const data = await apiFetch("/api/auth/me");
        if (!cancelled) {
          setAdmin(data);
        }
      } catch {
        if (!cancelled) {
          localStorage.removeItem("slidesync_token");
          setToken("");
          setAdmin(null);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    verifySession();
    return () => {
      cancelled = true;
    };
  }, [token]);

  const login = async (username, password) => {
    const data = await apiFetch("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    });
    localStorage.setItem("slidesync_token", data.access_token);
    setToken(data.access_token);
    setAdmin({ ...data.admin, is_live: false, viewer_count: 0, active_session: null });
    return data;
  };

  const logout = () => {
    localStorage.removeItem("slidesync_token");
    setToken("");
    setAdmin(null);
  };

  const refreshMe = async () => {
    const data = await apiFetch("/api/auth/me");
    setAdmin(data);
    return data;
  };

  return (
    <AuthContext.Provider value={{ token, admin, loading, login, logout, refreshMe }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  return useContext(AuthContext);
}
