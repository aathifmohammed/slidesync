import { useCallback, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { Document, Page } from "react-pdf";
import { apiFetch, getWsUrl } from "../api";

export default function ViewerPage() {
  const { roomCode } = useParams();
  const normalizedCode = (roomCode || "").trim().toUpperCase();

  const [checking, setChecking] = useState(true);
  const [isLive, setIsLive] = useState(false);
  const [pdfUrl, setPdfUrl] = useState("");
  const [currentPage, setCurrentPage] = useState(1);
  const [started, setStarted] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(16 / 9);
  const [viewport, setViewport] = useState(() => ({
    w: window.innerWidth,
    h: window.innerHeight,
  }));

  const wakeLockRef = useRef(null);

  const releaseWakeLock = useCallback(async () => {
    try {
      await wakeLockRef.current?.release();
    } catch {
      // Ignore release errors
    }
    wakeLockRef.current = null;
  }, []);

  const exitFullscreenSafe = useCallback(async () => {
    try {
      if (document.fullscreenElement && document.exitFullscreen) {
        await document.exitFullscreen();
      }
    } catch {
      // Ignore exit errors
    }
  }, []);

  const fetchRoomState = useCallback(async () => {
    if (!normalizedCode) {
      setIsLive(false);
      setChecking(false);
      return;
    }
    try {
      const data = await apiFetch(`/api/rooms/${encodeURIComponent(normalizedCode)}`);
      if (data.is_live && data.pdf_url) {
        setIsLive(true);
        setPdfUrl(data.pdf_url);
        setCurrentPage(data.current_page || 1);
      } else {
        setIsLive(false);
        setPdfUrl("");
        setStarted(false);
        setCurrentPage(1);
      }
    } catch {
      setIsLive(false);
      setPdfUrl("");
    } finally {
      setChecking(false);
    }
  }, [normalizedCode]);

  useEffect(() => {
    fetchRoomState();
  }, [fetchRoomState]);

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    window.addEventListener("orientationchange", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("orientationchange", onResize);
    };
  }, []);

  // Connect viewer WebSocket with auto-reconnect and 25s keepalive PING
  useEffect(() => {
    if (!normalizedCode) return;
    let cancelled = false;
    let reconnectTimer = null;
    let pingTimer = null;
    let ws = null;
    let hasConnectedOnce = false;

    function connect() {
      if (cancelled) return;
      ws = new WebSocket(getWsUrl(normalizedCode, "viewer"));

      ws.onopen = () => {
        if (hasConnectedOnce) {
          // Resync page state after temporary network drop or backend deploy
          fetchRoomState();
        }
        hasConnectedOnce = true;
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "PING" }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "SLIDE_CHANGED" && typeof data.page === "number") {
            setCurrentPage(data.page);
          } else if (data.type === "ROOM_LIVE" && data.pdf_url) {
            setIsLive(true);
            setPdfUrl(data.pdf_url);
            setCurrentPage(data.current_page || 1);
          } else if (data.type === "ROOM_CLOSED") {
            setIsLive(false);
            setPdfUrl("");
            setStarted(false);
            setCurrentPage(1);
            releaseWakeLock();
            exitFullscreenSafe();
          }
        } catch {
          // Ignore malformed event
        }
      };

      ws.onclose = () => {
        clearInterval(pingTimer);
        if (!cancelled) {
          reconnectTimer = setTimeout(connect, 2000);
        }
      };
    }

    connect();
    return () => {
      cancelled = true;
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      ws?.close();
      releaseWakeLock();
    };
  }, [normalizedCode, fetchRoomState, releaseWakeLock, exitFullscreenSafe]);

  const enterPresentationMode = async () => {
    setStarted(true);
    try {
      const el = document.documentElement;
      if (el.requestFullscreen) {
        await el.requestFullscreen();
      }
      if (screen.orientation?.lock) {
        await screen.orientation.lock("landscape");
      }
    } catch {
      // Expected on iOS Safari; CSS 90deg fallback handles portrait phones
    }
    try {
      if (navigator.wakeLock?.request) {
        wakeLockRef.current = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Ignore Wake Lock unsupported errors
    }
  };

  // Compute exact fit dimensions inside landscape container (swapping axes on portrait mobile fallback)
  const isPortraitMobile = viewport.w <= 900 && viewport.h > viewport.w;
  const boxW = isPortraitMobile ? viewport.h : viewport.w;
  const boxH = isPortraitMobile ? viewport.w : viewport.h;
  const pageRenderWidth =
    boxW / boxH > aspectRatio ? Math.floor(boxH * aspectRatio) : Math.floor(boxW);

  if (checking) {
    return (
      <div className="viewer-stage">
        <p className="viewer-message">Connecting to room {normalizedCode}...</p>
      </div>
    );
  }

  if (!isLive || !pdfUrl) {
    return (
      <div className="viewer-stage">
        <div className="viewer-closed">
          <p className="viewer-message-title">Room is currently closed</p>
          <p className="viewer-message">
            Waiting for presenter in <strong>{normalizedCode}</strong>...
          </p>
        </div>
      </div>
    );
  }

  if (!started) {
    return (
      <div
        className="viewer-stage viewer-tap-overlay"
        onClick={enterPresentationMode}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") enterPresentationMode();
        }}
      >
        <div className="viewer-closed">
          <p className="viewer-message-title">Tap anywhere to view slides</p>
          <p className="viewer-message">Landscape fullscreen view • Read-only</p>
        </div>
      </div>
    );
  }

  // Zero buttons, zero headers, pure synced slide only
  return (
    <div className="viewer-stage">
      <div className="slide-frame">
        <Document file={pdfUrl} loading={null} error={null}>
          <Page
            pageNumber={currentPage}
            width={pageRenderWidth}
            renderTextLayer={false}
            renderAnnotationLayer={false}
            onLoadSuccess={(page) => {
              if (page?.originalWidth && page?.originalHeight) {
                setAspectRatio(page.originalWidth / page.originalHeight);
              }
            }}
          />
        </Document>
      </div>
    </div>
  );
}
