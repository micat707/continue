import { BRAND_DIR_NAME } from "core/util/constants";

import WorkspaceFilesPage from "./workspace/WorkspaceFilesPage";

export default function Hooks() {
  return (
    <WorkspaceFilesPage
      featureKey="hooks"
      title="Hooks"
      description={`Event-driven automations that run around agent actions. Stored under ${BRAND_DIR_NAME}/hooks/ as Markdown (Kiro-style hook system).`}
      template={"# Hook\n\nTrigger: session.start\n\nAction:\n- \n"}
    />
  );
}
