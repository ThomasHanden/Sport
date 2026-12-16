import { App } from "@/components/App";
import type { CalibrationRecord } from "@/lib/models/common";
import calibration from "@/sportscan/models/calibration.json";

export default function Page() {
  return <App past={calibration as CalibrationRecord} />;
}
