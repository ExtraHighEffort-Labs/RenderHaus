import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { CircleAlert, CircleCheck, Info, LoaderCircle, X } from "lucide-react";
import type { Job, ProviderId, Status } from "../lib/api";
import { STATUS } from "../lib/format";

// ---------------------------------------------------------------- studio context

export type ToastKind = "success" | "error" | "info";
type ConfirmOpts = { title: string; body?: ReactNode; confirm?: string; danger?: boolean };

export const StudioCtx = createContext<{
  status: Status | null;
  refreshStatus: () => void;
  toast: (msg: string, kind?: ToastKind) => void;
  confirm: (o: ConfirmOpts) => Promise<boolean>;
  connect: (provider: ProviderId) => void;
  openTake: (jobId: string) => void;
}>({
  status: null,
  refreshStatus: () => {},
  toast: () => {},
  confirm: async () => false,
  connect: () => {},
  openTake: () => {},
});
export const useStudio = () => useContext(StudioCtx);
export const useReady = () => !!useStudio().status?.ready;

// ---------------------------------------------------------------- toasts

export function useToasts() {
  const [items, setItems] = useState<{ id: number; msg: string; kind: ToastKind }[]>([]);
  const push = useCallback((msg: string, kind: ToastKind = "success") => {
    const id = Date.now() + Math.random();
    setItems((xs) => [...xs.slice(-3), { id, msg, kind }]);
    window.setTimeout(() => setItems((xs) => xs.filter((x) => x.id !== id)), kind === "error" ? 6000 : 3200);
  }, []);
  const view = (
    <div className="toasts" role="status" aria-live="polite">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === "success" ? <CircleCheck /> : t.kind === "error" ? <CircleAlert /> : <Info />}
          <span className="grow">{t.msg}</span>
        </div>
      ))}
    </div>
  );
  return { push, view };
}

// ---------------------------------------------------------------- confirm

export function useConfirm() {
  const [state, setState] = useState<(ConfirmOpts & { resolve: (v: boolean) => void }) | null>(null);
  const confirm = useCallback((o: ConfirmOpts) => new Promise<boolean>((resolve) => setState({ ...o, resolve })), []);
  const close = (v: boolean) => {
    state?.resolve(v);
    setState(null);
  };
  const view = state ? (
    <Dialog open title={state.title} onClose={() => close(false)} footer={
      <>
        <Button variant="ghost" onClick={() => close(false)}>Cancel</Button>
        <Button variant={state.danger ? "danger" : "primary"} onClick={() => close(true)} autoFocus>
          {state.confirm ?? "Confirm"}
        </Button>
      </>
    }>
      {state.body && <div className="muted">{state.body}</div>}
    </Dialog>
  ) : null;
  return { confirm, view };
}

// ---------------------------------------------------------------- buttons

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "ghost" | "danger" | "inverse";
  size?: "sm" | "md" | "lg";
  icon?: ReactNode;
  iconRight?: ReactNode;
  loading?: boolean;
  block?: boolean;
  tip?: string;
};

export function Button({ variant = "default", size = "md", icon, iconRight, loading, block, tip, className = "", children, disabled, ...rest }: BtnProps) {
  const cls = ["btn", variant !== "default" && variant, size !== "md" && size, block && "block", !children && "icon", className].filter(Boolean).join(" ");
  return (
    <button className={cls} disabled={disabled || loading} data-tip={tip} aria-label={!children ? tip : undefined} {...rest}>
      {loading ? <LoaderCircle className="spin" /> : icon}
      {children}
      {iconRight}
    </button>
  );
}

// ---------------------------------------------------------------- form bits

export function Field({ label, hint, error, optional, aside, children }: { label: ReactNode; hint?: ReactNode; error?: ReactNode; optional?: boolean; aside?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">
        <span>
          {label} {optional && <span className="opt">· optional</span>}
        </span>
        {aside}
      </span>
      {children}
      {error ? (
        <span className="field-error">
          <CircleAlert size={13} /> {error}
        </span>
      ) : hint ? (
        <span className="field-hint">{hint}</span>
      ) : null}
    </label>
  );
}

