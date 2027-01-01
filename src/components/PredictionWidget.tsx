import React, { useEffect, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Coins,
  Lock,
  Scale,
  Trophy,
  X,
} from "lucide-react";
import { api } from "../api/client";
import type { ChannelPrediction, UserPredictionBet } from "../api/twitchPubSub";
import type { PublicWebAuthSession } from "../types";

interface PredictionWidgetProps {
  prediction: ChannelPrediction;
  userBet: UserPredictionBet | null;
  pointsName: string;
  liveBalance: number | null;
  webAuth: PublicWebAuthSession | null;
  onPredictionPlaced: (bet: UserPredictionBet) => void;
  onOpenAuth: () => void;
  onDismiss: (eventId: string) => void;
}

const WAGER_PRESETS = [10, 100, 500, 1000, 5000];

function formatCompactPoints(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return n.toLocaleString();
}

function formatCountdown(msRemaining: number): string {
  const totalSec = Math.max(0, Math.ceil(msRemaining / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function outcomeAccentColor(color: string, index: number): string {
  const upper = color.toUpperCase();
  if (upper === "BLUE") return "#387aff";
  if (upper === "PINK") return "#f5009b";
  return index % 2 === 0 ? "#387aff" : "#f5009b";
}

export const PredictionWidget: React.FC<PredictionWidgetProps> = ({
  prediction,
  userBet,
  pointsName,
  liveBalance,
  webAuth,
  onPredictionPlaced,
  onOpenAuth,
  onDismiss,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [wagerInput, setWagerInput] = useState("100");
  const [submittingOutcomeId, setSubmittingOutcomeId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const isActive = prediction.status === "ACTIVE";
  const isLocked = prediction.status === "LOCKED";
  const isResolved = prediction.status === "RESOLVED";
  const isCanceled = prediction.status === "CANCELED";

  useEffect(() => {
    setFeedback(null);
  }, [prediction.eventId]);

  useEffect(() => {
    if (!isActive) return;
    const t = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [isActive]);

  const remainingMs = Math.max(0, prediction.closesAtMs - nowMs);
  const parsedWager = Math.max(0, Math.floor(Number(wagerInput) || 0));

  const handlePlaceBet = async (outcomeId: string) => {
    if (!webAuth?.connected || !isActive || submittingOutcomeId) return;
    if (parsedWager <= 0) {
      setFeedback({ ok: false, text: "Enter a wager greater than 0." });
      return;
    }
    if (liveBalance !== null && parsedWager > liveBalance) {
      setFeedback({
        ok: false,
        text: `Not enough ${pointsName} (balance: ${liveBalance.toLocaleString()}).`,
      });
      return;
    }

    setSubmittingOutcomeId(outcomeId);
    setFeedback(null);
    try {
      const res = await api.makePrediction(prediction.eventId, outcomeId, parsedWager);
      if (res.accepted) {
        onPredictionPlaced({
          eventId: prediction.eventId,
          channelId: prediction.channelId,
          outcomeId,
          points: (userBet && userBet.outcomeId === outcomeId ? userBet.points : 0) + parsedWager,
        });
        setFeedback({ ok: true, text: res.message });
      } else {
        setFeedback({ ok: false, text: res.message });
      }
    } catch (err) {
      setFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "Failed to submit prediction.",
      });
    } finally {
      setSubmittingOutcomeId(null);
    }
  };

  const statusLabel = isActive
    ? remainingMs > 0
      ? `OPEN · ${formatCountdown(remainingMs)}`
      : "CLOSING"
    : isLocked
      ? "LOCKED"
      : isResolved
        ? "RESOLVED"
        : isCanceled
          ? "CANCELED"
          : prediction.status;

  return (
    <div
      className={`prediction-card status-${prediction.status.toLowerCase()}`}
      role="region"
      aria-label={`Channel Prediction: ${prediction.title}`}
    >
      <div className="prediction-card-header">
        <button
          type="button"
          className="prediction-title-btn"
          onClick={() => setCollapsed((c) => !c)}
          title={collapsed ? "Expand prediction" : "Collapse prediction"}
        >
          <Scale size={13} color="var(--accent-cobalt)" />
          <span className="prediction-title-text">{prediction.title}</span>
        </button>
        <div className="prediction-header-right">
          <span
            className={`prediction-status-pill mono ${
              isActive ? "open" : isLocked ? "locked" : isResolved ? "resolved" : "canceled"
            }`}
          >
            {isLocked && <Lock size={9} />}
            {isResolved && <Trophy size={9} />}
            {statusLabel}
          </span>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            onClick={() => setCollapsed((c) => !c)}
            title={collapsed ? "Expand" : "Minimize"}
          >
            {collapsed ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
          </button>
          <button
            type="button"
            className="icon-btn"
            style={{ width: 20, height: 20 }}
            onClick={() => onDismiss(prediction.eventId)}
            title="Hide prediction card"
          >
            <X size={11} />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="prediction-card-body">
          {/* Split proportion bar */}
          <div className="prediction-split-bar" aria-hidden="true">
            {prediction.outcomes.map((o, idx) => (
              <div
                key={o.id}
                className="prediction-split-seg"
                style={{
                  width: `${
                    prediction.totalPoints > 0
                      ? Math.max(4, o.percentage)
                      : Math.round(100 / Math.max(1, prediction.outcomes.length))
                  }%`,
                  backgroundColor: outcomeAccentColor(o.color, idx),
                }}
              />
            ))}
          </div>

          {/* Outcome cards */}
          <div
            className={`prediction-outcomes-grid ${
              prediction.outcomes.length > 2 ? "multi" : ""
            }`}
          >
            {prediction.outcomes.map((o, idx) => {
              const accent = outcomeAccentColor(o.color, idx);
              const isWinner = isResolved && prediction.winningOutcomeId === o.id;
              const isUserChoice = userBet?.outcomeId === o.id;
              const lockedToOther = Boolean(userBet && userBet.outcomeId !== o.id);
              const canClickBet = isActive && Boolean(webAuth?.connected) && !lockedToOther;
              return (
                <div
                  key={o.id}
                  className={`prediction-outcome-box ${isWinner ? "winner" : ""} ${
                    isUserChoice ? "chosen" : ""
                  }`}
                  style={{ borderColor: isWinner || isUserChoice ? accent : undefined }}
                >
                  <div className="prediction-outcome-top">
                    <span className="prediction-outcome-dot" style={{ backgroundColor: accent }} />
                    <span className="prediction-outcome-name" title={o.title}>
                      {o.title}
                    </span>
                    <span className="prediction-outcome-pct mono" style={{ color: accent }}>
                      {o.percentage}%
                    </span>
                  </div>
                  <div className="prediction-outcome-stats mono">
                    <span>{o.odds.toFixed(2)}x</span>
                    <span>·</span>
                    <span>{formatCompactPoints(o.totalPoints)} pts</span>
                    <span>·</span>
                    <span>{o.totalUsers}</span>
                  </div>
                  {isUserChoice && (
                    <div className="prediction-user-bet-tag mono">
                      <CheckCircle2 size={10} />
                      Your bet: {userBet.points.toLocaleString()}
                    </div>
                  )}
                  {isWinner && (
                    <div className="prediction-winner-tag">
                      <Trophy size={10} /> Winner
                    </div>
                  )}
                  {canClickBet && (
                    <button
                      type="button"
                      className="prediction-bet-btn"
                      style={{ backgroundColor: accent }}
                      disabled={submittingOutcomeId !== null}
                      onClick={() => handlePlaceBet(o.id)}
                    >
                      {submittingOutcomeId === o.id
                        ? "Betting…"
                        : isUserChoice
                          ? `+${formatCompactPoints(parsedWager)}`
                          : `Predict ${formatCompactPoints(parsedWager)}`}
                    </button>
                  )}
                </div>
              );
            })}
          </div>

          {/* Result banner */}
          {userBet?.resultType && (
            <div
              className={`prediction-result-banner ${userBet.resultType.toLowerCase()}`}
            >
              {userBet.resultType === "WIN"
                ? `You WON +${(userBet.pointsWon ?? 0).toLocaleString()} ${pointsName}!`
                : userBet.resultType === "REFUND"
                  ? `Prediction canceled — ${userBet.points.toLocaleString()} ${pointsName} refunded.`
                  : `Prediction lost (${userBet.points.toLocaleString()} ${pointsName}).`}
            </div>
          )}

          {/* Wager controls while active */}
          {isActive && (
            webAuth?.connected ? (
              <div className="prediction-wager-row">
                <div className="prediction-presets">
                  {WAGER_PRESETS.map((amt) => (
                    <button
                      key={amt}
                      type="button"
                      className={`prediction-preset-btn mono ${
                        parsedWager === amt ? "active" : ""
                      }`}
                      onClick={() => setWagerInput(String(amt))}
                    >
                      {formatCompactPoints(amt)}
                    </button>
                  ))}
                </div>
                <div className="prediction-custom-wrap">
                  <Coins size={11} color="var(--accent-amber)" />
                  <input
                    type="number"
                    min={1}
                    max={250000}
                    step={10}
                    className="prediction-wager-input mono"
                    value={wagerInput}
                    onChange={(e) => setWagerInput(e.target.value)}
                    aria-label="Prediction wager amount"
                  />
                  {liveBalance !== null && (
                    <span
                      className="prediction-balance-hint mono"
                      title={`Your ${pointsName} balance`}
                    >
                      / {formatCompactPoints(liveBalance)}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="prediction-auth-hint">
                <span>Connect Web Session to predict natively in chat</span>
                <button
                  type="button"
                  className="pill-btn primary"
                  style={{ height: 22, fontSize: 10.5, padding: "0 8px" }}
                  onClick={onOpenAuth}
                >
                  Connect
                </button>
              </div>
            )
          )}

          {feedback && (
            <div className={`prediction-feedback ${feedback.ok ? "ok" : "err"}`}>
              {feedback.text}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
