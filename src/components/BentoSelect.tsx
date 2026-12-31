import React, { useEffect, useRef, useState } from "react";
import { Check, ChevronDown } from "lucide-react";

export interface BentoSelectOption {
  value: string;
  label: string;
  dotColor?: string;
}

interface BentoSelectProps {
  id?: string;
  value: string;
  options: BentoSelectOption[];
  onChange: (value: string) => void;
  ariaLabel?: string;
  direction?: "up" | "down";
  align?: "left" | "right";
  variant?: "default" | "player" | "field";
  onOpenChange?: (open: boolean) => void;
}

export const BentoSelect: React.FC<BentoSelectProps> = ({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  direction = "down",
  align = "left",
  variant = "default",
  onOpenChange,
}) => {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const setOpenState = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
  };

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenState(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setOpenState(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("pointerdown", handlePointerDown);
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [open]);

  const selected = options.find((o) => o.value === value) ?? options[0];

  return (
    <div
      ref={rootRef}
      className={`bento-select bento-select--${variant} ${open ? "open" : ""}`}
    >
      <button
        id={id}
        type="button"
        className="bento-select-trigger"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpenState(!open);
        }}
      >
        <span className="bento-select-value">
          {selected?.dotColor && (
            <span
              className="folder-dot"
              style={{ backgroundColor: selected.dotColor }}
            />
          )}
          <span className="bento-select-label">{selected?.label ?? "Select..."}</span>
        </span>
        <ChevronDown
          size={13}
          className={`bento-select-chevron ${open ? "rotated" : ""}`}
        />
      </button>

      {open && (
        <div
          className={`bento-select-menu dir-${direction} align-${align}`}
          role="listbox"
          aria-label={ariaLabel}
          onClick={(e) => e.stopPropagation()}
        >
          {options.map((opt) => {
            const isSelected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                className={`bento-select-option ${isSelected ? "selected" : ""}`}
                onClick={() => {
                  onChange(opt.value);
                  setOpenState(false);
                }}
              >
                {opt.dotColor && (
                  <span
                    className="folder-dot"
                    style={{ backgroundColor: opt.dotColor }}
                  />
                )}
                <span className="bento-select-option-label">{opt.label}</span>
                {isSelected && <Check size={13} color="var(--accent-matcha)" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
