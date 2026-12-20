import React, { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";

const DialogContext = React.createContext<{ requestClose: () => void; markDirty: () => void } | null>(null);

export function useDialog() {
  return React.useContext(DialogContext);
}

export function DialogCancel({ children, disabled }: { children: ReactNode; disabled?: boolean }) {
  const dialog = useDialog();
  return (
    <button type="button" className="button quiet" disabled={disabled} onClick={dialog?.requestClose}>
      {children}
    </button>
  );
}

export interface DialogProps {
  title: string;
  close: () => void;
  children: ReactNode;
  footer?: ReactNode;
  actions?: ReactNode;
  overlay?: ReactNode;
  busy?: boolean;
  /** When omitted, protected forms track edits automatically. */
  dirty?: boolean;
  protectBackdrop?: boolean;
  className?: string;
  bodyClassName?: string;
  style?: React.CSSProperties;
  portal?: boolean;
  wrapInner?: boolean;
}

/**
 * Shared modal dialog primitive with safe focus placement, backdrop protection
 * for form dialogs, and an inline confirmation prompt when unsaved edits exist.
 */
export function Dialog({
  title,
  close,
  children,
  footer,
  actions,
  overlay,
  busy = false,
  dirty,
  protectBackdrop = false,
  className = "",
  bodyClassName = "dialog-body",
  style,
  portal = false,
  wrapInner = false,
}: DialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const keepBtnRef = useRef<HTMLButtonElement>(null);
  const [autoDirty, setAutoDirty] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const isDirty = dirty ?? autoDirty;

  // Close before React detaches the dialog so the browser returns focus to its opener.
  useLayoutEffect(() => {
    const el = dialogRef.current!;
    const preferred =
      el.querySelector<HTMLElement>("[data-initial-focus], [data-initial]") ??
      bodyRef.current?.querySelector<HTMLElement>(
        'input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled)',
      );
    if (preferred) preferred.setAttribute("autofocus", "");
    el.showModal();
    if (preferred && document.activeElement !== preferred) {
      preferred.focus({ preventScroll: true });
    }
    return () => el.close();
  }, []);

  useEffect(() => {
    if (confirming) {
      keepBtnRef.current?.focus({ preventScroll: true });
    }
  }, [confirming]);

  function requestClose() {
    if (busy) return;
    if (isDirty) {
      setConfirming(true);
      return;
    }
    close();
  }

  function markEdited(e: React.SyntheticEvent) {
    if (!protectBackdrop || dirty !== undefined) return;
    const target = e.target as HTMLElement | null;
    if (target && target.matches("input, textarea, select")) {
      setAutoDirty(true);
    }
  }

  const content = (
    <>
      <header inert={confirming}>
        <h2>{title}</h2>
        {actions}
        <button
          type="button"
          className="icon-button"
          aria-label="Close"
          onClick={requestClose}
          disabled={busy}
        >
          <X size={19} />
        </button>
      </header>
      {confirming && (
        <div className="ui-dialog-confirm" role="alertdialog" aria-label="Unsaved changes">
          <span>Discard unsaved changes?</span>
          <div className="ui-dialog-confirm-actions">
            <button
              ref={keepBtnRef}
              type="button"
              className="button small"
              onClick={() => setConfirming(false)}
            >
              Keep editing
            </button>
            <button
              type="button"
              className="button small ui-danger-btn"
              disabled={busy}
              onClick={() => { if (!busy) close(); }}
            >
              Discard
            </button>
          </div>
        </div>
      )}
      <div
        ref={bodyRef}
        inert={confirming}
        className={bodyClassName}
        onInput={markEdited}
        onChange={markEdited}
      >
        {children}
      </div>
      {footer && <footer inert={confirming}>{footer}</footer>}
      {overlay}
    </>
  );

  const node = (
    <dialog
      ref={dialogRef}
      className={className}
      aria-label={title}
      style={style}
      onCancel={(e) => {
        e.stopPropagation();
        e.preventDefault();
        requestClose();
      }}
      onClick={(e) => {
        if (e.target !== dialogRef.current) return;
        if (busy || protectBackdrop || isDirty) return;
        close();
      }}
    >
      <DialogContext.Provider value={{ requestClose, markDirty: () => setAutoDirty(true) }}>
        {wrapInner ? <div>{content}</div> : content}
      </DialogContext.Provider>
    </dialog>
  );

  return portal ? createPortal(node, document.body) : node;
}