export function Seg<T extends string>({ value, options, onChange, block }: { value: T; options: { value: T; label: ReactNode; icon?: ReactNode }[]; onChange: (v: T) => void; block?: boolean }) {
  return (
    <div className={`seg ${block ? "block" : ""}`} role="tablist">
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={o.value === value} className={o.value === value ? "on" : ""} onClick={() => onChange(o.value)}>
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch ${on ? "on" : ""}`} onClick={() => onChange(!on)} />;
}

export function Chips<T extends string | number>({ value, options, onChange }: { value: T; options: { value: T; label: ReactNode; icon?: ReactNode; disabled?: boolean }[]; onChange: (v: T) => void }) {
  return (
    <div className="chips">
      {options.map((o) => (
        <button key={String(o.value)} type="button" className={`chip ${o.value === value ? "on" : ""}`} disabled={o.disabled} onClick={() => onChange(o.value)}>
          {o.icon}
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- feedback

export function StatusBadge({ job }: { job: Pick<Job, "status" | "verdict"> }) {
  if (job.verdict === "kept") return <span className="badge solid">Kept</span>;
  if (job.verdict === "killed") return <span className="badge">Killed</span>;
  if (job.verdict === "superseded") return <span className="badge info">Upgraded to 2K</span>;
  const s = STATUS[job.status] ?? { label: job.status, tone: "neutral" };
  const cls = s.tone === "live" ? "accent live" : s.tone === "success" ? "success" : s.tone === "danger" ? "danger" : "";
  return (
    <span className={`badge ${cls}`}>
      <span className="dot" />
      {s.label}
    </span>
  );
}

export function Empty({ icon, title, children, action }: { icon: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon">{icon}</div>
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && <div style={{ marginTop: 8 }}>{action}</div>}
    </div>
  );
}

export function Skeleton({ h = 16, w = "100%", r }: { h?: number | string; w?: number | string; r?: number }) {
  return <div className="skeleton" style={{ height: h, width: w, borderRadius: r }} />;
}

export function Progress({ value, tone }: { value: number; tone?: "ok" | "warn" | "bad" }) {
  return (
    <div className={`progress ${tone ?? ""}`} role="progressbar" aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <i style={{ width: `${Math.max(0, Math.min(1, value)) * 100}%` }} />
    </div>
  );
}

export function PageHead({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        {sub && <p className="page-sub">{sub}</p>}
      </div>
      {actions && <div className="row wrap">{actions}</div>}
    </header>
  );
}

export function Stat({ label, icon, value, foot, highlight }: { label: string; icon?: ReactNode; value: ReactNode; foot?: ReactNode; highlight?: boolean }) {
  return (
    <div className={`card stat ${highlight ? "highlight" : ""}`}>
      <div className="stat-label">
        {icon}
        {label}
      </div>
      <div className="stat-value num">{value}</div>
      {foot && <div className="stat-foot num">{foot}</div>}
    </div>
  );
}

// ---------------------------------------------------------------- overlays

function useEscape(open: boolean, onClose: () => void) {
  useEffect(() => {
    if (!open) return;
    const on = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", on);
    return () => window.removeEventListener("keydown", on);
  }, [open, onClose]);
}

export function Dialog({ open, onClose, title, description, children, footer, wide }: { open: boolean; onClose: () => void; title: ReactNode; description?: ReactNode; children?: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEscape(open, onClose);
  if (!open) return null;
  return (
    <>
      <div className="overlay" onClick={onClose} />
      <div className={`dialog ${wide ? "wide" : ""}`} role="dialog" aria-modal="true">
        <div className="dialog-head">
          <div>
            <h2 className="dialog-title">{title}</h2>
            {description && <p className="card-desc">{description}</p>}
          </div>
          <Button variant="ghost" size="sm" icon={<X />} tip="Close" onClick={onClose} />
        </div>
        {children && <div className="dialog-body">{children}</div>}
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </>
  );
}

export function Drawer({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode }) {
  useEscape(open, onClose);
  const ref = useRef<HTMLElement>(null);
  const titleId = useId();
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !ref.current) return;
      // A confirmation dialog can sit above the drawer and owns focus while open.
      if (document.querySelector('.dialog[role="dialog"]')) return;
      const controls = [...ref.current.querySelectorAll<HTMLElement>("a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex='-1'])")].filter((element) => element.offsetParent !== null);
      if (!controls.length) { event.preventDefault(); ref.current.focus(); return; }
      const index = controls.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey && index <= 0) { event.preventDefault(); controls[controls.length - 1].focus(); }
      else if (!event.shiftKey && (index < 0 || index === controls.length - 1)) { event.preventDefault(); controls[0].focus(); }
    };
    document.addEventListener("keydown", trap);
    return () => { document.removeEventListener("keydown", trap); if (previous?.isConnected) previous.focus(); };
  }, [open]);
  if (!open) return null;
  return (
    <>
      <div className="overlay" onClick={onClose} />
      <aside ref={ref} tabIndex={-1} className="drawer" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        <div className="drawer-head">
          <div className="grow truncate" style={{ minWidth: 0 }} id={titleId}>{title}</div>
          <Button variant="ghost" size="sm" icon={<X />} tip="Close" onClick={onClose} />
        </div>
        <div className="drawer-body">{children}</div>
        {footer && <div className="drawer-foot">{footer}</div>}
      </aside>
    </>
  );
}

/** Click-to-open popover anchored to its trigger; closes on outside click / Escape. */
export function Popover({ trigger, children, align = "left", up }: { trigger: (open: boolean, toggle: () => void) => ReactNode; children: (close: () => void) => ReactNode; align?: "left" | "right"; up?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useEscape(open, close);
  useEffect(() => {
    if (!open) return;
    const on = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", on);
    return () => document.removeEventListener("mousedown", on);
  }, [open]);
  return (
    <div className="pop-anchor" ref={ref}>
      {trigger(open, () => setOpen((o) => !o))}
      {open && <div className={`popover ${align === "right" ? "right" : ""} ${up ? "up" : ""}`}>{children(close)}</div>}
    </div>
  );
}
