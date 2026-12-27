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
  const [stageSize, setStageSize] = useState(() => ({
    w: window.visualViewport?.width || window.innerWidth,
    h: window.visualViewport?.height || window.innerHeight,
  }));

  const wakeLockRef = useRef(null);
  const stageRef = useRef(null);

  const measureStage = useCallback(() => {
    const el = stageRef.current;
    if (el) {
      const style = window.getComputedStyle(el);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      const w = Math.max(100, el.clientWidth - padX);
      const h = Math.max(100, el.clientHeight - padY);
      setStageSize({ w, h });
      return;
    }
    setStageSize({
      w: Math.max(100, window.visualViewport?.width || window.innerWidth),
      h: Math.max(100, window.visualViewport?.height || window.innerHeight),
    });
  }, []);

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
      } else if (document.webkitFullscreenElement && document.webkitExitFullscreen) {
        await document.webkitExitFullscreen();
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

  // Accurately track true visible screen size across mobile bars, rotation, and fullscreen
  useEffect(() => {
    measureStage();

    let ro = null;
    if (typeof ResizeObserver !== "undefined" && stageRef.current) {
      ro = new ResizeObserver(() => measureStage());
      ro.observe(stageRef.current);
    }

    const onChange = () => measureStage();
    window.addEventListener("resize", onChange);
    window.addEventListener("orientationchange", onChange);
    document.addEventListener("fullscreenchange", onChange);
    document.addEventListener("webkitfullscreenchange", onChange);
    window.visualViewport?.addEventListener("resize", onChange);

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", onChange);
      window.removeEventListener("orientationchange", onChange);
      document.removeEventListener("fullscreenchange", onChange);
      document.removeEventListener("webkitfullscreenchange", onChange);
      window.visualViewport?.removeEventListener("resize", onChange);
    };
  }, [measureStage, started, isLive, checking]);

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
      } else if (el.webkitRequestFullscreen) {
        await el.webkitRequestFullscreen();
      }
      if (screen.orientation?.lock) {
        await screen.orientation.lock("landscape");
      }
    } catch {
      // Expected on iOS Safari or when phone rotation lock is on; rotation fallback handles it
    }
    try {
      if (navigator.wakeLock?.request) {
        wakeLockRef.current = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Ignore Wake Lock unsupported errors
    }
    requestAnimationFrame(() => measureStage());
  };

  // Rotate landscape slide 90deg on portrait phones/small tablets so it fills the full screen
  const shouldRotate = stageSize.h > stageSize.w && stageSize.w <= 900;
  const availW = shouldRotate ? stageSize.h : stageSize.w;
  const availH = shouldRotate ? stageSize.w : stageSize.h;
  const safeRatio = aspectRatio > 0 ? aspectRatio : 16 / 9;
  const pageRenderWidth = Math.max(
    100,
    availW / availH > safeRatio ? Math.floor(availH * safeRatio) : Math.floor(availW)
  );

  if (checking) {
    return (
      <div className="viewer-stage" ref={stageRef}>
        <p className="viewer-message">Connecting to room {normalizedCode}...</p>
      </div>
    );
  }

  if (!isLive || !pdfUrl) {
    return (
      <div className="viewer-stage" ref={stageRef}>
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
        ref={stageRef}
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

  // Zero buttons, zero headers, pure responsive fullscreen slide
  return (
    <div className="viewer-stage" ref={stageRef}>
      <div
        className={`slide-frame ${shouldRotate ? "slide-frame-rotated" : ""}`}
        style={{ width: `${availW}px`, height: `${availH}px` }}
      >
        <Document file={pdfUrl} loading={null} error={null}>
          <Page
            pageNumber={currentPage}
            width={pageRenderWidth}
            renderTextLayer={false}
            renderAnnotationLayer={false}
            onLoadSuccess={(page) => {
              if (page?.width && page?.height) {
                setAspectRatio(page.width / page.height);
              } else if (page?.originalWidth && page?.originalHeight) {
                setAspectRatio(page.originalWidth / page.originalHeight);
              }
            }}
          />
        </Document>
      </div>
    </div>
  );
}
