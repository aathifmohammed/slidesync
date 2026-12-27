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


// Upload with progress and cancellation (fetch cannot report upload progress, XHR can).
// onProgress receives { loaded, total, percent, speed (bytes/s), eta (seconds) }.
export function apiUpload(path, formData, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const started = Date.now();
    const onAbortSignal = () => xhr.abort();

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbortSignal);
    };

    if (signal?.aborted) {
      const abortErr = new Error("Upload cancelled");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }

    if (signal) {
      signal.addEventListener("abort", onAbortSignal, { once: true });
    }

    xhr.open("POST", `${API_BASE}${path}`);
    const token = getStoredToken();
    if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

    xhr.upload.onprogress = (e) => {
      if (!e.lengthComputable || !onProgress) return;
      const secs = Math.max((Date.now() - started) / 1000, 0.1);
      const speed = e.loaded / secs;
      onProgress({
        loaded: e.loaded,
        total: e.total,
        percent: Math.min(100, (e.loaded / e.total) * 100),
        speed,
        eta: speed > 0 ? (e.total - e.loaded) / speed : 0,
      });
    };

    xhr.onload = () => {
      cleanup();
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        // non-JSON response
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        const err = new Error(data?.detail || `Request failed (${xhr.status})`);
        err.status = xhr.status;
        reject(err);
      }
    };
    xhr.onerror = () => {
      cleanup();
      reject(new Error("Network error during upload"));
    };
    xhr.onabort = () => {
      cleanup();
      const abortErr = new Error("Upload cancelled");
      abortErr.name = "AbortError";
      reject(abortErr);
    };
    xhr.send(formData);
  });
}
