import * as React from "react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { usePresence } from "@/hooks/usePresence";

export type ModalTone = "default" | "danger";

export interface ModalActionConfig {
  label: React.ReactNode;
  icon?: React.ReactNode;
  onClick: () => void | Promise<void>;
  variant?: "primary" | "secondary" | "danger";
  disabled?: boolean;
}

interface ModalProps {
  open: boolean;
  onClose?: () => void;
  icon?: React.ReactNode;
  tone?: ModalTone;
  title: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  actions?: ModalActionConfig[];
}

export function Modal({ open, onClose, icon, tone = "default", title, description, children, actions }: ModalProps) {
  const { mounted, closing } = usePresence(open);
  if (!mounted) return null;

  return (
    <div
      data-closing={closing || undefined}
      className="overlay-motion fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
      onClick={(e) => {
        if (onClose && e.target === e.currentTarget) onClose();
      }}
    >
      <div role="dialog" aria-modal="true" className="w-full max-w-md rounded-xl border bg-card p-6">
        <div className="flex items-center gap-3">
          {icon && <span className={cn("[&>svg]:h-5 [&>svg]:w-5", tone === "danger" ? "text-destructive" : "text-primary")}>{icon}</span>}
          <h3 className="font-heading text-lg font-bold">{title}</h3>
        </div>

        {description && <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{description}</p>}
        {children && <div className="mt-4">{children}</div>}

        {actions && actions.length > 0 && (
          <div className="mt-6 flex flex-row-reverse gap-2">
            {actions.map((action, i) => (
              <Button
                key={i}
                variant={action.variant === "secondary" ? "outline" : action.variant ?? "primary"}
                onClick={action.onClick}
                disabled={action.disabled}
              >
                {action.icon}
                {action.label}
              </Button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export default Modal;
