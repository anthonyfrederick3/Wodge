import type { ReactNode } from "react";

/**
 * A `<label>` wrapping a hidden image picker — the shared "click to upload an
 * image" affordance (room / space / profile avatars). The caller styles the
 * label (`className`) and supplies the visible content (`children`: a "Change
 * image" button label, or the avatar itself); this owns the hidden input and the
 * first-file plumbing, so the picker markup lives in one place.
 */
export function ImageUploadButton({
  ariaLabel,
  onFile,
  children,
  className,
  title,
  disabled,
}: {
  /** Accessible name for the hidden file input. */
  ariaLabel: string;
  onFile: (file: File) => void;
  children: ReactNode;
  className?: string;
  title?: string;
  disabled?: boolean;
}) {
  return (
    <label className={className} {...(title !== undefined ? { title } : {})}>
      {children}
      <input
        type="file"
        accept="image/*"
        className="sr-only"
        aria-label={ariaLabel}
        disabled={disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) onFile(file);
        }}
      />
    </label>
  );
}
