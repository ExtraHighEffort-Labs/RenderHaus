import { useEffect, useState } from "react";
import { failedPolls, subscribePolls } from "../lib/poll-status";
import { pollFreshnessLabel } from "../lib/poll-freshness";

export function PollConnectionStatus() {
  const [entries, setEntries] = useState(failedPolls);
  useEffect(() => subscribePolls(() => setEntries(failedPolls())), []);
  const worst = entries[0];
  if (!worst) return null;
  return (
    <span className="xs faint" role="status">
      {pollFreshnessLabel(worst.freshness)?.replace(/ Retry$/, "")}{" "}
      {worst.freshness.failures >= 3 &&
        <button type="button" onClick={() => entries.forEach((entry) => entry.retry())}>Retry</button>}
    </span>
  );
}
