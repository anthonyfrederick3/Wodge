import { useEffect, useId, useMemo, useRef, useState, type SVGProps } from "react";
import { PASSPHRASE_MIN_SCORE, passphraseStrength } from "../../lib/passphrase-strength";
import { Input } from "../primitives/Input";

/**
 * Human-readable name for each zxcvbn score tier, indexed 0..4. The strength
 * policy is what makes passphrase-derived Secret Storage safe (4S has no
 * server-side guess limit), so the meter has to communicate "not there yet"
 * loudly — never a false sense of security. NO emoji: the level is text and the
 * bars are plain elements, per the project's text/SVG-only icon convention.
 */
const LEVEL_LABELS = ["Too weak", "Weak", "Fair", "Good", "Strong"] as const;

/** Total meter segments; the bars are a coarse visual echo of the zxcvbn score. */
const METER_SEGMENTS = 4;

/**
 * Shared inline-SVG attributes for the local show/hide icons — mirrors the
 * house `icons.tsx` base (1em/currentColor, `aria-hidden`) so the toggle
 * inherits the button's size and color and carries no accessible name of its
 * own (the button's `aria-label` names it). Kept local rather than added to the
 * shared icon set so this field stays self-contained.
 */
const iconBase: SVGProps<SVGSVGElement> = {
  width: "1em",
  height: "1em",
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round",
  strokeLinejoin: "round",
  "aria-hidden": true,
};

/** Open eye — the passphrase is currently hidden; click to reveal it. */
function EyeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...iconBase} {...props}>
      <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z" />
      <circle cx="12" cy="12" r="3" />
    </svg>
  );
}

/** Struck-through eye — the passphrase is currently visible; click to hide it. */
function EyeOffIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...iconBase} {...props}>
      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 7 10 7a13.2 13.2 0 0 1-1.67 2.68" />
      <path d="M6.61 6.61A13.5 13.5 0 0 0 2 12s3.5 7 10 7a9.12 9.12 0 0 0 5.4-1.6" />
      <line x1="2" y1="2" x2="22" y2="22" />
    </svg>
  );
}

/**
 * A controlled passphrase input with a live strength meter. The meter is driven
 * by the shared `passphraseStrength` gate (zxcvbn score + hard length floor), so
 * what the user sees here is exactly what every data-layer entry point enforces.
 *
 * The field never blocks typing — the parent decides whether submit is enabled
 * from the `acceptable` value it receives via {@link onValidityChange}. A weak
 * passphrase is shown with danger-colored bars, a "too weak" level label, and
 * the top zxcvbn warning/suggestion; an acceptable one turns the bars to the
 * primary color and drops the warning.
 */
export function PassphraseField({
  value,
  onChange,
  userInputs,
  label = "Recovery passphrase",
  onValidityChange,
}: {
  value: string;
  onChange: (value: string) => void;
  /** Context strings (e.g. the user id) the passphrase must not resemble. */
  userInputs?: string[];
  /** Accessible name + visible label for the input. */
  label?: string;
  /** Fired whenever the acceptable/not-acceptable verdict changes. */
  onValidityChange?: (acceptable: boolean) => void;
}) {
  const inputId = useId();
  const feedbackId = useId();
  const [visible, setVisible] = useState(false);

  // Recompute the estimate on every value/userInputs change — this is the same
  // pure function the boundary uses, so the meter can never disagree with the
  // gate. Memoized because zxcvbn is not free per keystroke.
  const strength = useMemo(() => passphraseStrength(value, userInputs), [value, userInputs]);
  const { score, acceptable, warning, suggestions } = strength;

  // Report only genuine verdict transitions (including the first, from the
  // sentinel) so a parent that passes an inline callback isn't spammed.
  const lastReported = useRef<boolean | null>(null);
  useEffect(() => {
    if (lastReported.current !== acceptable) {
      lastReported.current = acceptable;
      onValidityChange?.(acceptable);
    }
  }, [acceptable, onValidityChange]);

  const hasValue = value.length > 0;
  // Never fill every bar unless the passphrase truly clears the gate — a maxed
  // score that still fails the length floor must not read as "done".
  const filled = acceptable ? METER_SEGMENTS : Math.min(score, METER_SEGMENTS - 1);
  const levelLabel = acceptable
    ? "Strong"
    : score >= PASSPHRASE_MIN_SCORE
      ? "Almost there"
      : LEVEL_LABELS[score];
  const feedback = warning ?? suggestions[0];
  const showFeedback = hasValue && !acceptable && feedback !== undefined;

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={inputId} className="text-sm font-medium">
        {label}
      </label>
      <div className="relative">
        <Input
          id={inputId}
          type={visible ? "text" : "password"}
          autoComplete="new-password"
          value={value}
          className="pr-11"
          onChange={(e) => {
            onChange(e.target.value);
          }}
          {...(showFeedback ? { "aria-describedby": feedbackId } : {})}
        />
        <button
          type="button"
          aria-label={visible ? "Hide passphrase" : "Show passphrase"}
          aria-pressed={visible}
          className="absolute inset-y-0 right-0 flex items-center rounded-r-md px-3 text-fg-muted transition-colors hover:text-fg"
          onClick={() => {
            setVisible((v) => !v);
          }}
        >
          {visible ? <EyeOffIcon /> : <EyeIcon />}
        </button>
      </div>

      {hasValue && (
        <div className="flex flex-col gap-1">
          <div
            role="meter"
            aria-label={`${label} strength`}
            aria-valuemin={0}
            aria-valuemax={METER_SEGMENTS}
            aria-valuenow={score}
            aria-valuetext={levelLabel}
            className="flex gap-1"
          >
            {Array.from({ length: METER_SEGMENTS }, (_, i) => (
              <span
                key={i}
                className={`h-1.5 flex-1 rounded-full transition-colors ${
                  i < filled ? (acceptable ? "bg-primary" : "bg-danger") : "bg-border"
                }`}
              />
            ))}
          </div>
          <span className={`text-xs ${acceptable ? "font-medium text-primary" : "text-danger"}`}>
            {levelLabel}
          </span>
          {showFeedback && (
            <p id={feedbackId} data-testid="passphrase-feedback" className="text-xs text-fg-muted">
              {feedback}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
