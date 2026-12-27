import { useEffect, useState } from "react";
import { Archive, Box, GitFork, ImagePlus, Lock, MapPin, Palette, Plus, Trash2 } from "lucide-react";
import { api, usePoll, type ElementKind, type ElementRevisionDto, type StudioElementDto, type Upload } from "../lib/api";
import { Button, Dialog, Empty, Field, Skeleton, useStudio } from "./ui";
import { DropTile } from "./media";

const KIND_META: Record<ElementKind, { title: string; singular: string; hint: string }> = {
  location: {
    title: "Locations",
    singular: "Location",
    hint: "Lock repeatable sets, rooms, streets and environments (1–4 reference stills + continuity notes).",
  },
  prop: {
    title: "Props",
    singular: "Prop",
    hint: "Lock recurring objects, vehicles, devices and wardrobe pieces so shots stay consistent.",
  },
  style: {
    title: "Styles & Palettes",
    singular: "Style / Palette",
    hint: "Lock visual grade, film aesthetic and up to 6 HEX color swatches (#RRGGBB) across scenes.",
  },
};

export function ElementSelectorChipList({
  selectedIds,
  onChange,
}: {
  selectedIds: string[];
  onChange: (nextIds: string[]) => void;
}) {
  const { data } = usePoll(() => api<{ elements: StudioElementDto[] }>("/api/elements").then((r) => r.elements), 0);
  const lockedOptions: { rev: ElementRevisionDto; el: StudioElementDto }[] = [];
  for (const el of data ?? []) {
    const def = el.revisions.find((r) => r.id === el.defaultRevisionId && r.state === "locked") ?? el.revisions.find((r) => r.state === "locked");
    if (def) lockedOptions.push({ rev: def, el });
  }
  if (!lockedOptions.length) return null;

  const toggle = (revId: string) => {
    if (selectedIds.includes(revId)) onChange(selectedIds.filter((x) => x !== revId));
    else onChange([...selectedIds, revId]);
  };

  return (
    <div className="stack" style={{ gap: 6, marginTop: 8 }}>
      <div className="row between">
        <span className="xs muted strong">@Elements Continuity</span>
        <span className="xs faint num">{selectedIds.length} attached</span>
      </div>
      <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
        {lockedOptions.map(({ rev, el }) => {
          const on = selectedIds.includes(rev.id);
          return (
            <button
              key={rev.id}
              type="button"
              className={`dop-cat-pill ${on ? "on" : ""}`}
              onClick={() => toggle(rev.id)}
              title={`${el.kind.toUpperCase()} · ${el.name} (${rev.displayName})`}
              style={{ display: "inline-flex", alignItems: "center", gap: 5 }}
            >
              <span>@{el.name}</span>
              {rev.hexPalette.length > 0 && (
                <span style={{ display: "inline-flex", gap: 2 }}>
                  {rev.hexPalette.slice(0, 3).map((hex) => (
                    <i
                      key={hex}
                      style={{
                        width: 8,
                        height: 8,
                        borderRadius: "50%",
                        background: hex,
                        display: "inline-block",
                        border: "1px solid rgba(255,255,255,0.25)",
                      }}
                    />
                  ))}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function ElementsVaultPanel({
  kind,
  createOpen,
  onOpenCreate,
  onCloseCreate,
}: {
  kind: ElementKind;
  createOpen: boolean;
  onOpenCreate: () => void;
  onCloseCreate: () => void;
}) {
  const { toast, confirm } = useStudio();
  const meta = KIND_META[kind];
  const poll = usePoll(() => api<{ elements: StudioElementDto[] }>(`/api/elements?kind=${kind}&includeArchived=1`).then((r) => r.elements), 0, [kind]);
  const [selectedElId, setSelectedElId] = useState<string | null>(null);
  const [selectedRevId, setSelectedRevId] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newNotes, setNewNotes] = useState("");
  const [newHexInput, setNewHexInput] = useState("#E63946");
  const [busy, setBusy] = useState(false);

  const elements = (poll.data ?? []).filter((e) => !e.archived);
  const selectedEl = elements.find((e) => e.id === selectedElId) ?? elements[0] ?? null;
  const selectedRev =
    selectedEl?.revisions.find((r) => r.id === selectedRevId) ??
    selectedEl?.revisions.find((r) => r.id === selectedEl.defaultRevisionId) ??
    selectedEl?.revisions[0] ??
    null;

  const [notesDraft, setNotesDraft] = useState("");
  const [styleDraft, setStyleDraft] = useState("");
  const [hexDraft, setHexDraft] = useState<string[]>([]);
  const [swatchColor, setSwatchColor] = useState("#2A9D8F");

  useEffect(() => {
    if (!selectedRev) return;
    setNotesDraft(selectedRev.continuityNotes ?? "");
    setStyleDraft(selectedRev.visualStyle ?? "");
    setHexDraft(selectedRev.hexPalette ?? []);
  }, [selectedRev?.id, selectedRev?.updatedAt]);

  const handleCreate = async () => {
    if (!newName.trim()) return;
    setBusy(true);
    try {
      const r = await api<{ element: StudioElementDto }>("/api/elements", {
        body: {
          kind,
          name: newName.trim(),
          continuityNotes: newNotes.trim(),
          hexPalette: kind === "style" && /^#[0-9a-fA-F]{6}$/.test(newHexInput.trim()) ? [newHexInput.trim().toUpperCase()] : [],
        },
      });
      setNewName("");
      setNewNotes("");
      onCloseCreate();
      poll.refresh();
      setSelectedElId(r.element.id);
      setSelectedRevId(r.element.revisions[0]?.id ?? null);
      toast(`${meta.singular} "@${r.element.name}" created`);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const saveDraftFields = async (extra?: { addPaths?: string[]; removeSha256?: string; hexPalette?: string[] }) => {
    if (!selectedRev || selectedRev.state !== "draft") return;
    setBusy(true);
    try {
      await api(`/api/element-revisions/${encodeURIComponent(selectedRev.id)}`, {
        method: "PATCH",
        body: {
          continuityNotes: notesDraft,
          visualStyle: styleDraft || null,
          hexPalette: extra?.hexPalette ?? hexDraft,
          ...(extra?.addPaths ? { addPaths: extra.addPaths } : {}),
          ...(extra?.removeSha256 ? { removeSha256: extra.removeSha256 } : {}),
        },
      });
      poll.refresh();
      toast("Draft saved");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const onUploaded = async (uploads: Upload[]) => {
    const paths = uploads.filter((u) => u.kind === "image").map((u) => u.path);
    if (!paths.length) return;
    await saveDraftFields({ addPaths: paths });
  };

  const addHex = async () => {
    const clean = swatchColor.trim().toUpperCase();
    if (!/^#[0-9A-F]{6}$/.test(clean)) {
      toast("Use #RRGGBB format (e.g. #2A9D8F)", "error");
      return;
    }
    if (hexDraft.includes(clean) || hexDraft.length >= 6) return;
    const next = [...hexDraft, clean];
    setHexDraft(next);
    await saveDraftFields({ hexPalette: next });
  };

  const removeHex = async (hex: string) => {
    const next = hexDraft.filter((h) => h !== hex);
    setHexDraft(next);
    await saveDraftFields({ hexPalette: next });
  };

  const handleLock = async () => {
    if (!selectedRev) return;
    setBusy(true);
    try {
      await api(`/api/element-revisions/${encodeURIComponent(selectedRev.id)}/lock`, { body: { makeDefault: true } });
      poll.refresh();
      toast(`Locked ${selectedRev.displayName}`);
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleFork = async () => {
    if (!selectedRev) return;
    setBusy(true);
    try {
      const r = await api<{ element: StudioElementDto }>(`/api/element-revisions/${encodeURIComponent(selectedRev.id)}/fork`, { body: {} });
      poll.refresh();
      setSelectedRevId(r.element.revisions[0]?.id ?? null);
      toast("Forked new editable draft revision");
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleArchive = async () => {
    if (!selectedEl) return;
    const ok = await confirm({
      title: `Archive @${selectedEl.name}?`,
      body: "Historical jobs keep their frozen SHA-256 continuity references, and this element hides from active pickers.",
      confirm: "Archive",
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/elements/${encodeURIComponent(selectedEl.id)}`, { method: "DELETE" });
      poll.refresh();
      toast(`Archived @${selectedEl.name}`);
    } catch (e) {
      toast((e as Error).message, "error");
    }
  };

  const KindIcon = kind === "location" ? MapPin : kind === "prop" ? Box : Palette;

  return (
    <>
      {poll.loading && !poll.data ? (
        <div className="grid cols-2">{[0, 1].map((i) => <Skeleton key={i} h={360} r={14} />)}</div>
      ) : !elements.length ? (
        <div className="card">
          <Empty
            icon={<KindIcon />}
            title={`No ${meta.title.toLowerCase()} yet`}
            action={<Button variant="primary" icon={<Plus />} onClick={onOpenCreate}>New {meta.singular.toLowerCase()}</Button>}
          >
            {meta.hint}
          </Empty>
        </div>
      ) : (
        <div className="looks-layout">
          <aside className="char-list" aria-label={meta.title}>
            {elements.map((el) => {
              const thumb = el.revisions[0]?.assets[0]?.url ?? null;
              const palette = el.revisions[0]?.hexPalette ?? [];
              return (
                <button
                  key={el.id}
                  type="button"
                  className={`char-item ${selectedEl?.id === el.id ? "on" : ""}`}
                  onClick={() => {
                    setSelectedElId(el.id);
                    setSelectedRevId(el.defaultRevisionId ?? el.revisions[0]?.id ?? null);
                  }}
                >
                  <span className="thumb">
                    {thumb ? (
                      <img src={thumb} alt="" />
                    ) : palette[0] ? (
                      <span style={{ display: "block", width: "100%", height: "100%", background: palette[0] }} />
                    ) : (
                      <span className="grid" style={{ placeItems: "center", height: "100%" }}>
                        <KindIcon size={16} className="faint" />
                      </span>
                    )}
                  </span>
                  <span className="grow">
                    <span className="small strong truncate" style={{ display: "block" }}>@{el.name}</span>
                    <span className="xs faint truncate" style={{ display: "block" }}>
                      {el.revisions.length} rev · {el.defaultRevisionId ? "locked" : "draft"}
                    </span>
                  </span>
                </button>
              );
            })}
          </aside>

          {selectedEl && selectedRev && (
            <div className="card pad stack">
              <div className="row between" style={{ flexWrap: "wrap", gap: 10 }}>
                <div>
                  <div className="row" style={{ gap: 8 }}>
                    <span className="strong" style={{ fontSize: 17 }}>@{selectedEl.name}</span>
                    <span className={`badge ${selectedRev.state === "locked" ? "info" : "outline"}`}>{selectedRev.state}</span>
                  </div>
                  <div className="xs faint">{meta.hint}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  {selectedRev.state === "draft" ? (
                    <Button variant="primary" size="sm" icon={<Lock />} disabled={!selectedRev.lockable || busy} onClick={handleLock}>
                      Lock revision
                    </Button>
                  ) : (
                    <Button size="sm" icon={<GitFork />} disabled={busy} onClick={handleFork}>
                      Fork new draft
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" icon={<Archive />} onClick={handleArchive}>
                    Archive
                  </Button>
                </div>
              </div>

              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                {selectedEl.revisions.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    className={`dop-cat-pill ${selectedRev.id === r.id ? "on" : ""}`}
                    onClick={() => setSelectedRevId(r.id)}
                  >
                    {r.displayName} ({r.state})
                  </button>
                ))}
              </div>

              {selectedRev.state === "draft" && selectedRev.lockBlockers.length > 0 && (
                <div className="xs" style={{ color: "var(--warning)" }}>
                  {selectedRev.lockBlockers.join(" · ")}
                </div>
              )}

              <div className="stack sm">
                <div className="row between">
                  <span className="small strong">Reference Stills ({selectedRev.assets.length}/4)</span>
                  <span className="xs faint">Immutable SHA-256 blobs</span>
                </div>
                <div className="grid cols-4" style={{ gap: 10 }}>
                  {selectedRev.assets.map((a) => (
                    <div key={a.assetSha256} className="card" style={{ position: "relative", overflow: "hidden" }}>
                      {a.url ? (
                        <img src={a.url} alt={a.displayName} style={{ width: "100%", aspectRatio: "1/1", objectFit: "cover", display: "block" }} />
                      ) : (
                        <div style={{ aspectRatio: "1/1", display: "grid", placeItems: "center" }} className="xs faint">Missing</div>
                      )}
                      {selectedRev.state === "draft" && (
                        <button
                          type="button"
                          className="btn ghost icon sm"
                          style={{ position: "absolute", top: 4, right: 4, background: "rgba(0,0,0,0.65)" }}
                          onClick={() => void saveDraftFields({ removeSha256: a.assetSha256 })}
                          title="Remove image"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  ))}
                  {selectedRev.state === "draft" && selectedRev.assets.length < 4 && (
                    <DropTile
                      square
                      compact
                      accept="image/png,image/jpeg,image/webp"
                      multiple
                      icon={<ImagePlus />}
                      title="Add still"
                      onFiles={(u) => void onUploaded(u)}
                    />
                  )}
                </div>
              </div>

              <div className="stack sm">
                <span className="small strong">HEX Color Palette ({hexDraft.length}/6)</span>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  {hexDraft.map((hex) => (
                    <span
                      key={hex}
                      className="badge outline num"
                      style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "4px 8px" }}
                    >
                      <i style={{ width: 12, height: 12, borderRadius: 3, background: hex, display: "inline-block" }} />
                      {hex}
                      {selectedRev.state === "draft" && (
                        <button type="button" onClick={() => void removeHex(hex)} style={{ background: "none", border: 0, color: "inherit", cursor: "pointer" }}>
                          ×
                        </button>
                      )}
                    </span>
                  ))}
                  {selectedRev.state === "draft" && hexDraft.length < 6 && (
                    <span className="row" style={{ gap: 6 }}>
                      <input
                        type="color"
                        value={/^#[0-9a-fA-F]{6}$/.test(swatchColor) ? swatchColor : "#2A9D8F"}
                        onChange={(e) => setSwatchColor(e.target.value.toUpperCase())}
                        style={{ width: 28, height: 28, border: 0, background: "transparent", cursor: "pointer" }}
                      />
                      <input
                        className="input num"
                        style={{ width: 96 }}
                        value={swatchColor}
                        onChange={(e) => setSwatchColor(e.target.value)}
                        placeholder="#2A9D8F"
                      />
                      <Button size="sm" onClick={() => void addHex()}>Add swatch</Button>
                    </span>
                  )}
                </div>
              </div>

              <div className="grid cols-2">
                <Field label="Continuity notes" hint="Injected deterministically into keyframe and video prompts.">
                  <textarea
                    className="textarea"
                    rows={3}
                    disabled={selectedRev.state !== "draft"}
                    value={notesDraft}
                    placeholder={kind === "location" ? "Rain-slicked concrete alley with warm sodium streetlamps" : "Brushed brass finish with worn leather grip"}
                    onChange={(e) => setNotesDraft(e.target.value)}
                  />
                </Field>
                <Field label="Visual style directive" hint="Optional lighting or texture guidance.">
                  <textarea
                    className="textarea"
                    rows={3}
                    disabled={selectedRev.state !== "draft"}
                    value={styleDraft}
                    placeholder="High-contrast Kodak Vision3 500T halation, deep shadows"
                    onChange={(e) => setStyleDraft(e.target.value)}
                  />
                </Field>
              </div>

              {selectedRev.state === "draft" && (
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <Button onClick={() => void saveDraftFields()} disabled={busy}>Save draft text</Button>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <Dialog
        open={createOpen}
        onClose={onCloseCreate}
        title={`New ${meta.singular.toLowerCase()}`}
        description={meta.hint}
        footer={
          <>
            <Button variant="ghost" onClick={onCloseCreate}>Cancel</Button>
            <Button variant="primary" disabled={!newName.trim() || busy} onClick={() => void handleCreate()}>
              Create {meta.singular.toLowerCase()}
            </Button>
          </>
        }
      >
        <div className="stack">
          <Field label="Name">
            <input className="input" autoFocus value={newName} onChange={(e) => setNewName(e.target.value)} placeholder={kind === "location" ? "Newsroom Set" : kind === "prop" ? "Vintage Microphone" : "Neon Noir Palette"} />
          </Field>
          {kind === "style" && (
            <Field label="Initial HEX swatch">
              <div className="row" style={{ gap: 8 }}>
                <input type="color" value={newHexInput} onChange={(e) => setNewHexInput(e.target.value.toUpperCase())} />
                <input className="input num" value={newHexInput} onChange={(e) => setNewHexInput(e.target.value)} />
              </div>
            </Field>
          )}
          <Field label="Continuity notes">
            <textarea className="textarea" rows={2} value={newNotes} onChange={(e) => setNewNotes(e.target.value)} placeholder="Describe key details that must stay consistent across shots…" />
          </Field>
        </div>
      </Dialog>
    </>
  );
}
