import React, { Suspense, useEffect, useState } from "react";
import { SquareTerminal } from "lucide-react";
import { createPortal } from "react-dom";
import type { AgentTarget } from "../src/agent/targets";

const AgentHandoff = React.lazy(() => import("./AgentHandoff"));

export type AgentTargetSource = AgentTarget | (() => Promise<AgentTarget>);

export function AgentButton({
  target,
  disabled,
  label = "Agent",
}: {
  target: AgentTargetSource;
  disabled?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [resolved, setResolved] = useState<AgentTarget | undefined>(
    typeof target === "function" ? undefined : target,
  );

  useEffect(() => {
    if (!open) return;
    if (typeof target !== "function") {
      setResolved(target);
      return;
    }
    let active = true;
    void target().then(
      (t) => {
        if (active) setResolved(t);
      },
      () => {
        if (active) setOpen(false);
      },
    );
    return () => {
      active = false;
    };
  }, [open, target]);

  return (
    <>
      <button
        className="button small agent-launch"
        aria-label={label}
        title={label}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        <SquareTerminal size={15} />
        {label}
      </button>
      {open &&
        resolved &&
        createPortal(
          <Suspense fallback={null}>
            <AgentHandoff target={resolved} close={() => setOpen(false)} />
          </Suspense>,
          document.body,
        )}
    </>
  );
}
