import { BRAND_DIR_NAME } from "core/util/constants";

import WorkspaceFilesPage from "./workspace/WorkspaceFilesPage";

export default function Power() {
  return (
    <WorkspaceFilesPage
      featureKey="power"
      title="Power"
      description={`Advanced agent capabilities and power tools. Stored under ${BRAND_DIR_NAME}/power/ as Markdown (Kiro-style Power tooling).`}
      template={"# Power Tool\n\nDescription:\nCapabilities:\n- \n"}
    />
  );
}
