import {
  CheckCircleIcon,
  DocumentTextIcon,
  GlobeAltIcon,
} from "@heroicons/react/24/outline";
import { RuleMetadata } from "core";
import { getRuleSourceDisplayName } from "core/llm/rules/rules-utils";
import { ComponentType, useMemo } from "react";
import ToggleDiv from "../../ToggleDiv";
import { useOpenRule } from "../Lump/useEditBlock";

interface RulesPeekProps {
  appliedRules?: RuleMetadata[];
  icon?: ComponentType<React.SVGProps<SVGSVGElement>>;
}

interface RulesPeekItemProps {
  rule: RuleMetadata;
}

export function RulesPeekItem({ rule }: RulesPeekItemProps) {
  const isGlobal = rule.alwaysApply ?? !rule.globs;
  const openRule = useOpenRule();
  const label = rule.name || "Agent rule";
  const detail = isGlobal
    ? "Always applied"
    : `Pattern: ${typeof rule.globs === "string" ? rule.globs : Array.isArray(rule.globs) ? rule.globs.join(", ") : ""}`;
  const source = getRuleSourceDisplayName(rule);
  const sourcePath = rule.sourceFile ?? source;
  const tooltip = rule.sourceFile
    ? `${rule.sourceFile}\n${detail}`
    : `${label}\n${detail}\nSource: ${source}`;

  return (
    <button
      type="button"
      className="kiro-steering-file-label"
      data-testid="rules-peek-item"
      data-tooltip-content={sourcePath}
      onClick={() => openRule(rule)}
      title={tooltip}
    >
      {isGlobal ? (
        <GlobeAltIcon className="kiro-steering-file-icon h-3 w-3 flex-shrink-0" />
      ) : (
        <DocumentTextIcon className="kiro-steering-file-icon h-3 w-3 flex-shrink-0" />
      )}
      <span className="max-w-[220px] truncate">{label}</span>
    </button>
  );
}

export function RulesPeek({ appliedRules, icon }: RulesPeekProps) {
  const rules = useMemo(() => {
    return appliedRules ?? [];
  }, [appliedRules]);

  if (!rules || rules.length === 0) {
    return null;
  }

  return (
    <ToggleDiv icon={icon} title="Included Steering" testId="rules-peek">
      <div className="kiro-steering-outcome">
        <CheckCircleIcon className="kiro-steering-accepted-icon" />
        <span className="kiro-steering-label">Included Steering</span>
        {rules.map((rule, idx) => (
          <RulesPeekItem key={`rule-${idx}`} rule={rule} />
        ))}
      </div>
    </ToggleDiv>
  );
}
