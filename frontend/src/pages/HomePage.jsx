import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Html5Qrcode } from "html5-qrcode";
import { useAuth } from "../context/AuthContext";

function extractRoomCode(rawValue) {
  const value = (rawValue || "").trim();
  if (!value) return "";
  try {
    const url = new URL(value);
    const parts = url.pathname.split("/").filter(Boolean);
    const joinIdx = parts.indexOf("join");
    if (joinIdx !== -1 && parts[joinIdx + 1]) {
      return parts[joinIdx + 1].trim().toUpperCase();
    }
  } catch {
    // Raw room code string
  }
  return value.toUpperCase();
}

export default function HomePage() {
  const navigate = useNavigate();
  const { admin } = useAuth();
  const [roomCode, setRoomCode] = useState("");
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState("");
  const scannerRef = useRef(null);

  useEffect(() => {
    if (!scanning) return;

    let stopped = false;
    const html5QrCode = new Html5Qrcode("qr-reader");
    scannerRef.current = html5QrCode;

    html5QrCode
      .start(
        { facingMode: "environment" },
        { fps: 10, qrbox: { width: 220, height: 220 } },
        (decodedText) => {
          const code = extractRoomCode(decodedText);
          if (code && !stopped) {
            stopped = true;
            html5QrCode
              .stop()
              .catch(() => {})
              .finally(() => {
                setScanning(false);
                navigate(`/join/${encodeURIComponent(code)}`);
              });
          }
        },
        () => {}
      )
      .catch(() => {
        if (!stopped) {
          setError("Camera access denied or unavailable. Please enter the room code manually.");
          setScanning(false);
        }
      });

    return () => {
      stopped = true;
      if (html5QrCode.isScanning) {
        html5QrCode.stop().catch(() => {});
      }
      scannerRef.current = null;
    };
  }, [scanning, navigate]);

  const handleJoin = (e) => {
    e.preventDefault();
    const cleaned = extractRoomCode(roomCode);
    if (!cleaned) {
      setError("Please enter a valid room code.");
      return;
    }
    setError("");
    navigate(`/join/${encodeURIComponent(cleaned)}`);
  };

  return (
    <div className="page-shell">
      <header className="top-bar">
        <div className="brand">
          
          <span>SlideSync</span>
        </div>
        <Link className="btn btn-secondary" to={admin ? "/admin" : "/login"}>
          {admin ? "Admin Dashboard" : "Admin Login"}
        </Link>
      </header>

      <main className="center-content">
        <section className="card join-card">
          <h1 className="title">Join a Live Presentation</h1>
          <p className="subtitle">
            Enter the room code shown by your presenter or scan the room QR code. No login required.
          </p>

          <form onSubmit={handleJoin} className="stack-md">
            <input
              type="text"
              className="input input-lg"
              placeholder="e.g. RM01-AX7K"
              value={roomCode}
              onChange={(e) => setRoomCode(e.target.value.toUpperCase())}
              autoComplete="off"
              aria-label="Room code"
            />
            <button type="submit" className="btn btn-primary btn-full">
              Join Room
            </button>
          </form>

          <div className="divider">
            <span>OR</span>
          </div>

          <button
            type="button"
            className="btn btn-outline btn-full"
            onClick={() => {
              setError("");
              setScanning((prev) => !prev);
            }}
          >
            {scanning ? "Stop Camera Scanner" : "Scan QR Code"}
          </button>

          {scanning && (
            <div className="scanner-box">
              <div id="qr-reader" />
            </div>
          )}

          {error && <p className="error-text">{error}</p>}
        </section>

      </main>
    </div>
  );
}
