import { reuseRoute } from "../lib/reuse-route";
import { useEffect, useState } from "react";
import { api, type Job, type LineageDto, type ReuseSetupDto } from "../lib/api";
import { createLineageLoader, type LineageView } from "../lib/lineage-loader";
import { navigate } from "../lib/router";
import { Button } from "./ui";

export function TakeProvenance({ job }: { job: Job }) {
  const [reuse, setReuse] = useState<ReuseSetupDto | null>(null);
  const [lineageView, setLineageView] = useState<LineageView<LineageDto>>({ jobId: null, data: null, error: null });
  const lineage = lineageView.jobId === job.id ? lineageView.data : null;
  const [errors, setErrors] = useState<string[]>([]);

  useEffect(() => {
    let alive = true;
    setReuse(null);
    setErrors([]);
    const fail = (error: Error) => { if (alive) setErrors((current) => [...current, error.message]); };
    void api<ReuseSetupDto>(`/api/jobs/${encodeURIComponent(job.id)}/reuse`).then(
      (value) => { if (alive) setReuse(value); }, fail,
    );
    const loader = createLineageLoader<LineageDto>(
      (id) => api(`/api/jobs/${encodeURIComponent(id)}/lineage`), setLineageView, () => job.id,
    );
    loader.toggle(job.id);
    return () => { alive = false; loader.dispose(); };
  }, [job.id]);

  return (
    <div className="stack sm">
      {errors.map((error, index) => <div className="field-error" key={index}>{error}</div>)}
      <span className="panel-title">Frozen inputs and provenance</span>
      {reuse && <>
        <div className="small">
          {reuse.template ? `${reuse.template.id} v${reuse.template.version}` : "No frozen template"} · {reuse.character?.displayName ?? "Character unknown"} · {reuse.look ? `${reuse.look.displayName} r${reuse.look.revision}` : "Look unknown"}
        </div>
        <div className="row wrap" style={{ gap: 8 }}>
          {reuse.media.map((media, index) => (
            <div key={`${media.sha256}-${index}`} className="xs" style={{ maxWidth: 120, overflowWrap: "anywhere" }}>
              {media.kind === "image" && media.url &&
                <img src={media.url} alt={`${media.role} ${media.ordinal}`} style={{ width: 80, height: 80, objectFit: "cover" }} />}
              <div>{media.role} · {media.sha256.slice(0, 12)}</div>
              {!media.present && <span>{media.reason}</span>}
            </div>
          ))}
        </div>
        {reuseRoute(job) && <Button size="sm" variant="ghost" onClick={() => navigate(reuseRoute(job)!)}>Reuse setup</Button>}
        {!reuse.available && <div className="xs faint">{reuse.unavailable_reason}</div>}
      </>}
      <span className="panel-title">Lineage</span>
      {lineageView.error && <div className="field-error">{lineageView.error}</div>}
      {lineage && <>
        <div className="xs faint">Keeper: {lineage.keeper_job_id ?? "none"}{lineage.truncated ? " · truncated" : ""}</div>
        {[...lineage.ancestors, ...lineage.descendants].map((node) => (
          <div className="small" key={node.id}>
            {node.missing ? `Missing ancestor ${node.id}` : `${node.operation ?? "take"} · ${node.label ?? node.id} · ${node.verdict ?? node.status}`}
          </div>
        ))}
      </>}
    </div>
  );
}
