import type { TemplateFormState } from "./template-form-state";

export type SlotEditPatch = Record<string, unknown>;
type Listener = () => void;

/** A per-slot queue outlives the editor, serializes writes, and retains failed edits for retry. */
export class SlotEditQueue {
  private pending: SlotEditPatch = {};
  private overlay: SlotEditPatch = {};
  private lastServer: Record<string, unknown> | null = null;
  private ackServer = new Map<string, { server: Record<string, unknown> | null; revision: number; refreshed: boolean }>();
  private pendingIntent: string | null = null;
  lastAckIntent: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flight: Promise<void> | null = null;
  private listeners = new Set<Listener>();
  error: string | null = null;
  revision = 0;
  route: "custom" | "template" | null = null;
  templateDraft: { state: TemplateFormState; notesChoice: "use_action" | "keep_record" | null } | null = null;
  constructor(private send: (patch: SlotEditPatch) => Promise<Record<string, unknown> | void>) {}
  get saving() { return this.flight !== null; }
  get hasPendingEdits() { return this.flight !== null || Object.keys(this.pending).length > 0 || this.needsRefresh; }
  get values() { return this.overlay; }
  get needsRefresh() { return [...this.ackServer.values()].some((ack) => !ack.refreshed); }
  subscribe(listener: Listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private notify() { for (const listener of this.listeners) listener(); }
  /** Keep optimistic values through the ACK, then accept the next server snapshot. */
  reconcile(server: Record<string, unknown>) {
    this.lastServer = server;
    for (const [key, ack] of this.ackServer) {
      if (ack.refreshed && !(key in this.pending) && !this.flight && server !== ack.server) {
        delete this.overlay[key];
        this.ackServer.delete(key);
      }
    }
  }
  /** A refresh started after the ACK fences off earlier, potentially stale polls. */
  refreshed(revision: number) {
    for (const ack of this.ackServer.values()) {
      if (ack.revision <= revision && !ack.refreshed) {
        ack.server = this.lastServer;
        ack.refreshed = true;
      }
    }
    this.notify();
  }
  update(patch: SlotEditPatch, intent?: string) {
    Object.assign(this.pending, patch);
    if (intent !== undefined) this.pendingIntent = intent;
    // notes_choice is a command, not a field in the returned slot.
    const { notes_choice: _notesChoice, ...values } = patch;
    this.overlay = { ...this.overlay, ...values };
    for (const key of Object.keys(values)) this.ackServer.delete(key);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, 450);
    this.notify();
  }
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (;;) {
      // Another waiter may start the next write as soon as this flight resolves.
      // Recheck both the current flight and pending edits before returning.
      if (this.flight) { await this.flight; if (this.error) return; continue; }
      if (!Object.keys(this.pending).length) return;
      const patch = this.pending;
      this.pending = {};
      const intent = this.pendingIntent;
      this.pendingIntent = null;
      const flight = (async () => {
        try {
          const saved = await this.send(patch);
          // Clearing a template also resets these fields on the server, even though they
          // are absent from the command. Expose that ACK before the poll catches up.
          const clearedTemplateFields = patch.motion_preset_id === null
            ? ["motion_preset_version", "look_revision_id", "shot_fields", "duration_mode", "requested_duration", "requested_aspect", "resolution_policy", "target_resolution", "template"]
            : [];
          for (const key of new Set([...Object.keys(patch), ...clearedTemplateFields])) {
            if (key === "notes_choice" || key in this.pending) continue;
            if (!(key in patch) && (!saved || !Object.prototype.hasOwnProperty.call(saved, key))) continue;
            if (saved && Object.prototype.hasOwnProperty.call(saved, key)) this.overlay[key] = saved[key];
            this.ackServer.set(key, { server: this.lastServer, revision: this.revision + 1, refreshed: false });
          }
          this.error = null;
          this.lastAckIntent = intent;
          this.revision++;
        } catch (e) {
          // Newer values win over the failed write, including reverts while it was in flight.
          this.pending = { ...patch, ...this.pending };
          this.pendingIntent ??= intent;
          this.error = (e as Error).message;
        }
      })();
      this.flight = flight;
      this.notify();
      await flight;
      if (this.flight === flight) this.flight = null;
      this.notify();
      if (this.error) return;
    }
  }
  async retry() { this.error = null; await this.flush(); }
}

const queues = new Map<string, SlotEditQueue>();
export function slotEditQueue(id: string, send: (patch: SlotEditPatch) => Promise<Record<string, unknown> | void>): SlotEditQueue {
  let queue = queues.get(id);
  if (!queue) { queue = new SlotEditQueue(send); queues.set(id, queue); }
  return queue;
}
