import { useCallback, useEffect, useRef, useState } from "react";
import { Navigate, useNavigate } from "react-router-dom";
import { Document, Page } from "react-pdf";
import { QRCodeCanvas } from "qrcode.react";
import { apiFetch, apiUpload, getWsUrl } from "../api";
import { useAuth } from "../context/AuthContext";

function formatBytes(n) {
  if (n >= 1048576) return `${(n / 1048576).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}

function formatEta(s) {
  if (!isFinite(s) || s <= 0) return "almost done";
  if (s < 60) return `${Math.ceil(s)}s left`;
  return `${Math.floor(s / 60)}m ${Math.ceil(s % 60)}s left`;
}

export default function AdminDashboard() {
  const { admin, token, loading, logout, refreshMe } = useAuth();
  const navigate = useNavigate();

  const [pdfs, setPdfs] = useState([]);
  const [pdfsLoading, setPdfsLoading] = useState(true);
  const [uploadTitle, setUploadTitle] = useState("");
  const [uploadFile, setUploadFile] = useState(null);
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(null);
  const [statusMsg, setStatusMsg] = useState("");
  const [errorMsg, setErrorMsg] = useState("");

  const [isLive, setIsLive] = useState(false);
  const [activeSession, setActiveSession] = useState(null);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState("1");
  const [viewerCount, setViewerCount] = useState(0);
  const [wsConnected, setWsConnected] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);
  const [stageWidth, setStageWidth] = useState(800);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [aspectRatio, setAspectRatio] = useState(16 / 9);

  const wsRef = useRef(null);
  const stageRef = useRef(null);
  const fileInputRef = useRef(null);
  const qrCanvasWrapRef = useRef(null);
  const uploadAbortRef = useRef(null);

  useEffect(() => {
    return () => {
      uploadAbortRef.current?.abort();
    };
  }, []);

  const loadDashboard = useCallback(async () => {
    try {
      setPdfsLoading(true);
      const [meData, pdfList] = await Promise.all([refreshMe(), apiFetch("/api/pdfs")]);
      setPdfs(pdfList);
      setIsLive(Boolean(meData.is_live && meData.active_session));
      setActiveSession(meData.active_session || null);
      const page = meData.active_session?.current_page || 1;
      setCurrentPage(page);
      setPageInput(String(page));
      setViewerCount(meData.viewer_count || 0);
    } catch (err) {
      setErrorMsg(err.message || "Failed to load dashboard data");
    } finally {
      setPdfsLoading(false);
    }
  }, [refreshMe]);

  useEffect(() => {
    if (token && !loading) {
      loadDashboard();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token, loading]);

  // Keep admin WebSocket connected with auth token, auto-reconnect, and keepalive PING
  useEffect(() => {
    if (!admin?.room_code || !token) return;

    let cancelled = false;
    let reconnectTimer = null;
    let pingTimer = null;

    function connect() {
      if (cancelled) return;
      const ws = new WebSocket(getWsUrl(admin.room_code, "admin", token));
      wsRef.current = ws;

      ws.onopen = () => {
        setWsConnected(true);
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "PING" }));
          }
        }, 25000);
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === "VIEWER_COUNT") {
            setViewerCount(data.count);
          } else if (data.type === "SLIDE_CHANGED") {
            setCurrentPage(data.page);
            setPageInput(String(data.page));
          }
        } catch {
          // Ignore malformed message
        }
      };

      ws.onclose = () => {
        setWsConnected(false);
        clearInterval(pingTimer);
        if (!cancelled) {
          reconnectTimer = setTimeout(connect, 2000);
        }
      };
    }

    connect();
    return () => {
      cancelled = true;
      setWsConnected(false);
      clearTimeout(reconnectTimer);
      clearInterval(pingTimer);
      wsRef.current?.close();
    };
  }, [admin?.room_code, token]);

  const computeStageWidth = useCallback(() => {
    if (document.fullscreenElement === stageRef.current && stageRef.current) {
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const fitW = vw / vh > aspectRatio ? Math.floor(vh * aspectRatio) : Math.floor(vw);
      setStageWidth(Math.max(280, fitW));
    } else if (stageRef.current) {
      const w = Math.max(280, Math.min(960, stageRef.current.clientWidth - 24));
      setStageWidth(w);
    }
  }, [aspectRatio]);

  // Sync fullscreen state (including Esc exit) and recompute slide size
  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === stageRef.current);
      computeStageWidth();
    };
    computeStageWidth();
    window.addEventListener("resize", computeStageWidth);
    document.addEventListener("fullscreenchange", onFullscreenChange);
    return () => {
      window.removeEventListener("resize", computeStageWidth);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
    };
  }, [isLive, computeStageWidth]);

  const toggleFullscreen = useCallback(async () => {
    if (!stageRef.current) return;
    try {
      if (document.fullscreenElement === stageRef.current) {
        await document.exitFullscreen();
      } else if (stageRef.current.requestFullscreen) {
        await stageRef.current.requestFullscreen();
      }
    } catch {
      setErrorMsg("Fullscreen mode was blocked by the browser.");
    }
  }, []);

  const sendSlideChange = useCallback(
    (nextPage) => {
      if (!activeSession || !isLive) return;
      if (!wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) {
        setErrorMsg("Connection interrupted. Reconnecting before changing slides...");
        return;
      }
      const clamped = Math.max(1, Math.min(nextPage, activeSession.total_pages));
      setErrorMsg("");
      setCurrentPage(clamped);
      setPageInput(String(clamped));
      wsRef.current.send(
        JSON.stringify({
          type: "CHANGE_SLIDE",
          page: clamped,
          token,
        })
      );
    },
    [activeSession, isLive, token]
  );

  // Keyboard shortcuts: arrows to navigate, F to toggle fullscreen, Space in fullscreen
  useEffect(() => {
    if (!isLive || !activeSession) return;
    const onKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA") return;
      if (e.key === "ArrowRight" || e.key === "PageDown") {
        e.preventDefault();
        sendSlideChange(currentPage + 1);
      } else if (e.key === "ArrowLeft" || e.key === "PageUp") {
        e.preventDefault();
        sendSlideChange(currentPage - 1);
      } else if (e.key === "f" || e.key === "F") {
        e.preventDefault();
        toggleFullscreen();
      } else if (e.key === " " && isFullscreen) {
        e.preventDefault();
        sendSlideChange(currentPage + 1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isLive, activeSession, currentPage, isFullscreen, sendSlideChange, toggleFullscreen]);

  if (loading) {
    return (
      <div className="page-shell center-content">
        <p className="subtitle">Loading dashboard...</p>
      </div>
    );
  }

  if (!token || !admin) {
    return <Navigate to="/login" replace />;
  }

  const joinUrl = `${window.location.origin}/join/${admin.room_code}`;

  const handleCancelUpload = () => {
    uploadAbortRef.current?.abort();
  };

  const handleUpload = async (e) => {
    e.preventDefault();
    if (!uploadFile) {
      setErrorMsg("Please select a PDF file.");
      return;
    }
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setErrorMsg("");
    setStatusMsg("");
    setUploading(true);
    setProgress({ loaded: 0, total: uploadFile.size, percent: 0, speed: 0, eta: 0 });
    try {
      const formData = new FormData();
      formData.append("file", uploadFile);
      if (uploadTitle.trim()) formData.append("title", uploadTitle.trim());
      const created = await apiUpload(
        "/api/pdfs/upload",
        formData,
        setProgress,
        controller.signal
      );
      setPdfs((prev) => [created, ...prev]);
      setUploadTitle("");
      setUploadFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      setStatusMsg(`Uploaded "${created.title}" (${created.total_pages} pages).`);
    } catch (err) {
      if (err?.name === "AbortError") {
        setStatusMsg("Upload cancelled.");
      } else {
        setErrorMsg(err.message || "Upload failed");
      }
    } finally {
      uploadAbortRef.current = null;
      setUploading(false);
      setProgress(null);
    }
  };

  const handleDeletePdf = async (pdf) => {
    if (!window.confirm(`Delete "${pdf.title}" from the shared library?`)) return;
    setErrorMsg("");
    setStatusMsg("");
    try {
      await apiFetch(`/api/pdfs/${pdf.id}`, { method: "DELETE" });
      setPdfs((prev) => prev.filter((item) => item.id !== pdf.id));
      setStatusMsg(`Deleted "${pdf.title}".`);
    } catch (err) {
      setErrorMsg(err.message || "Failed to delete PDF");
    }
  };

  const handleStartRoom = async (pdfId) => {
    setErrorMsg("");
    setStatusMsg("");
    try {
      const res = await apiFetch("/api/rooms/start", {
        method: "POST",
        body: JSON.stringify({ pdf_id: pdfId }),
      });
      setIsLive(true);
      setActiveSession({
        pdf_id: res.pdf_id,
        title: res.title,
        total_pages: res.total_pages,
        current_page: res.current_page,
        pdf_url: res.pdf_url,
      });
      setCurrentPage(1);
      setPageInput("1");
      setStatusMsg(`Room ${admin.room_code} is now LIVE with "${res.title}".`);
    } catch (err) {
      setErrorMsg(err.message || "Could not start room");
    }
  };

  const handleStopRoom = async () => {
    setErrorMsg("");
    setStatusMsg("");
    try {
      if (document.fullscreenElement === stageRef.current) {
        await document.exitFullscreen().catch(() => {});
      }
      await apiFetch("/api/rooms/stop", { method: "POST" });
      setIsLive(false);
      setActiveSession(null);
      setCurrentPage(1);
      setPageInput("1");
      setStatusMsg(`Room ${admin.room_code} closed. Viewers can no longer see slides.`);
    } catch (err) {
      setErrorMsg(err.message || "Could not end session");
    }
  };

  const handlePageJump = (e) => {
    e.preventDefault();
    const parsed = parseInt(pageInput, 10);
    if (!Number.isNaN(parsed)) {
      sendSlideChange(parsed);
    }
  };

  const handleDownloadQr = () => {
    const canvas = qrCanvasWrapRef.current?.querySelector("canvas");
    if (!canvas) return;
    const link = document.createElement("a");
    link.download = `slidesync-${admin.room_code}-qr.png`;
    link.href = canvas.toDataURL("image/png");
    link.click();
  };

  const handleLogout = () => {
    logout();
    navigate("/", { replace: true });
  };

  return (
    <div className="page-shell">
      <header className="top-bar">
        <div className="brand">
          <span>SlideSync</span>
          <span className={`pill ${isLive ? "pill-live" : "pill-idle"}`}>
            {isLive ? "LIVE" : "CLOSED"}
          </span>
          {!wsConnected && (
            <span className="pill pill-warn">Reconnecting...</span>
          )}
        </div>

        <div className="bar-actions">
          <span className="meta-chip">
            Room: <strong>{admin.room_code}</strong>
          </span>
          <span className="meta-chip">
            Viewers: <strong>{viewerCount}</strong>
          </span>
          <button className="btn btn-outline" onClick={() => setShowQrModal(true)}>
            Show QR
          </button>
          <button className="btn btn-secondary" onClick={handleLogout}>
            Logout
          </button>
        </div>
      </header>

      <main className="dashboard-container">
        <div className="welcome-row">
          <div>
            <h1 className="heading">Welcome, {admin.display_name || admin.username}</h1>
            <p className="subtitle">
              All uploaded PDFs are shared with all admins. Your room code{" "}
              <strong>{admin.room_code}</strong> is private to your audience.
            </p>
          </div>
          {isLive && (
            <button className="btn btn-danger" onClick={handleStopRoom}>
              End Session
            </button>
          )}
        </div>

        {errorMsg && <div className="banner banner-error">{errorMsg}</div>}
        {statusMsg && <div className="banner banner-success">{statusMsg}</div>}

        {isLive && activeSession && (
          <section className="card presenter-card">
            <div className="presenter-header">
              <div>
                <h2 className="section-title">Presenting: {activeSession.title}</h2>
                <p className="small-text">
                  Use Prev / Next, arrow keys (← / →), or press F for fullscreen.
                </p>
              </div>
              <div className="presenter-controls">
                <button
                  className="btn btn-secondary"
                  onClick={() => sendSlideChange(currentPage - 1)}
                  disabled={!wsConnected || currentPage <= 1}
                >
                  Prev
                </button>
                <form onSubmit={handlePageJump} className="page-jump">
                  <input
                    type="number"
                    min="1"
                    max={activeSession.total_pages}
                    className="input page-input"
                    value={pageInput}
                    onChange={(e) => setPageInput(e.target.value)}
                    disabled={!wsConnected}
                    aria-label="Current page"
                  />
                  <span>/ {activeSession.total_pages}</span>
                </form>
                <button
                  className="btn btn-primary"
                  onClick={() => sendSlideChange(currentPage + 1)}
                  disabled={!wsConnected || currentPage >= activeSession.total_pages}
                >
                  Next
                </button>
                <button className="btn btn-outline" onClick={toggleFullscreen}>
                  {isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
                </button>
              </div>
            </div>

            <div
              className={`presenter-stage ${isFullscreen ? "presenter-stage-fs" : ""}`}
              ref={stageRef}
            >
              <Document
                file={activeSession.pdf_url}
                loading={<p className="subtitle">Loading slide deck...</p>}
                error={<p className="error-text">Failed to load PDF from storage. Check Blob CORS settings.</p>}
              >
                <Page
                  pageNumber={currentPage}
                  width={stageWidth}
                  renderTextLayer={false}
                  renderAnnotationLayer={false}
                  onLoadSuccess={(page) => {
                    if (page?.originalWidth && page?.originalHeight) {
                      setAspectRatio(page.originalWidth / page.originalHeight);
                    }
                  }}
                />
              </Document>

              {isFullscreen && (
                <div className="fs-hud">
                  <button
                    className="btn btn-sm btn-secondary"
                    onClick={() => sendSlideChange(currentPage - 1)}
                    disabled={!wsConnected || currentPage <= 1}
                  >
                    Prev
                  </button>
                  <span className="fs-hud-text">
                    {currentPage} / {activeSession.total_pages}
                  </span>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => sendSlideChange(currentPage + 1)}
                    disabled={!wsConnected || currentPage >= activeSession.total_pages}
                  >
                    Next
                  </button>
                  <span className="fs-hud-divider" />
                  <span className="fs-hud-text">
                    {wsConnected ? `Viewers: ${viewerCount}` : "Reconnecting..."}
                  </span>
                  <button className="btn btn-sm btn-outline" onClick={toggleFullscreen}>
                    Exit Fullscreen
                  </button>
                </div>
              )}
            </div>
          </section>
        )}

        <div className="dashboard-grid">
          <section className="card">
            <h2 className="section-title">Upload PDF to Shared Library</h2>
            <p className="small-text">PDF files only. Once uploaded, any admin can present it.</p>
            <form onSubmit={handleUpload} className="stack-md mt-md">
              <label className="field">
                <span>Title (optional)</span>
                <input
                  type="text"
                  className="input"
                  placeholder="e.g. Unit 3 - Neural Networks"
                  value={uploadTitle}
                  onChange={(e) => setUploadTitle(e.target.value)}
                  disabled={uploading}
                />
              </label>

              <label className="field">
                <span>PDF File</span>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="application/pdf"
                  className="input"
                  onChange={(e) => setUploadFile(e.target.files?.[0] || null)}
                  disabled={uploading}
                  required
                />
              </label>

              <div className="upload-actions">
                <button type="submit" className="btn btn-primary" disabled={uploading}>
                  {uploading ? "Uploading..." : "Upload PDF"}
                </button>
                {uploading && (
                  <button
                    type="button"
                    className="btn btn-outline-danger"
                    onClick={handleCancelUpload}
                  >
                    Cancel
                  </button>
                )}
              </div>

              {uploading && progress && (
                <div className="tube-wrap" role="progressbar" aria-valuenow={Math.round(progress.percent)} aria-valuemin={0} aria-valuemax={100}>
                  <div className="tube">
                    <div className="tube-fill" style={{ width: `${progress.percent}%` }} />
                    <span className="tube-pct">{Math.round(progress.percent)}%</span>
                  </div>
                  <div className="tube-meta">
                    <span>{formatBytes(progress.loaded)} / {formatBytes(progress.total)}</span>
                    <span>
                      {progress.percent >= 100
                        ? "Processing PDF..."
                        : `${formatBytes(progress.speed)}/s · ${formatEta(progress.eta)}`}
                    </span>
                  </div>
                </div>
              )}
            </form>
          </section>

          <section className="card">
            <h2 className="section-title">Shared PDF Library ({pdfs.length})</h2>
            <p className="small-text">Select any PDF to go live in room {admin.room_code}.</p>

            {pdfsLoading ? (
              <p className="subtitle mt-md">Loading library...</p>
            ) : pdfs.length === 0 ? (
              <p className="subtitle mt-md">No PDFs uploaded yet.</p>
            ) : (
              <div className="pdf-list mt-md">
                {pdfs.map((pdf) => {
                  const isCurrent = isLive && activeSession?.pdf_id === pdf.id;
                  return (
                    <div className={`pdf-item ${isCurrent ? "pdf-item-active" : ""}`} key={pdf.id}>
                      <div className="pdf-meta">
                        <strong>{pdf.title}</strong>
                        <span className="small-text">
                          {pdf.total_pages} pages • Uploaded by {pdf.uploaded_by}
                        </span>
                      </div>
                      <div className="pdf-actions">
                        <button
                          className={`btn btn-sm ${isCurrent ? "btn-secondary" : "btn-primary"}`}
                          onClick={() => handleStartRoom(pdf.id)}
                          disabled={isCurrent}
                        >
                          {isCurrent ? "Live Now" : "Present"}
                        </button>
                        <button
                          className="btn btn-sm btn-outline-danger"
                          onClick={() => handleDeletePdf(pdf)}
                        >
                          Delete
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </main>

      {showQrModal && (
        <div className="modal-backdrop" onClick={() => setShowQrModal(false)}>
          <div className="card modal-card" onClick={(e) => e.stopPropagation()}>
            <h2 className="section-title">Permanent Room QR Code</h2>
            <p className="subtitle">
              Share or print this QR once for room <strong>{admin.room_code}</strong>. Viewers only
              see slides while your session is live.
            </p>
            <div className="qr-box" ref={qrCanvasWrapRef}>
              <QRCodeCanvas value={joinUrl} size={220} includeMargin />
            </div>
            <p className="small-text break-all">{joinUrl}</p>
            <div className="modal-actions">
              <button className="btn btn-primary" onClick={handleDownloadQr}>
                Download PNG
              </button>
              <button className="btn btn-secondary" onClick={() => setShowQrModal(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
