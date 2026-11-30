import { ChevronRightIcon } from "@heroicons/react/24/outline";
import { ComponentType, useState } from "react";

interface ToggleProps {
  children: React.ReactNode;
  title: React.ReactNode;
  icon?: ComponentType<React.SVGProps<SVGSVGElement>>;
  testId?: string;
  defaultOpen?: boolean;
}

function ToggleDiv({
  children,
  title,
  testId = "context-items-peek",
  defaultOpen = false,
}: ToggleProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="kiro-collapsible-container" data-open={open}>
      <button
        type="button"
        className="kiro-collapsible-toggle"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label={open ? "Collapse" : "Expand"}
        data-testid={testId}
      >
        <ChevronRightIcon className="kiro-collapsible-chevron" />
        <span className="kiro-collapsible-label">{title}</span>
      </button>
      <div
        className="kiro-collapsible-content-wrapper"
        data-open={open}
        aria-hidden={!open}
      >
        <div className="kiro-collapsible-content">{children}</div>
      </div>
    </div>
  );
}

export default ToggleDiv;
