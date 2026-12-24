import { createFileRoute } from "@tanstack/react-router";

import { FleetMonitorPage } from "../components/fleet/FleetMonitorPage";

export const Route = createFileRoute("/_chat/fleet")({
  component: FleetMonitorPage,
});
