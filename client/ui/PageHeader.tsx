import React, { useEffect } from "react";

export function useDocumentTitle(title?: string) {
  useEffect(() => {
    if (!title) return;
    document.title = title.includes("Stoke") ? title : `${title} · Stoke`;
  }, [title]);
}

export interface PageHeaderProps {
  title: string;
  /** Explicit browser tab title. Defaults to "<title> · Stoke". */
  documentTitle?: string;
  eyebrow?: React.ReactNode;
  description?: React.ReactNode;
  breadcrumb?: React.ReactNode;
  actions?: React.ReactNode;
  compact?: boolean;
  className?: string;
}

export function PageHeader({
  title,
  documentTitle,
  eyebrow,
  description,
  breadcrumb,
  actions,
  compact,
  className,
}: PageHeaderProps) {
  useDocumentTitle(documentTitle ?? title);
  return (
    <header className={["ui-page-head", compact && "is-compact", className].filter(Boolean).join(" ")}>
      {breadcrumb && <div className="ui-page-head-crumb">{breadcrumb}</div>}
      <div className="ui-page-head-row">
        <div className="ui-page-head-titles">
          {eyebrow && <div className="eyebrow">{eyebrow}</div>}
          <h1>{title}</h1>
          {description && <p className="ui-page-head-desc">{description}</p>}
        </div>
        {actions && <div className="ui-page-head-actions">{actions}</div>}
      </div>
    </header>
  );
}
