export const API_BASE = (import.meta.env.VITE_API_URL || "http://localhost:8000").replace(/\/+$/, "");

export function getWsUrl(roomCode, role = "viewer", token = "") {
  const wsBase = API_BASE.replace(/^http/, "ws");
  const params = new URLSearchParams();
  if (role) params.set("role", role);
  if (role === "admin" && token) params.set("token", token);
  const query = params.toString();
  return `${wsBase}/ws/${encodeURIComponent(roomCode.trim().toUpperCase())}${query ? `?${query}` : ""}`;
}

export function getStoredToken() {
  return localStorage.getItem("slidesync_token") || "";
}

export async function apiFetch(path, options = {}) {
  const token = getStoredToken();
  const headers = new Headers(options.headers || {});
  if (token) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (!(options.body instanceof FormData) && options.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = await response.json();
      if (data?.detail) message = data.detail;
    } catch {
      // Ignore JSON parse failure
    }
    const err = new Error(message);
    err.status = response.status;
    throw err;
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return null;
}
