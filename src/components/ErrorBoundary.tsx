import React from "react";

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error("[BentoStream] Unhandled UI error:", error, info);
  }

  render() {
    if (this.state.error) {
      return (
        <div
          style={{
            height: "100vh",
            width: "100vw",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 14,
            padding: 24,
            background: "var(--bg-canvas)",
            color: "var(--ink-primary)",
            textAlign: "center",
          }}
        >
          <h2 style={{ margin: 0, fontSize: 18 }}>BentoStream hit a UI error</h2>
          <pre
            className="code-block"
            style={{ maxWidth: 560, textAlign: "left", whiteSpace: "pre-wrap" }}
          >
            {this.state.error.message}
          </pre>
          <div style={{ display: "flex", gap: 8 }}>
            <button
              className="pill-btn primary"
              onClick={() => this.setState({ error: null })}
            >
              Try Recover
            </button>
            <button
              className="pill-btn"
              onClick={() => window.location.reload()}
            >
              Reload App
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
